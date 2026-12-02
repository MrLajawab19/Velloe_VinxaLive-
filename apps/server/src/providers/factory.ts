import type { ServerEnv } from "../env.js";
import type { LlmProvider } from "./llm.js";
import { MockLlmProvider } from "./mock-llm.js";
import { MockSttProvider } from "./mock-stt.js";
import type { SttProvider } from "./stt.js";

/**
 * Selects the speech-to-text provider from validated server environment variables.
 */
export function createSttProvider(env: Pick<ServerEnv, "STT_PROVIDER">): SttProvider {
  switch (env.STT_PROVIDER) {
    case "mock":
      return new MockSttProvider();
    case "deepgram":
    case "assemblyai":
    case "azure":
    case "whisper-local":
      throw new Error(
        `STT provider "${env.STT_PROVIDER}" is not implemented yet. Use STT_PROVIDER=mock.`,
      );
  }
}

/**
 * Selects the LLM provider from validated server environment variables.
 */
export function createLlmProvider(env: Pick<ServerEnv, "LLM_PROVIDER">): LlmProvider {
  switch (env.LLM_PROVIDER) {
    case "mock":
      return new MockLlmProvider();
    case "anthropic":
    case "openai":
    case "azure-openai":
    case "gemini":
      throw new Error(
        `LLM provider "${env.LLM_PROVIDER}" is not implemented yet. Use LLM_PROVIDER=mock.`,
      );
  }
}
