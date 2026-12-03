import type { ZodType } from "zod";
import type { LlmProvider } from "./llm.js";
import {
  type CloudLlmConfig,
  LlmResponseError,
  postVendorJson,
  toVendorJsonSchema,
  validateParsedJson,
} from "./llm-http.js";

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com";

interface OpenAiChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
      refusal?: string | null;
    };
  }>;
}

function extractOpenAiContent(payload: unknown): string {
  const data = payload as OpenAiChatResponse;
  const message = data?.choices?.[0]?.message;
  if (!message || typeof message.content !== "string" || !message.content.trim()) {
    throw new LlmResponseError("openai returned an empty response");
  }
  return message.content;
}

export function buildOpenAiEndpoint(endpointOverride?: string): string {
  const base = (endpointOverride?.trim() || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, "");
  return `${base}/v1/chat/completions`;
}

export class OpenAiLlmProvider implements LlmProvider {
  readonly name = "openai";

  constructor(private readonly config: CloudLlmConfig) {
    if (!config.apiKey.trim()) {
      throw new Error("LLM_API_KEY is required for OpenAiLlmProvider");
    }
    if (!config.model.trim()) {
      throw new Error("LLM_MODEL is required for OpenAiLlmProvider");
    }
  }

  async generateJson<T>(args: {
    system: string;
    user: string;
    schema: ZodType<T>;
    maxTokens?: number;
    signal?: AbortSignal;
  }): Promise<T> {
    const strictSchema = toVendorJsonSchema(args.schema, "openai");
    const body = {
      model: this.config.model,
      messages: [
        { role: "system", content: args.system },
        { role: "user", content: args.user },
      ],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "structured_output",
          strict: true,
          schema: strictSchema,
        },
      },
      ...(args.maxTokens !== undefined ? { max_tokens: args.maxTokens } : {}),
    };

    const envelope = await postVendorJson({
      vendor: "openai",
      url: buildOpenAiEndpoint(this.config.endpoint),
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
      },
      body,
      apiKey: this.config.apiKey,
      signal: args.signal,
      fetchFn: this.config.fetchFn,
      requestTimeoutMs: this.config.requestTimeoutMs,
    });

    const content = extractOpenAiContent(envelope);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(content);
    } catch {
      throw new SyntaxError("OpenAI returned invalid JSON content");
    }
    return validateParsedJson(args.schema, parsedJson, true);
  }

  async generateText(args: {
    system: string;
    user: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const body = {
      model: this.config.model,
      messages: [
        { role: "system", content: args.system },
        { role: "user", content: args.user },
      ],
    };

    const envelope = await postVendorJson({
      vendor: "openai",
      url: buildOpenAiEndpoint(this.config.endpoint),
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
      },
      body,
      apiKey: this.config.apiKey,
      signal: args.signal,
      fetchFn: this.config.fetchFn,
      requestTimeoutMs: this.config.requestTimeoutMs,
    });

    return extractOpenAiContent(envelope);
  }
}
