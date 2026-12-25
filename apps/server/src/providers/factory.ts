import type { Meeting } from "@vinxa/shared";
import type { MeetingBotProvider } from "../bot/types.js";
import { RecallBotProvider } from "../bot/recall-bot.js";
import {
  DEFAULT_OLLAMA_BASE_URL,
  DEFAULT_OLLAMA_EMBEDDING_MODEL,
  DEFAULT_OLLAMA_LLM_MODEL,
  type ServerEnv,
} from "../env.js";
import { DeepgramRefinementClient, type SpeakerRefinementClient } from "./deepgram-refinement.js";
import { DeepgramSttProvider } from "./deepgram-stt.js";
import { type EmbeddingProvider, MockEmbeddingProvider } from "./embedding.js";
import { OllamaEmbeddingProvider } from "./embedding-ollama.js";
import type { LlmProvider } from "./llm.js";
import { AnthropicLlmProvider } from "./llm-anthropic.js";
import { GeminiLlmProvider } from "./llm-gemini.js";
import { OllamaLlmProvider } from "./llm-ollama.js";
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
    Partial<Pick<ServerEnv, "LLM_API_KEY" | "LLM_MODEL" | "LLM_ENDPOINT" | "OLLAMA_BASE_URL">>,
): LlmProvider {
  switch (env.LLM_PROVIDER) {
    case "mock":
      return new MockLlmProvider();
    case "ollama": {
      const model = env.LLM_MODEL?.trim() || DEFAULT_OLLAMA_LLM_MODEL;
      const endpoint =
        env.LLM_ENDPOINT?.trim() || env.OLLAMA_BASE_URL?.trim() || DEFAULT_OLLAMA_BASE_URL;
      return new OllamaLlmProvider({ model, endpoint });
    }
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
 * Resolves whether embeddings run via Ollama or deterministic offline mock vectors.
 */
export function resolveEffectiveEmbeddingProviderName(
  env: Pick<ServerEnv, "LLM_PROVIDER"> & Partial<Pick<ServerEnv, "EMBEDDING_PROVIDER">>,
): "mock" | "ollama" {
  const configured = env.EMBEDDING_PROVIDER ?? "auto";
  if (configured === "mock") {
    return "mock";
  }
  if (configured === "ollama" || env.LLM_PROVIDER === "ollama") {
    return "ollama";
  }
  return "mock";
}

/**
 * Selects the configured embedding provider (Ollama /api/embed or deterministic offline mock vectors).
 */
export function createEmbeddingProvider(
  env: Pick<ServerEnv, "LLM_PROVIDER"> &
    Partial<Pick<ServerEnv, "EMBEDDING_PROVIDER" | "EMBEDDING_MODEL" | "OLLAMA_BASE_URL">>,
): EmbeddingProvider {
  const resolved = resolveEffectiveEmbeddingProviderName(env);
  if (resolved === "mock") {
    return new MockEmbeddingProvider();
  }
  return new OllamaEmbeddingProvider({
    model: env.EMBEDDING_MODEL?.trim() || DEFAULT_OLLAMA_EMBEDDING_MODEL,
    endpoint: env.OLLAMA_BASE_URL?.trim() || DEFAULT_OLLAMA_BASE_URL,
  });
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
