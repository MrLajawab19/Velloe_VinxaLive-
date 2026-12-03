import type { ZodType } from "zod";
import type { LlmProvider } from "./llm.js";
import {
  type CloudLlmConfig,
  LlmResponseError,
  postVendorJson,
  toVendorJsonSchema,
  validateParsedJson,
} from "./llm-http.js";

const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>;
    };
  }>;
}

function extractGeminiText(payload: unknown): string {
  const data = payload as GeminiGenerateContentResponse;
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) {
    throw new LlmResponseError("gemini returned no response candidates");
  }
  const text = parts
    .map((p) => (typeof p?.text === "string" ? p.text : ""))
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
    const responseJsonSchema = toVendorJsonSchema(args.schema, "gemini");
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
      generationConfig: {
        responseMimeType: "application/json",
        responseJsonSchema,
        ...(args.maxTokens !== undefined ? { maxOutputTokens: args.maxTokens } : {}),
      },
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
