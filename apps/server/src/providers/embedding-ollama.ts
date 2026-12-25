import { DEFAULT_OLLAMA_BASE_URL, DEFAULT_OLLAMA_EMBEDDING_MODEL } from "../env.js";
import { type EmbeddingProvider, normalizeVectorL2 } from "./embedding.js";
import {
  type FetchLike,
  LlmModelNotFoundError,
  LlmResponseError,
  LlmTransientError,
  scrubLlmSecrets,
} from "./llm-http.js";

const DEFAULT_EMBED_TIMEOUT_MS = 30_000;
const MAX_OLLAMA_EMBED_BATCH = 16;

export interface OllamaEmbeddingConfig {
  model?: string;
  endpoint?: string;
  fetchFn?: FetchLike;
  requestTimeoutMs?: number;
}

interface OllamaEmbedResponse {
  embeddings?: unknown;
  error?: string;
}

export function buildOllamaEmbedUrl(endpoint?: string): string {
  const base = (endpoint?.trim() || DEFAULT_OLLAMA_BASE_URL).replace(/\/+$/, "");
  return `${base}/api/embed`;
}

/**
 * Generates L2-normalized dense embeddings via Ollama's /api/embed endpoint.
 */
export class OllamaEmbeddingProvider implements EmbeddingProvider {
  readonly name = "ollama";
  readonly model: string;
  readonly endpoint: string;
  private readonly fetchFn: FetchLike;
  private readonly requestTimeoutMs: number;

  constructor(config: OllamaEmbeddingConfig = {}) {
    this.model = config.model?.trim() || DEFAULT_OLLAMA_EMBEDDING_MODEL;
    this.endpoint = (config.endpoint?.trim() || DEFAULT_OLLAMA_BASE_URL).replace(/\/+$/, "");
    this.fetchFn = config.fetchFn ?? fetch;
    this.requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS;
  }

  private async embedBatch(
    texts: readonly string[],
    signal?: AbortSignal,
  ): Promise<Float32Array[]> {
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        controller.abort();
      } else {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.requestTimeoutMs);

    try {
      const res = await this.fetchFn(buildOllamaEmbedUrl(this.endpoint), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.model,
          input: texts,
          truncate: true,
        }),
        signal: controller.signal,
      });

      if (res.status === 404) {
        throw new LlmModelNotFoundError();
      }
      if (res.status === 429 || res.status >= 500) {
        throw new LlmTransientError(`ollama embed returned HTTP ${res.status}`);
      }

      const payload = (await res.json()) as OllamaEmbedResponse;
      if (!res.ok) {
        const msg = typeof payload.error === "string" ? payload.error.slice(0, 120) : "";
        if (msg.toLowerCase().includes("not found")) {
          throw new LlmModelNotFoundError();
        }
        throw new LlmResponseError(`ollama embed failed (HTTP ${res.status}): ${msg}`, res.status);
      }

      if (!Array.isArray(payload.embeddings) || payload.embeddings.length !== texts.length) {
        throw new LlmResponseError("ollama embed returned mismatched vector count");
      }

      return payload.embeddings.map((row) => {
        if (!Array.isArray(row) || row.length === 0) {
          throw new LlmResponseError("ollama embed returned empty vector");
        }
        const vec = new Float32Array(row.length);
        for (let i = 0; i < row.length; i += 1) {
          const val = row[i];
          if (typeof val !== "number" || !Number.isFinite(val)) {
            throw new LlmResponseError("ollama embed returned non-numeric component");
          }
          vec[i] = val;
        }
        return normalizeVectorL2(vec);
      });
    } catch (err) {
      if (
        err instanceof LlmModelNotFoundError ||
        err instanceof LlmTransientError ||
        err instanceof LlmResponseError
      ) {
        throw err;
      }
      if (timedOut) {
        throw new LlmTransientError(`ollama embed timed out after ${this.requestTimeoutMs} ms`);
      }
      if (signal?.aborted) {
        throw err;
      }
      const msg = err instanceof Error ? scrubLlmSecrets(err.message) : "Network error";
      throw new LlmTransientError(`Unable to reach Ollama embeddings at ${this.endpoint}: ${msg}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  async embed(texts: readonly string[], signal?: AbortSignal): Promise<Float32Array[]> {
    if (texts.length === 0) {
      return [];
    }
    const output: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += MAX_OLLAMA_EMBED_BATCH) {
      const slice = texts.slice(i, i + MAX_OLLAMA_EMBED_BATCH);
      const batch = await this.embedBatch(slice, signal);
      output.push(...batch);
    }
    return output;
  }
}
