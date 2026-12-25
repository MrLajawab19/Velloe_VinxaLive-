import type { ZodType } from "zod";
import { DEFAULT_OLLAMA_BASE_URL, DEFAULT_OLLAMA_LLM_MODEL } from "../env.js";
import type { LlmProvider } from "./llm.js";
import {
  type FetchLike,
  LlmAuthError,
  LlmModelNotFoundError,
  LlmResponseError,
  LlmTransientError,
  scrubLlmSecrets,
  toVendorJsonSchema,
  validateParsedJson,
} from "./llm-http.js";

const DEFAULT_OLLAMA_TIMEOUT_MS = 60_000;

export interface OllamaLlmConfig {
  model?: string;
  endpoint?: string;
  fetchFn?: FetchLike;
  requestTimeoutMs?: number;
}

interface OllamaChatResponse {
  message?: {
    role?: string;
    content?: string;
  };
  done?: boolean;
  done_reason?: string;
  error?: string;
}

/**
 * Strips optional `<think>...</think>` reasoning blocks and markdown code fences from local model output.
 */
export function cleanLocalModelText(raw: string): string {
  const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(withoutThink);
  return (fenced?.[1] ?? withoutThink).trim();
}

export function buildOllamaChatUrl(endpoint?: string): string {
  const base = (endpoint?.trim() || DEFAULT_OLLAMA_BASE_URL).replace(/\/+$/, "");
  return `${base}/api/chat`;
}

function isLocalAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || err.message.toLowerCase().includes("aborted"))
  );
}

/**
 * Local LLM provider communicating with Ollama's /api/chat HTTP API.
 * Uses structured JSON schema output (`format`) with automatic fallback to plain JSON mode.
 */
export class OllamaLlmProvider implements LlmProvider {
  readonly name = "ollama";
  readonly model: string;
  readonly endpoint: string;
  private readonly fetchFn: FetchLike;
  private readonly requestTimeoutMs: number;

  constructor(config: OllamaLlmConfig = {}) {
    this.model = config.model?.trim() || DEFAULT_OLLAMA_LLM_MODEL;
    this.endpoint = (config.endpoint?.trim() || DEFAULT_OLLAMA_BASE_URL).replace(/\/+$/, "");
    this.fetchFn = config.fetchFn ?? fetch;
    this.requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_OLLAMA_TIMEOUT_MS;
  }

  private async postChat(args: {
    body: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<{ status: number; payload: OllamaChatResponse }> {
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort();
    if (args.signal) {
      if (args.signal.aborted) {
        controller.abort();
      } else {
        args.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.requestTimeoutMs);

    try {
      const res = await this.fetchFn(buildOllamaChatUrl(this.endpoint), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args.body),
        signal: controller.signal,
      });

      const status = res.status;
      if (status === 401 || status === 403) {
        throw new LlmAuthError(`ollama rejected request (HTTP ${status})`);
      }
      if (status === 404) {
        throw new LlmModelNotFoundError();
      }
      if (status === 429 || status >= 500) {
        throw new LlmTransientError(`ollama returned HTTP ${status}`);
      }

      let payload: OllamaChatResponse;
      try {
        payload = (await res.json()) as OllamaChatResponse;
      } catch {
        throw new LlmResponseError(`ollama returned non-JSON response (HTTP ${status})`, status);
      }

      if (!res.ok) {
        const safeErr = typeof payload.error === "string" ? payload.error.slice(0, 120) : "";
        if (safeErr.toLowerCase().includes("not found")) {
          throw new LlmModelNotFoundError();
        }
        throw new LlmResponseError(
          `ollama failed with HTTP ${status}${safeErr ? `: ${safeErr}` : ""}`,
          status,
        );
      }

      return { status, payload };
    } catch (err) {
      if (
        err instanceof LlmAuthError ||
        err instanceof LlmModelNotFoundError ||
        err instanceof LlmTransientError ||
        err instanceof LlmResponseError
      ) {
        throw err;
      }
      if (timedOut) {
        throw new LlmTransientError(`ollama request timed out after ${this.requestTimeoutMs} ms`);
      }
      if (args.signal?.aborted || isLocalAbortError(err)) {
        throw err;
      }
      const msg = err instanceof Error ? scrubLlmSecrets(err.message) : "Network error";
      throw new LlmTransientError(`Unable to reach Ollama at ${this.endpoint}: ${msg}`);
    } finally {
      clearTimeout(timer);
      args.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  async generateJson<T>(args: {
    system: string;
    user: string;
    schema: ZodType<T>;
    maxTokens?: number;
    signal?: AbortSignal;
  }): Promise<T> {
    const numPredict = args.maxTokens ?? 1400;
    const jsonSchema = toVendorJsonSchema(args.schema, "openai");

    const buildBody = (formatValue: unknown): Record<string, unknown> => ({
      model: this.model,
      stream: false,
      format: formatValue,
      options: {
        temperature: 0.1,
        num_predict: numPredict,
      },
      messages: [
        { role: "system", content: args.system },
        { role: "user", content: args.user },
      ],
    });

    let chatRes: { status: number; payload: OllamaChatResponse };
    try {
      chatRes = await this.postChat({ body: buildBody(jsonSchema), signal: args.signal });
    } catch (err) {
      // Older Ollama builds or custom endpoints may reject complex JSON schemas with HTTP 400.
      if (err instanceof LlmResponseError && err.httpStatus === 400) {
        chatRes = await this.postChat({ body: buildBody("json"), signal: args.signal });
      } else {
        throw err;
      }
    }

    const content = cleanLocalModelText(chatRes.payload.message?.content ?? "");
    if (!content) {
      throw new LlmResponseError("ollama returned an empty message content");
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(content);
    } catch {
      throw new LlmResponseError("ollama returned invalid JSON");
    }

    return validateParsedJson(args.schema, parsedJson, true);
  }

  async generateText(args: {
    system: string;
    user: string;
    signal?: AbortSignal;
  }): Promise<string> {
    const chatRes = await this.postChat({
      body: {
        model: this.model,
        stream: false,
        options: {
          temperature: 0.2,
          num_predict: 1024,
        },
        messages: [
          { role: "system", content: args.system },
          { role: "user", content: args.user },
        ],
      },
      signal: args.signal,
    });

    const content = cleanLocalModelText(chatRes.payload.message?.content ?? "");
    if (!content) {
      throw new LlmResponseError("ollama returned an empty text response");
    }
    return content;
  }
}
