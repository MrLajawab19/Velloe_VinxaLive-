import { z } from "zod";
import { loadEnv } from "../apps/server/src/env.js";
import { scrubSttSecrets } from "../apps/server/src/providers/deepgram-stt.js";
import { createLlmProvider, createSttProvider } from "../apps/server/src/providers/factory.js";
import { scrubLlmSecrets } from "../apps/server/src/providers/llm-http.js";

const SILENCE_CHUNK_BYTES = 3200; // 100 ms at 16 kHz mono PCM16LE
const SILENCE_CHUNK_COUNT = 10; // 1 second total

const TinyPingSchema = z.object({
  ok: z.boolean(),
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  let env;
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
    process.exit(1);
  }

  let hasFailure = false;

  // 1. Speech-to-text check
  if (env.STT_PROVIDER === "mock") {
    console.log("STT (mock): mock (skipped)");
  } else {
    try {
      const provider = createSttProvider(env);
      const session = await provider.createSession({ language: "en" });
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
    }
  }

  // 2. LLM check
  if (env.LLM_PROVIDER === "mock") {
    console.log("LLM (mock): mock (skipped)");
  } else {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      const llm = createLlmProvider(env);
      await llm.generateJson({
        system: 'Respond strictly with JSON {"ok": true}.',
        user: "Ping check.",
        schema: TinyPingSchema,
        maxTokens: 64,
        signal: controller.signal,
      });
      console.log(`LLM (${env.LLM_PROVIDER}): OK`);
    } catch (err) {
      const errorClass = err instanceof Error ? err.name || "Error" : "Error";
      console.log(`LLM (${env.LLM_PROVIDER}): FAIL (${errorClass})`);
      hasFailure = true;
    } finally {
      clearTimeout(timer);
    }
  }

  if (hasFailure) {
    process.exit(1);
  }
}

void main();
