import type { ZodType } from "zod";
import type { LlmProvider } from "./llm.js";
import {
  type CloudLlmConfig,
  LlmResponseError,
  postVendorJson,
  toVendorJsonSchema,
  validateParsedJson,
} from "./llm-http.js";

const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 2048;

interface AnthropicContentBlock {
  type?: string;
  name?: string;
  input?: unknown;
  text?: string;
}

interface AnthropicMessagesResponse {
  content?: AnthropicContentBlock[];
}

export function buildAnthropicEndpoint(endpointOverride?: string): string {
  const base = (endpointOverride?.trim() || DEFAULT_ANTHROPIC_BASE_URL).replace(/\/+$/, "");
  return `${base}/v1/messages`;
}

export class AnthropicLlmProvider implements LlmProvider {
  readonly name = "anthropic";

  constructor(private readonly config: CloudLlmConfig) {
    if (!config.apiKey.trim()) {
      throw new Error("LLM_API_KEY is required for AnthropicLlmProvider");
    }
    if (!config.model.trim()) {
      throw new Error("LLM_MODEL is required for AnthropicLlmProvider");
    }
  }

  async generateJson<T>(args: {
    system: string;
    user: string;
    schema: ZodType<T>;
    maxTokens?: number;
    signal?: AbortSignal;
  }): Promise<T> {
    const inputSchema = toVendorJsonSchema(args.schema, "anthropic");
    // Forced tool_choice must NOT be combined with extended thinking.
    const body = {
      model: this.config.model,
      max_tokens: args.maxTokens ?? DEFAULT_MAX_TOKENS,
      system: args.system,
      messages: [{ role: "user", content: args.user }],
      tools: [
        {
          name: "emit_json",
          description: "Return structured JSON matching the required schema.",
          input_schema: inputSchema,
        },
      ],
      tool_choice: {
        type: "tool",
        name: "emit_json",
      },
    };

    const envelope = (await postVendorJson({
      vendor: "anthropic",
      url: buildAnthropicEndpoint(this.config.endpoint),
      headers: {
        "x-api-key": this.config.apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
      },
      body,
      apiKey: this.config.apiKey,
      signal: args.signal,
      fetchFn: this.config.fetchFn,
      requestTimeoutMs: this.config.requestTimeoutMs,
    })) as AnthropicMessagesResponse;

    const blocks = Array.isArray(envelope?.content) ? envelope.content : [];
    const toolBlock = blocks.find((b) => b?.type === "tool_use" && b?.name === "emit_json");

    if (toolBlock && toolBlock.input !== undefined) {
      return validateParsedJson(args.schema, toolBlock.input, false);
    }

    // Fallback: if no tool_use block was returned, parse JSON from text content and validate with Zod.
    const rawText = blocks
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text ?? "")
      .join("")
      .trim();

    if (!rawText) {
      throw new LlmResponseError("anthropic returned no tool_use or text content");
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawText);
    } catch {
      throw new SyntaxError("Anthropic returned invalid JSON text content");
    }
    return validateParsedJson(args.schema, parsedJson, false);
  }

  async generateText(args: {
    system: string;
    user: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const body = {
      model: this.config.model,
      max_tokens: DEFAULT_MAX_TOKENS,
      system: args.system,
      messages: [{ role: "user", content: args.user }],
    };

    const envelope = (await postVendorJson({
      vendor: "anthropic",
      url: buildAnthropicEndpoint(this.config.endpoint),
      headers: {
        "x-api-key": this.config.apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
      },
      body,
      apiKey: this.config.apiKey,
      signal: args.signal,
      fetchFn: this.config.fetchFn,
      requestTimeoutMs: this.config.requestTimeoutMs,
    })) as AnthropicMessagesResponse;

    const blocks = Array.isArray(envelope?.content) ? envelope.content : [];
    const text = blocks
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text ?? "")
      .join("")
      .trim();

    if (!text) {
      throw new LlmResponseError("anthropic returned an empty text response");
    }
    return text;
  }
}
