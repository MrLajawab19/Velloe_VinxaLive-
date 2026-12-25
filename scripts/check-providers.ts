import {
  mapSpokenLanguageToProviderParams,
  NotesOutputSchema,
  SPOKEN_LANGUAGES,
} from "@vinxa/shared";
import { z } from "zod";
import { Writable } from "node:stream";
import { findOverriddenEnvVars, loadEnv, type ServerEnv } from "../apps/server/src/env.js";
import { createEmbeddingProvider } from "../apps/server/src/providers/factory.js";
import { OllamaLlmProvider } from "../apps/server/src/providers/llm-ollama.js";
import { scrubRecallSecrets } from "../apps/server/src/bot/recall-bot.js";
import { BotLifecycleManager } from "../apps/server/src/bot/manager.js";
import { buildWebhookIngressApp } from "../apps/server/src/bot/webhook-ingress.js";
import {
  createStandardWebhookHeaders,
  verifyRecallWebhookSignature,
} from "../apps/server/src/bot/webhook-security.js";
import { openDatabase } from "../apps/server/src/db/connection.js";
import { createMeetingRepository } from "../apps/server/src/db/repository.js";
import { NotesJobManager } from "../apps/server/src/notes/pipeline.js";
import { buildTranscriptPrompts } from "../apps/server/src/notes/prompts.js";
import { DeepgramRefinementClient } from "../apps/server/src/providers/deepgram-refinement.js";
import {
  DeepgramSttProvider,
  scrubSttSecrets,
  type WebSocketLike,
} from "../apps/server/src/providers/deepgram-stt.js";
import { createSttProvider } from "../apps/server/src/providers/factory.js";
import {
  createWavBufferFromPcm16,
  REFINEMENT_BYTES_PER_SECOND,
} from "../apps/server/src/stt/refinement.js";
import type { LlmProvider } from "../apps/server/src/providers/llm.js";
import { AnthropicLlmProvider } from "../apps/server/src/providers/llm-anthropic.js";
import {
  extractGeminiText,
  type GeminiGenerateContentResponse,
  GeminiLlmProvider,
} from "../apps/server/src/providers/llm-gemini.js";
import {
  type FetchLike,
  LlmModelNotFoundError,
  scrubLlmSecrets,
} from "../apps/server/src/providers/llm-http.js";
import { OpenAiLlmProvider } from "../apps/server/src/providers/llm-openai.js";
import { MockLlmProvider } from "../apps/server/src/providers/mock-llm.js";
import type { SttSession } from "../apps/server/src/providers/stt.js";

const SILENCE_CHUNK_BYTES = 3200; // 100 ms at 16 kHz mono PCM16LE
const SILENCE_CHUNK_COUNT = 10; // 1 second total
const ENV_CONFLICT_CHECK_KEYS = ["LLM_PROVIDER", "LLM_MODEL", "LLM_ENDPOINT"] as const;

const TinyPingSchema = z.object({
  ok: z.boolean(),
});

const FAKE_DEBUG_TRANSCRIPT = [
  "[00:00] Speaker 1: Morning team, let's confirm our release checklist for Friday.",
  "[00:05] Speaker 2: Staging tests all passed and database migrations are clean.",
  "[00:11] Speaker 1: Let's decide to freeze UI text at 4 PM today.",
  "[00:17] Speaker 2: Sounds good. Arjun, please send the QA sign-off note by 5 PM.",
  "[00:23] Speaker 1: Also Priya will verify the export downloads before morning standup.",
  "[00:29] Speaker 2: Agreed, we're ready to wrap up.",
].join("\n");

interface CapturedLlmResponse {
  requestHostAndPath: string;
  httpStatus: number;
  payload: GeminiGenerateContentResponse | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatSafeHostAndPath(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.host}${u.pathname}`;
  } catch {
    return "invalid-url";
  }
}

function createDebugLlmProvider(env: ServerEnv, captured: CapturedLlmResponse[]): LlmProvider {
  const fetchWrapper: FetchLike = async (input, init) => {
    const requestHostAndPath = formatSafeHostAndPath(String(input));
    let response: Response;
    try {
      response = await fetch(input, init);
    } catch (err) {
      captured.push({ requestHostAndPath, httpStatus: 0, payload: null });
      throw err;
    }

    let payload: GeminiGenerateContentResponse | null = null;
    try {
      payload = (await response.clone().json()) as GeminiGenerateContentResponse;
    } catch {
      payload = null;
    }
    captured.push({ requestHostAndPath, httpStatus: response.status, payload });
    return response;
  };

  const config = {
    apiKey: env.LLM_API_KEY,
    model: env.LLM_MODEL,
    endpoint: env.LLM_ENDPOINT || undefined,
    fetchFn: fetchWrapper,
  };

  switch (env.LLM_PROVIDER) {
    case "mock":
      return new MockLlmProvider();
    case "ollama":
      return new OllamaLlmProvider({
        model: env.LLM_MODEL || undefined,
        endpoint: env.LLM_ENDPOINT || env.OLLAMA_BASE_URL || undefined,
        fetchFn: fetchWrapper,
      });
    case "gemini":
      return new GeminiLlmProvider(config);
    case "openai":
      return new OpenAiLlmProvider(config);
    case "anthropic":
      return new AnthropicLlmProvider(config);
    case "azure-openai":
      throw new Error('LLM provider "azure-openai" is not implemented yet.');
  }
}

function printLlmDebugSummary(
  label: string,
  env: ServerEnv,
  entry: CapturedLlmResponse | undefined,
  options: { showPreviewText: boolean; jsonParseOk: boolean; zodParseOk: boolean },
): void {
  console.log(
    `[debug:${label}] resolved LLM_PROVIDER=${env.LLM_PROVIDER} LLM_MODEL=[${env.LLM_MODEL}] LLM_ENDPOINT_SET=${String(Boolean(env.LLM_ENDPOINT))}`,
  );
  if (!entry) {
    console.log(`[debug:${label}] No HTTP call attempted.`);
    return;
  }

  console.log(
    `[debug:${label}] requestUrl=${entry.requestHostAndPath} httpStatus=${entry.httpStatus}`,
  );

  if (env.LLM_PROVIDER !== "gemini") {
    return;
  }

  const data = entry.payload;
  const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
  const firstCandidate = candidates[0];
  const parts = Array.isArray(firstCandidate?.content?.parts) ? firstCandidate.content.parts : [];
  const partTypes = parts.map((p) => {
    if (p?.thought === true) {
      return "thought";
    }
    if (typeof p?.text === "string") {
      return p.text.trim().length > 0 ? "text" : "empty-text";
    }
    return "other";
  });

  const visibleText = parts
    .filter((p) => p?.thought !== true && typeof p?.text === "string")
    .map((p) => p.text ?? "")
    .join("")
    .trim();

  const usage = data?.usageMetadata;
  const blockReason = data?.promptFeedback?.blockReason ?? "none";

  console.log(
    `[debug:${label}] candidates=${candidates.length} finishReason=${firstCandidate?.finishReason ?? "none"} blockReason=${blockReason}`,
  );
  console.log(
    `[debug:${label}] partsCount=${parts.length} partTypes=[${partTypes.join(", ")}] textEmpty=${String(visibleText.length === 0)} jsonParseOk=${String(options.jsonParseOk)} zodParseOk=${String(options.zodParseOk)}`,
  );
  console.log(
    `[debug:${label}] usageMetadata prompt=${usage?.promptTokenCount ?? "n/a"} candidates=${usage?.candidatesTokenCount ?? "n/a"} thoughts=${usage?.thoughtsTokenCount ?? "n/a"} total=${usage?.totalTokenCount ?? "n/a"}`,
  );
  if (options.showPreviewText && visibleText.length > 0) {
    console.log(`[debug:${label}] textPreview(<=200)=${JSON.stringify(visibleText.slice(0, 200))}`);
  }
}

function formatLlmFailureLine(providerName: string, err: unknown): string {
  const errorClass = err instanceof Error ? err.name || "Error" : "Error";
  if (err instanceof LlmModelNotFoundError) {
    return `LLM (${providerName}): FAIL (${errorClass}: ${err.message})`;
  }
  return `LLM (${providerName}): FAIL (${errorClass})`;
}

async function runCheck(): Promise<number> {
  const args = process.argv.slice(2);
  const debug = args.includes("--debug");
  const refinement = args.includes("--refinement");
  const checkLanguages = args.includes("--languages");
  const checkBot = args.includes("--bot");
  const overriddenVars = findOverriddenEnvVars(ENV_CONFLICT_CHECK_KEYS);

  let env: ServerEnv;
  try {
    env = loadEnv();
  } catch (err) {
    const safeMsg = scrubLlmSecrets(
      scrubSttSecrets(
        err instanceof Error ? err.message : "Invalid environment",
        process.env.STT_API_KEY,
      ),
      process.env.LLM_API_KEY,
    );
    console.error(`ENV FAIL: ${safeMsg}`);
    return 1;
  }

  if (debug && overriddenVars.length > 0) {
    console.warn(
      `[debug:env] Warning: process environment differs from .env (and takes precedence) for: ${overriddenVars.join(", ")}`,
    );
  }

  let hasFailure = false;

  // 1. Speech-to-text check
  if (env.STT_PROVIDER === "mock") {
    console.log("STT (mock): mock (skipped)");
  } else {
    let session: SttSession | null = null;
    try {
      const provider = createSttProvider(env);
      session = await provider.createSession({ language: "en" });
      let streamError: Error | null = null;
      session.on("error", (err: Error) => {
        streamError = err;
      });

      const silenceChunk = Buffer.alloc(SILENCE_CHUNK_BYTES);
      for (let i = 0; i < SILENCE_CHUNK_COUNT; i += 1) {
        if (streamError) {
          break;
        }
        session.sendAudio(silenceChunk);
        await sleep(100);
      }

      await session.close();
      session = null;

      if (streamError !== null) {
        const errObj: Error = streamError;
        console.log(`STT (${env.STT_PROVIDER}): FAIL (${errObj.name || "Error"})`);
        hasFailure = true;
      } else {
        console.log(`STT (${env.STT_PROVIDER}): OK`);
      }
    } catch (err) {
      const errorClass = err instanceof Error ? err.name || "Error" : "Error";
      console.log(`STT (${env.STT_PROVIDER}): FAIL (${errorClass})`);
      hasFailure = true;
    } finally {
      if (session) {
        await session.close().catch(() => {});
      }
    }
  }

  // 2. Pre-recorded speaker refinement check (--refinement)
  if (refinement) {
    if (env.STT_PROVIDER === "mock") {
      console.log("Refinement (mock): mock (skipped)");
    } else if (env.STT_PROVIDER !== "deepgram") {
      console.log(`Refinement (${env.STT_PROVIDER}): not supported`);
    } else {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30_000);
      let lastHttpStatus: number | undefined;
      try {
        const client = new DeepgramRefinementClient({
          apiKey: env.STT_API_KEY,
          fetchFn: async (input, init) => {
            const response = await fetch(input, init);
            lastHttpStatus = response.status;
            return response;
          },
        });
        const silencePcm = Buffer.alloc(REFINEMENT_BYTES_PER_SECOND * 2);
        const wavBuffer = createWavBufferFromPcm16([silencePcm]);
        const result = await client.diarizeWav({
          wavBuffer,
          language: "en",
          signal: controller.signal,
        });
        const modeDetail =
          result.diarizeModeUsed === "v2"
            ? "diarize_model=v2"
            : "diarize=true fallback (diarize_model=v2 returned HTTP 400)";
        console.log(
          `Refinement (${env.STT_PROVIDER}): OK (HTTP ${result.httpStatus}, ${modeDetail})`,
        );
      } catch (err) {
        const errorClass = err instanceof Error ? err.name || "Error" : "Error";
        const httpStatus = (err as { httpStatus?: number } | null)?.httpStatus ?? lastHttpStatus;
        const statusText = typeof httpStatus === "number" ? `, HTTP ${httpStatus}` : "";
        console.log(`Refinement (${env.STT_PROVIDER}): FAIL (${errorClass}${statusText})`);
        hasFailure = true;
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    }
  }

  // 3. Spoken language modes check (--languages)
  if (checkLanguages) {
    for (const mode of SPOKEN_LANGUAGES) {
      const mapped = mapSpokenLanguageToProviderParams(mode, env.STT_PROVIDER);

      // 3a. Streaming check for mode
      if (env.STT_PROVIDER === "mock") {
        console.log(`Stream [${mode}]: mock (skipped)`);
      } else if (env.STT_PROVIDER !== "deepgram") {
        console.log(`Stream [${mode}] (${env.STT_PROVIDER}): not supported`);
      } else {
        let session: SttSession | null = null;
        let closeCode: number | undefined;
        let probeStatus: number | undefined;
        try {
          const provider = new DeepgramSttProvider({
            apiKey: env.STT_API_KEY,
            wsFactory: (url, protocols) => {
              const ws = new WebSocket(url, protocols);
              ws.addEventListener("close", (event) => {
                closeCode = event.code;
              });
              return ws as unknown as WebSocketLike;
            },
            authProbe: async (apiKey, signal) => {
              const res = await fetch("https://api.deepgram.com/v1/projects", {
                method: "GET",
                headers: { Authorization: `Token ${apiKey}` },
                signal,
              });
              probeStatus = res.status;
              return res.status;
            },
          });
          session = await provider.createSession({ language: mode });
          let streamError: Error | null = null;
          session.on("error", (err: Error) => {
            streamError = err;
          });

          const silenceChunk = Buffer.alloc(SILENCE_CHUNK_BYTES);
          for (let i = 0; i < SILENCE_CHUNK_COUNT; i += 1) {
            if (streamError) {
              break;
            }
            session.sendAudio(silenceChunk);
            await sleep(100);
          }

          await session.close();
          session = null;

          if (streamError !== null) {
            const errObj: Error = streamError;
            const statusText = probeStatus ?? closeCode ?? "unknown";
            console.log(
              `Stream [${mode}] (${mapped.model}, language=${mapped.language}): FAIL (status=${statusText}, errorClass=${errObj.name || "Error"})`,
            );
            hasFailure = true;
          } else {
            console.log(
              `Stream [${mode}] (${mapped.model}, language=${mapped.language}): OK (closeCode=${closeCode ?? 1000})`,
            );
          }
        } catch (err) {
          const errorClass = err instanceof Error ? err.name || "Error" : "Error";
          const statusText = probeStatus ?? closeCode ?? "unknown";
          console.log(
            `Stream [${mode}] (${mapped.model}, language=${mapped.language}): FAIL (status=${statusText}, errorClass=${errorClass})`,
          );
          hasFailure = true;
        } finally {
          if (session) {
            await session.close().catch(() => {});
          }
        }
      }

      // 3b. Pre-recorded refinement check for mode
      if (env.STT_PROVIDER === "mock") {
        console.log(`Pre-recorded [${mode}]: mock (skipped)`);
      } else if (env.STT_PROVIDER !== "deepgram") {
        console.log(`Pre-recorded [${mode}] (${env.STT_PROVIDER}): not supported`);
      } else {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 30_000);
        let lastHttpStatus: number | undefined;
        try {
          const client = new DeepgramRefinementClient({
            apiKey: env.STT_API_KEY,
            fetchFn: async (input, init) => {
              const response = await fetch(input, init);
              lastHttpStatus = response.status;
              return response;
            },
          });
          const wavBuffer = createWavBufferFromPcm16([Buffer.alloc(REFINEMENT_BYTES_PER_SECOND)]);
          const result = await client.diarizeWav({
            wavBuffer,
            language: mode,
            signal: controller.signal,
          });
          console.log(
            `Pre-recorded [${mode}] (${mapped.model}, language=${mapped.language}): OK (HTTP ${result.httpStatus}, diarize=${result.diarizeModeUsed})`,
          );
        } catch (err) {
          const errorClass = err instanceof Error ? err.name || "Error" : "Error";
          const httpStatus = (err as { httpStatus?: number } | null)?.httpStatus ?? lastHttpStatus;
          const statusText = typeof httpStatus === "number" ? String(httpStatus) : "unknown";
          console.log(
            `Pre-recorded [${mode}] (${mapped.model}, language=${mapped.language}): FAIL (HTTP ${statusText}, errorClass=${errorClass})`,
          );
          hasFailure = true;
        } finally {
          clearTimeout(timer);
          controller.abort();
        }
      }
    }
  }

  // 4. LLM check
  if (env.LLM_PROVIDER === "mock") {
    console.log("LLM (mock): mock (skipped)");
  } else {
    const captured: CapturedLlmResponse[] = [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const llm = debug
        ? createDebugLlmProvider(env, captured)
        : createDebugLlmProviderFallback(env);

      await llm.generateJson({
        system: 'Respond strictly with JSON {"ok": true}.',
        user: "Ping check.",
        schema: TinyPingSchema,
        signal: controller.signal,
      });
      console.log(`LLM (${env.LLM_PROVIDER}): OK`);

      if (debug) {
        printLlmDebugSummary("ping", env, captured.at(-1), {
          showPreviewText: true,
          jsonParseOk: true,
          zodParseOk: true,
        });
      }
    } catch (err) {
      console.log(formatLlmFailureLine(env.LLM_PROVIDER, err));
      hasFailure = true;

      if (debug) {
        const last = captured.at(-1);
        let jsonParseOk = false;
        let zodParseOk = false;
        if (env.LLM_PROVIDER === "gemini" && last?.payload) {
          try {
            const raw = extractGeminiText(last.payload);
            const parsed = JSON.parse(raw);
            jsonParseOk = true;
            zodParseOk = TinyPingSchema.safeParse(parsed).success;
          } catch {
            // Flags stay false
          }
        }
        printLlmDebugSummary("ping", env, last, {
          showPreviewText: true,
          jsonParseOk,
          zodParseOk,
        });
      }
    } finally {
      clearTimeout(timer);
      controller.abort();
    }

    // In --debug mode, also verify the real notes prompt shape against a synthetic 6-line transcript.
    if (debug) {
      const notesCaptured: CapturedLlmResponse[] = [];
      const notesController = new AbortController();
      const notesTimer = setTimeout(() => notesController.abort(), 30_000);
      try {
        const llm = createDebugLlmProvider(env, notesCaptured);
        const prompt = buildTranscriptPrompts(FAKE_DEBUG_TRANSCRIPT);
        const notes = await llm.generateJson({
          system: prompt.system,
          user: prompt.user,
          schema: NotesOutputSchema,
          signal: notesController.signal,
        });
        const validated = NotesOutputSchema.parse(notes);
        console.log(
          `[debug:notes] PASS decisions=${validated.decisions.length} actionItems=${validated.actionItems.length}`,
        );
        printLlmDebugSummary("notes", env, notesCaptured.at(-1), {
          showPreviewText: false,
          jsonParseOk: true,
          zodParseOk: true,
        });
      } catch (err) {
        console.log(formatLlmFailureLine(env.LLM_PROVIDER, err));
        hasFailure = true;
        const last = notesCaptured.at(-1);
        let jsonParseOk = false;
        let zodParseOk = false;
        if (env.LLM_PROVIDER === "gemini" && last?.payload) {
          try {
            const raw = extractGeminiText(last.payload);
            const parsed = JSON.parse(raw);
            jsonParseOk = true;
            zodParseOk = NotesOutputSchema.safeParse(parsed).success;
          } catch {
            // Flags stay false
          }
        }
        printLlmDebugSummary("notes", env, last, {
          showPreviewText: false,
          jsonParseOk,
          zodParseOk,
        });
      } finally {
        clearTimeout(notesTimer);
        notesController.abort();
      }
    }
  }

  // 5. Optional --bot capability, webhook signature, ingress isolation, and Recall API check (NO paid bot created)
  if (checkBot) {
    const testSecret =
      env.RECALL_WEBHOOK_SECRET.trim() || "whsec_dGVzdF9zZWNyZXRfZm9yX3ZpbnhhX2NoZWNr";
    const samplePayload = Buffer.from(
      JSON.stringify({ event: "bot.in_call_recording", data: { bot: { id: "self-test" } } }),
      "utf8",
    );
    const signedHeaders = createStandardWebhookHeaders({
      secret: testSecret,
      rawBody: samplePayload,
    });
    const validCheck = verifyRecallWebhookSignature({
      headers: signedHeaders,
      rawBody: samplePayload,
      secret: testSecret,
    });
    const tamperedCheck = verifyRecallWebhookSignature({
      headers: signedHeaders,
      rawBody: Buffer.from(`${samplePayload.toString("utf8")} `, "utf8"),
      secret: testSecret,
    });

    if (!validCheck.ok || tamperedCheck.ok) {
      console.log("Bot Webhook Signature Self-Test: FAIL");
      hasFailure = true;
    } else {
      console.log("Bot Webhook Signature Self-Test: OK (raw-body HMAC + tamper reject verified)");
    }

    // Verify restricted ingress isolation in memory without binding network sockets
    const checkDb = openDatabase(":memory:");
    const checkRepo = createMeetingRepository(checkDb, { audioDir: "./data/audio" });
    const checkNotes = new NotesJobManager({
      repo: checkRepo,
      getLlmProvider: () => new MockLlmProvider(),
      isDbOpen: () => checkDb.open,
    });
    const checkBotManager = new BotLifecycleManager({
      repo: checkRepo,
      notesManager: checkNotes,
      getRealBotProvider: () => null,
      isDbOpen: () => checkDb.open,
    });
    const ingress = await buildWebhookIngressApp({
      botManager: checkBotManager,
      webhookSecret: testSecret,
      loggerStream: new Writable({
        write(_chunk, _enc, cb) {
          cb();
        },
      }),
    });
    try {
      const blockedMeetingRes = await ingress.inject({ method: "GET", url: "/api/meetings" });
      const blockedAskRes = await ingress.inject({ method: "POST", url: "/api/ask", payload: {} });
      const blockedHealthRes = await ingress.inject({ method: "GET", url: "/api/health" });
      const badWebhookRes = await ingress.inject({
        method: "POST",
        url: "/api/webhooks/recall",
        headers: { "content-type": "application/json" },
        payload: "{}",
      });
      if (
        blockedMeetingRes.statusCode === 404 &&
        blockedAskRes.statusCode === 404 &&
        blockedHealthRes.statusCode === 404 &&
        badWebhookRes.statusCode === 401
      ) {
        console.log(
          `Bot Restricted Ingress Check: OK (private routes return 404; unsigned webhook returns 401)`,
        );
      } else {
        console.log("Bot Restricted Ingress Check: FAIL");
        hasFailure = true;
      }
    } finally {
      await ingress.close();
      await checkBotManager.shutdown(500);
      await checkNotes.shutdown(500);
      checkDb.close();
    }

    if (env.BOT_PROVIDER === "mock") {
      console.log(
        `Bot (mock): mock mode active (no Recall API call made; RECALL_REGION=${env.RECALL_REGION})`,
      );
    } else {
      const botController = new AbortController();
      const botTimer = setTimeout(() => botController.abort(), 15_000);
      try {
        const res = await fetch(`https://${env.RECALL_REGION}.recall.ai/api/v1/bot/?limit=1`, {
          method: "GET",
          headers: {
            Authorization: `Token ${env.RECALL_API_KEY}`,
            Accept: "application/json",
          },
          redirect: "error",
          signal: botController.signal,
        });
        if (res.ok) {
          const webhookMode = env.PUBLIC_WEBHOOK_URL.trim()
            ? "live webhook URL configured"
            : "post-meeting polling only (no PUBLIC_WEBHOOK_URL)";
          console.log(
            `Bot (recall region=${env.RECALL_REGION}, stt=${env.RECALL_TRANSCRIPTION_PROVIDER}): OK (HTTP ${res.status}, ${webhookMode}, zero paid bots created)`,
          );
        } else {
          console.log(`Bot (recall region=${env.RECALL_REGION}): FAIL (HTTP ${res.status})`);
          hasFailure = true;
        }
      } catch (err) {
        const errorClass = err instanceof Error ? err.name || "Error" : "Error";
        const safeMsg = scrubRecallSecrets(
          err instanceof Error ? err.message : errorClass,
          env.RECALL_API_KEY,
        );
        console.log(`Bot (recall region=${env.RECALL_REGION}): FAIL (${errorClass}: ${safeMsg})`);
        hasFailure = true;
      } finally {
        clearTimeout(botTimer);
        botController.abort();
      }
    }
    console.log(
      "Note: connectivity and signature checks do not verify live Google Meet join or multi-speaker attribution; run a live 3-speaker Google Meet test per docs/MANUAL_TEST.md.",
    );
  }

  if (env.EMBEDDING_PROVIDER === "ollama" || env.LLM_PROVIDER === "ollama") {
    const emb = createEmbeddingProvider(env);
    try {
      const vecs = await emb.embed(["Vinxa Live vector check"]);
      console.log(`Embedding (${emb.name} ${emb.model}): OK (dim=${vecs[0]?.length ?? 0})`);
    } catch (err) {
      const errorClass = err instanceof Error ? err.name : "Error";
      console.log(`Embedding (${emb.name} ${emb.model}): FAIL (${errorClass})`);
      hasFailure = true;
    }
  }

  return hasFailure ? 1 : 0;
}

function createDebugLlmProviderFallback(env: ServerEnv): LlmProvider {
  const config = {
    apiKey: env.LLM_API_KEY,
    model: env.LLM_MODEL,
    endpoint: env.LLM_ENDPOINT || undefined,
  };
  switch (env.LLM_PROVIDER) {
    case "mock":
      return new MockLlmProvider();
    case "ollama":
      return new OllamaLlmProvider({
        model: env.LLM_MODEL || undefined,
        endpoint: env.LLM_ENDPOINT || env.OLLAMA_BASE_URL || undefined,
      });
    case "gemini":
      return new GeminiLlmProvider(config);
    case "openai":
      return new OpenAiLlmProvider(config);
    case "anthropic":
      return new AnthropicLlmProvider(config);
    case "azure-openai":
      throw new Error('LLM provider "azure-openai" is not implemented yet.');
  }
}

runCheck()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    const safeMsg = scrubLlmSecrets(
      scrubSttSecrets(
        err instanceof Error ? err.name || "Error" : "Error",
        process.env.STT_API_KEY,
      ),
      process.env.LLM_API_KEY,
    );
    console.error(`CHECK FAIL (${safeMsg})`);
    process.exitCode = 1;
  });
