import type { ZodType } from "zod";
import type { LlmProvider } from "./llm.js";
import {
  type CloudLlmConfig,
  LlmBlockedError,
  LlmMaxTokensError,
  LlmResponseError,
  postVendorJson,
  toVendorJsonSchema,
  validateParsedJson,
} from "./llm-http.js";

const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";

/**
 * Structured JSON extraction does not need chain-of-thought reasoning tokens.
 * Setting thinkingBudget = 0 keeps latency/cost low on thinking models like gemini-2.5-flash;
 * if a model rejects thinkingConfig or responseJsonSchema with HTTP 400, generateJson falls back
 * once to plain responseMimeType: "application/json" + local Zod validation.
 */
export const GEMINI_STRUCTURED_THINKING_BUDGET = 0;

/**
 * Floor/default maxOutputTokens for Gemini JSON requests so thinking tokens (on variants that
 * still emit internal thoughts) do not starve structured JSON output.
 */
export const DEFAULT_GEMINI_JSON_MAX_OUTPUT_TOKENS = 2048;

const BLOCKED_FINISH_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
]);

export interface GeminiPart {
  text?: string;
  thought?: boolean;
}

export interface GeminiGenerateContentResponse {
  promptFeedback?: {
    blockReason?: string;
  };
  candidates?: Array<{
    finishReason?: string;
    content?: {
      parts?: GeminiPart[];
    };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  };
}

/**
 * Extracts only non-thought text parts from a Gemini response and maps MAX_TOKENS / SAFETY
 * termination reasons to distinct error classes without exposing prompt or model content.
 */
export function extractGeminiText(payload: unknown): string {
  const data = payload as GeminiGenerateContentResponse;
  const blockReason = data?.promptFeedback?.blockReason;
  if (typeof blockReason === "string" && blockReason.trim().length > 0) {
    throw new LlmBlockedError(`gemini prompt blocked (${blockReason})`);
  }

  const candidate = data?.candidates?.[0];
  if (!candidate) {
    throw new LlmResponseError("gemini returned no response candidates");
  }

  const finishReason = candidate.finishReason;
  if (finishReason === "MAX_TOKENS") {
    throw new LlmMaxTokensError("gemini output truncated at MAX_TOKENS limit");
  }
  if (typeof finishReason === "string" && BLOCKED_FINISH_REASONS.has(finishReason)) {
    throw new LlmBlockedError(`gemini response blocked (${finishReason})`);
  }

  const parts = candidate.content?.parts;
  if (!Array.isArray(parts)) {
    throw new LlmResponseError("gemini returned no response parts");
  }

  // Skip thinking parts (`part.thought === true`) and concatenate visible text parts only.
  const text = parts
    .filter((p) => p?.thought !== true && typeof p?.text === "string")
    .map((p) => p.text as string)
    .join("")
    .trim();

  if (!text) {
    throw new LlmResponseError("gemini returned an empty text response");
  }
  return text;
}

/**
 * Builds the documented Gemini v1beta generateContent URL cleanly from baseUrl and model.
 */
export function buildGeminiEndpoint(model: string, endpointOverride?: string): string {
  const base = (endpointOverride?.trim() || DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, "");
  return `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
}

export class GeminiLlmProvider implements LlmProvider {
  readonly name = "gemini";

  constructor(private readonly config: CloudLlmConfig) {
    if (!config.apiKey.trim()) {
      throw new Error("LLM_API_KEY is required for GeminiLlmProvider");
    }
    if (!config.model.trim()) {
      throw new Error("LLM_MODEL is required for GeminiLlmProvider");
    }
  }

  async generateJson<T>(args: {
    system: string;
    user: string;
    schema: ZodType<T>;
    maxTokens?: number;
    signal?: AbortSignal;
  }): Promise<T> {
    const url = buildGeminiEndpoint(this.config.model, this.config.endpoint);
    const headers = {
      "x-goog-api-key": this.config.apiKey,
    };
    const maxOutputTokens = Math.max(
      args.maxTokens ?? DEFAULT_GEMINI_JSON_MAX_OUTPUT_TOKENS,
      DEFAULT_GEMINI_JSON_MAX_OUTPUT_TOKENS,
    );
    const responseJsonSchema = toVendorJsonSchema(args.schema, "gemini");

    const buildBody = (useSchemaAndThinking: boolean) => ({
      systemInstruction: {
        parts: [{ text: args.system }],
      },
      contents: [
        {
          role: "user",
          parts: [{ text: args.user }],
        },
      ],
      generationConfig: useSchemaAndThinking
        ? {
            responseMimeType: "application/json",
            responseJsonSchema,
            maxOutputTokens,
            thinkingConfig: {
              thinkingBudget: GEMINI_STRUCTURED_THINKING_BUDGET,
            },
          }
        : {
            responseMimeType: "application/json",
            maxOutputTokens,
          },
    });

    let envelope: unknown;
    try {
      envelope = await postVendorJson({
        vendor: "gemini",
        url,
        headers,
        body: buildBody(true),
        apiKey: this.config.apiKey,
        signal: args.signal,
        fetchFn: this.config.fetchFn,
        requestTimeoutMs: this.config.requestTimeoutMs,
      });
    } catch (err) {
      // If a model/endpoint rejects responseJsonSchema or thinkingConfig=0 with HTTP 400,
      // retry once with plain application/json MIME type and rely on local Zod validation.
      if (err instanceof LlmResponseError && err.httpStatus === 400) {
        envelope = await postVendorJson({
          vendor: "gemini",
          url,
          headers,
          body: buildBody(false),
          apiKey: this.config.apiKey,
          signal: args.signal,
          fetchFn: this.config.fetchFn,
          requestTimeoutMs: this.config.requestTimeoutMs,
        });
      } else {
        throw err;
      }
    }

    const rawText = extractGeminiText(envelope);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      throw new SyntaxError("Gemini returned invalid JSON content");
    }
    return validateParsedJson(args.schema, parsedJson, false);
  }

  async generateText(args: {
    system: string;
    user: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const body = {
      systemInstruction: {
        parts: [{ text: args.system }],
      },
      contents: [
        {
          role: "user",
          parts: [{ text: args.user }],
        },
      ],
    };

    const envelope = await postVendorJson({
      vendor: "gemini",
      url: buildGeminiEndpoint(this.config.model, this.config.endpoint),
      headers: {
        "x-goog-api-key": this.config.apiKey,
      },
      body,
      apiKey: this.config.apiKey,
      signal: args.signal,
      fetchFn: this.config.fetchFn,
      requestTimeoutMs: this.config.requestTimeoutMs,
    });

    return extractGeminiText(envelope);
  }
}
