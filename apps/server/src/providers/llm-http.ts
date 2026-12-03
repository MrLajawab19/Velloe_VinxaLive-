import { z, type ZodType } from "zod";

const DEFAULT_LLM_REQUEST_TIMEOUT_MS = 30_000;

export type LlmVendor = "gemini" | "openai" | "anthropic";

export type FetchLike = typeof fetch;

export interface CloudLlmConfig {
  apiKey: string;
  model: string;
  endpoint?: string;
  fetchFn?: FetchLike;
  requestTimeoutMs?: number;
}

export class LlmAuthError extends Error {
  readonly terminal = true;

  constructor(message = "LLM key rejected") {
    super(message);
    this.name = "LlmAuthError";
  }
}

export class LlmTransientError extends Error {
  readonly retryable = true;

  constructor(message: string) {
    super(message);
    this.name = "LlmTransientError";
  }
}

export class LlmResponseError extends Error {
  constructor(
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "LlmResponseError";
  }
}

export const LLM_NOT_FOUND_MESSAGE =
  "Model or endpoint not found: check LLM_MODEL (bare name, no 'models/' prefix) and LLM_ENDPOINT";

export class LlmModelNotFoundError extends LlmResponseError {
  constructor() {
    super(LLM_NOT_FOUND_MESSAGE, 404);
    this.name = "LlmModelNotFoundError";
  }
}

export class LlmMaxTokensError extends LlmResponseError {
  constructor(message = "LLM output hit maxOutputTokens limit") {
    super(message);
    this.name = "LlmMaxTokensError";
  }
}

export class LlmBlockedError extends LlmResponseError {
  constructor(message = "LLM response blocked by content filter") {
    super(message);
    this.name = "LlmBlockedError";
  }
}

/**
 * Removes any accidental occurrence of an API key or auth header value from error messages.
 */
export function scrubLlmSecrets(raw: string, apiKey?: string): string {
  let out = raw;
  if (apiKey && apiKey.length > 0) {
    out = out.split(apiKey).join("[REDACTED]");
  }
  out = out.replace(/(Bearer|Token)\s+[A-Za-z0-9._-]{8,}/gi, "$1 [REDACTED]");
  return out;
}

const GEMINI_UNSUPPORTED_KEYWORDS = new Set([
  "minLength",
  "maxLength",
  "pattern",
  "minProperties",
  "maxProperties",
  "uniqueItems",
  "contains",
  "minContains",
  "maxContains",
]);

const OPENAI_UNSUPPORTED_KEYWORDS = new Set([
  "$schema",
  "default",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "pattern",
  "format",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minProperties",
  "maxProperties",
  "uniqueItems",
]);

const ANTHROPIC_UNSUPPORTED_KEYWORDS = new Set([
  "$schema",
  "default",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "pattern",
  "format",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minProperties",
  "maxProperties",
  "uniqueItems",
  "not",
]);

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function makeNullableSchema(node: Record<string, unknown>): Record<string, unknown> {
  if (typeof node.type === "string" && node.type !== "null") {
    return { ...node, type: [node.type, "null"] };
  }
  if (Array.isArray(node.type)) {
    if (node.type.includes("null")) {
      return node;
    }
    return { ...node, type: [...node.type, "null"] };
  }
  return { anyOf: [node, { type: "null" }] };
}

function sanitizeSchemaNode(
  node: unknown,
  vendor: LlmVendor,
  unsupportedKeys: Set<string>,
): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeSchemaNode(item, vendor, unsupportedKeys));
  }
  if (!isPlainRecord(node)) {
    return node;
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(node)) {
    if (unsupportedKeys.has(key)) {
      continue;
    }
    out[key] = sanitizeSchemaNode(val, vendor, unsupportedKeys);
  }

  if (out.type === "object" && isPlainRecord(out.properties)) {
    if (vendor === "openai") {
      out.additionalProperties = false;
      const existingRequired = new Set<string>(
        Array.isArray(out.required)
          ? out.required.filter((r): r is string => typeof r === "string")
          : [],
      );
      const nextProps: Record<string, unknown> = {};
      const nextRequired: string[] = [];

      for (const [propKey, propSchema] of Object.entries(out.properties)) {
        nextRequired.push(propKey);
        if (existingRequired.has(propKey)) {
          nextProps[propKey] = propSchema;
        } else if (isPlainRecord(propSchema)) {
          nextProps[propKey] = makeNullableSchema(propSchema);
        } else {
          nextProps[propKey] = propSchema;
        }
      }
      out.properties = nextProps;
      out.required = nextRequired;
    } else if (vendor === "anthropic") {
      out.additionalProperties = false;
    }
  }

  return out;
}

/**
 * Converts a Zod schema into a vendor-compatible JSON Schema with unsupported keywords stripped.
 */
export function toVendorJsonSchema<T>(
  schema: ZodType<T>,
  vendor: LlmVendor,
): Record<string, unknown> {
  const raw = z.toJSONSchema(schema) as Record<string, unknown>;
  const unsupported =
    vendor === "gemini"
      ? GEMINI_UNSUPPORTED_KEYWORDS
      : vendor === "openai"
        ? OPENAI_UNSUPPORTED_KEYWORDS
        : ANTHROPIC_UNSUPPORTED_KEYWORDS;
  return sanitizeSchemaNode(raw, vendor, unsupported) as Record<string, unknown>;
}

/**
 * Recursively strips null properties (used only if strict optional->nullable conversion yields null).
 */
export function stripNullObjectProperties(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripNullObjectProperties);
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === null) {
      continue;
    }
    out[k] = stripNullObjectProperties(v);
  }
  return out;
}

export function validateParsedJson<T>(
  schema: ZodType<T>,
  candidate: unknown,
  allowNullStrip = false,
): T {
  const first = schema.safeParse(candidate);
  if (first.success) {
    return first.data;
  }
  if (allowNullStrip) {
    const stripped = stripNullObjectProperties(candidate);
    const second = schema.safeParse(stripped);
    if (second.success) {
      return second.data;
    }
  }
  // Always throw the canonical ZodError for consistency with the notes pipeline.
  return schema.parse(candidate);
}

export function throwForHttpStatus(status: number, vendor: LlmVendor): never {
  if (status === 401 || status === 403) {
    throw new LlmAuthError("LLM key rejected");
  }
  if (status === 404) {
    throw new LlmModelNotFoundError();
  }
  if (status === 429) {
    throw new LlmTransientError(`${vendor} rate limited (HTTP 429)`);
  }
  if (status >= 500) {
    throw new LlmTransientError(`${vendor} upstream error (HTTP ${status})`);
  }
  throw new LlmResponseError(`${vendor} rejected request (HTTP ${status})`, status);
}

/**
 * Executes a vendor HTTP JSON POST with hard timeout, AbortSignal propagation, and secret-safe error mapping.
 */
export async function postVendorJson(args: {
  vendor: LlmVendor;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  apiKey: string;
  signal?: AbortSignal;
  fetchFn?: FetchLike;
  requestTimeoutMs?: number;
}): Promise<unknown> {
  const fetchImpl = args.fetchFn ?? fetch;
  const timeoutMs = args.requestTimeoutMs ?? DEFAULT_LLM_REQUEST_TIMEOUT_MS;
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }

  const combinedSignal = args.signal
    ? AbortSignal.any([args.signal, timeoutController.signal])
    : timeoutController.signal;

  try {
    let response: Response;
    try {
      response = await fetchImpl(args.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...args.headers,
        },
        body: JSON.stringify(args.body),
        signal: combinedSignal,
      });
    } catch (err) {
      if (combinedSignal.aborted) {
        if (err instanceof Error && err.name === "AbortError") {
          throw err;
        }
        const abortErr = new Error("LLM request aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      const msg = scrubLlmSecrets(
        err instanceof Error ? err.message : "Network error",
        args.apiKey,
      );
      throw new LlmTransientError(`${args.vendor} network failure: ${msg}`);
    }

    if (!response.ok) {
      // Consume/ignore response body without exposing vendor payload or keys in errors.
      try {
        await response.arrayBuffer();
      } catch {
        // Ignore body drain errors.
      }
      throwForHttpStatus(response.status, args.vendor);
    }

    try {
      return await response.json();
    } catch {
      throw new LlmResponseError(`${args.vendor} returned invalid JSON envelope`);
    }
  } finally {
    clearTimeout(timer);
  }
}
