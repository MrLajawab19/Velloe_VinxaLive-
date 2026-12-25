import type { Meeting } from "@vinxa/shared";
import type { MeetingBotProvider } from "../bot/types.js";
import { RecallBotProvider } from "../bot/recall-bot.js";
import type { ServerEnv } from "../env.js";
import { DeepgramRefinementClient, type SpeakerRefinementClient } from "./deepgram-refinement.js";
import { DeepgramSttProvider } from "./deepgram-stt.js";
import type { LlmProvider } from "./llm.js";
import { AnthropicLlmProvider } from "./llm-anthropic.js";
import { GeminiLlmProvider } from "./llm-gemini.js";
import { OpenAiLlmProvider } from "./llm-openai.js";
import { MockLlmProvider } from "./mock-llm.js";
import { MockSttProvider } from "./mock-stt.js";
import type { SttProvider } from "./stt.js";

export interface MeetingProviders {
  stt: () => SttProvider;
  llm: () => LlmProvider;
}

export type ResolveProvidersFn = (meeting: Pick<Meeting, "isDemo">) => MeetingProviders;

/**
 * Returns per-meeting STT and LLM provider factories. Demo meetings always resolve
 * to MockSttProvider and MockLlmProvider regardless of configured cloud providers.
 */
export function createResolveProviders(
  env: ServerEnv,
  realFactories: {
    createSttProvider?: (env: ServerEnv) => SttProvider;
    createLlmProvider?: (env: ServerEnv) => LlmProvider;
  } = {},
): ResolveProvidersFn {
  const realStt = realFactories.createSttProvider ?? createSttProvider;
  const realLlm = realFactories.createLlmProvider ?? createLlmProvider;

  return (meeting) => {
    if (meeting.isDemo) {
      return {
        stt: () => new MockSttProvider(),
        llm: () => new MockLlmProvider(),
      };
    }

    return {
      stt: () => realStt(env),
      llm: () => realLlm(env),
    };
  };
}

/**
 * Selects the speech-to-text provider from validated server environment variables.
 */
export function createSttProvider(
  env: Pick<ServerEnv, "STT_PROVIDER"> & Partial<Pick<ServerEnv, "STT_API_KEY">>,
): SttProvider {
  switch (env.STT_PROVIDER) {
    case "mock":
      return new MockSttProvider();
    case "deepgram": {
      const apiKey = env.STT_API_KEY?.trim() ?? "";
      if (!apiKey) {
        throw new Error("STT_API_KEY is required when STT_PROVIDER=deepgram");
      }
      return new DeepgramSttProvider({ apiKey });
    }
    case "assemblyai":
    case "azure":
    case "whisper-local":
      throw new Error(
        `STT provider "${env.STT_PROVIDER}" is not implemented yet. Use STT_PROVIDER=mock or deepgram.`,
      );
  }
}

/**
 * Selects the post-recording speaker refinement client when enabled and supported by STT_PROVIDER.
 */
export function createSpeakerRefinementClient(
  env: Pick<ServerEnv, "STT_PROVIDER" | "SPEAKER_REFINEMENT"> &
    Partial<Pick<ServerEnv, "STT_API_KEY">>,
): SpeakerRefinementClient | null {
  if (env.SPEAKER_REFINEMENT === "off" || env.STT_PROVIDER !== "deepgram") {
    return null;
  }
  const apiKey = env.STT_API_KEY?.trim() ?? "";
  if (!apiKey) {
    throw new Error("STT_API_KEY is required when STT_PROVIDER=deepgram");
  }
  return new DeepgramRefinementClient({ apiKey });
}

/**
 * Selects the LLM provider from validated server environment variables.
 */
export function createLlmProvider(
  env: Pick<ServerEnv, "LLM_PROVIDER"> &
    Partial<Pick<ServerEnv, "LLM_API_KEY" | "LLM_MODEL" | "LLM_ENDPOINT">>,
): LlmProvider {
  switch (env.LLM_PROVIDER) {
    case "mock":
      return new MockLlmProvider();
    case "gemini":
    case "openai":
    case "anthropic": {
      const apiKey = env.LLM_API_KEY?.trim() ?? "";
      const model = env.LLM_MODEL?.trim() ?? "";
      const endpoint = env.LLM_ENDPOINT?.trim() || undefined;
      if (!apiKey) {
        throw new Error(`LLM_API_KEY is required when LLM_PROVIDER=${env.LLM_PROVIDER}`);
      }
      if (!model) {
        throw new Error(
          `LLM_MODEL is required when LLM_PROVIDER=${env.LLM_PROVIDER}. Pick a model from your provider's docs.`,
        );
      }
      if (env.LLM_PROVIDER === "gemini") {
        return new GeminiLlmProvider({ apiKey, model, endpoint });
      }
      if (env.LLM_PROVIDER === "openai") {
        return new OpenAiLlmProvider({ apiKey, model, endpoint });
      }
      return new AnthropicLlmProvider({ apiKey, model, endpoint });
    }
    case "azure-openai":
      throw new Error(
        `LLM provider "${env.LLM_PROVIDER}" is not implemented yet. Use LLM_PROVIDER=mock, gemini, openai, or anthropic.`,
      );
  }
}

/**
 * Selects the configured real meeting bot provider when BOT_PROVIDER=recall, or returns null in mock mode.
 */
export function createRealBotProvider(
  env: Pick<
    ServerEnv,
    "BOT_PROVIDER" | "RECALL_API_KEY" | "RECALL_REGION" | "RECALL_TRANSCRIPTION_PROVIDER"
  >,
): MeetingBotProvider | null {
  if (env.BOT_PROVIDER !== "recall") {
    return null;
  }
  return new RecallBotProvider({
    apiKey: env.RECALL_API_KEY,
    region: env.RECALL_REGION,
    transcriptionProvider: env.RECALL_TRANSCRIPTION_PROVIDER,
  });
}
