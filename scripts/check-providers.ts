import { NotesOutputSchema } from "@vinxa/shared";
import { z } from "zod";
import { loadEnv, type ServerEnv } from "../apps/server/src/env.js";
import { buildTranscriptPrompts } from "../apps/server/src/notes/prompts.js";
import { scrubSttSecrets } from "../apps/server/src/providers/deepgram-stt.js";
import { createLlmProvider, createSttProvider } from "../apps/server/src/providers/factory.js";
import type { LlmProvider } from "../apps/server/src/providers/llm.js";
import {
  extractGeminiText,
  type GeminiGenerateContentResponse,
  GeminiLlmProvider,
} from "../apps/server/src/providers/llm-gemini.js";
import { scrubLlmSecrets } from "../apps/server/src/providers/llm-http.js";
import type { SttSession } from "../apps/server/src/providers/stt.js";

const SILENCE_CHUNK_BYTES = 3200; // 100 ms at 16 kHz mono PCM16LE
const SILENCE_CHUNK_COUNT = 10; // 1 second total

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

interface CapturedGeminiEnvelope {
  httpStatus: number;
  payload: GeminiGenerateContentResponse | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createDebugGeminiProvider(
  env: ServerEnv,
  captured: CapturedGeminiEnvelope[],
): LlmProvider {
  return new GeminiLlmProvider({
    apiKey: env.LLM_API_KEY,
    model: env.LLM_MODEL,
    endpoint: env.LLM_ENDPOINT,
    fetchFn: async (input, init) => {
      const response = await fetch(input, init);
      let payload: GeminiGenerateContentResponse | null = null;
      try {
        payload = (await response.clone().json()) as GeminiGenerateContentResponse;
      } catch {
        payload = null;
      }
      captured.push({ httpStatus: response.status, payload });
      return response;
    },
  });
}

function printGeminiDebugEnvelope(
  label: string,
  entry: CapturedGeminiEnvelope | undefined,
  options: { showPreviewText: boolean; jsonParseOk: boolean; zodParseOk: boolean },
): void {
  if (!entry) {
    console.log(`[debug:${label}] No HTTP response captured.`);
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
    `[debug:${label}] httpStatus=${entry.httpStatus} candidates=${candidates.length} finishReason=${firstCandidate?.finishReason ?? "none"} blockReason=${blockReason}`,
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

async function runCheck(): Promise<number> {
  const debug = process.argv.slice(2).includes("--debug");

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

  // 2. LLM check
  if (env.LLM_PROVIDER === "mock") {
    console.log("LLM (mock): mock (skipped)");
  } else {
    const captured: CapturedGeminiEnvelope[] = [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const llm =
        debug && env.LLM_PROVIDER === "gemini"
          ? createDebugGeminiProvider(env, captured)
          : createLlmProvider(env);

      await llm.generateJson({
        system: 'Respond strictly with JSON {"ok": true}.',
        user: "Ping check.",
        schema: TinyPingSchema,
        signal: controller.signal,
      });
      console.log(`LLM (${env.LLM_PROVIDER}): OK`);

      if (debug && env.LLM_PROVIDER === "gemini") {
        const last = captured.at(-1);
        printGeminiDebugEnvelope("ping", last, {
          showPreviewText: true,
          jsonParseOk: true,
          zodParseOk: true,
        });
      }
    } catch (err) {
      const errorClass = err instanceof Error ? err.name || "Error" : "Error";
      console.log(`LLM (${env.LLM_PROVIDER}): FAIL (${errorClass})`);
      hasFailure = true;

      if (debug && env.LLM_PROVIDER === "gemini") {
        const last = captured.at(-1);
        let jsonParseOk = false;
        let zodParseOk = false;
        if (last?.payload) {
          try {
            const raw = extractGeminiText(last.payload);
            const parsed = JSON.parse(raw);
            jsonParseOk = true;
            zodParseOk = TinyPingSchema.safeParse(parsed).success;
          } catch {
            // Flags stay false
          }
        }
        printGeminiDebugEnvelope("ping", last, {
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
      const notesCaptured: CapturedGeminiEnvelope[] = [];
      const notesController = new AbortController();
      const notesTimer = setTimeout(() => notesController.abort(), 30_000);
      try {
        const llm =
          env.LLM_PROVIDER === "gemini"
            ? createDebugGeminiProvider(env, notesCaptured)
            : createLlmProvider(env);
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
        if (env.LLM_PROVIDER === "gemini") {
          printGeminiDebugEnvelope("notes", notesCaptured.at(-1), {
            showPreviewText: false,
            jsonParseOk: true,
            zodParseOk: true,
          });
        }
      } catch (err) {
        const errorClass = err instanceof Error ? err.name || "Error" : "Error";
        console.log(`[debug:notes] FAIL (${errorClass})`);
        hasFailure = true;
        if (env.LLM_PROVIDER === "gemini") {
          const last = notesCaptured.at(-1);
          let jsonParseOk = false;
          let zodParseOk = false;
          if (last?.payload) {
            try {
              const raw = extractGeminiText(last.payload);
              const parsed = JSON.parse(raw);
              jsonParseOk = true;
              zodParseOk = NotesOutputSchema.safeParse(parsed).success;
            } catch {
              // Flags stay false
            }
          }
          printGeminiDebugEnvelope("notes", last, {
            showPreviewText: false,
            jsonParseOk,
            zodParseOk,
          });
        }
      } finally {
        clearTimeout(notesTimer);
        notesController.abort();
      }
    }
  }

  return hasFailure ? 1 : 0;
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
