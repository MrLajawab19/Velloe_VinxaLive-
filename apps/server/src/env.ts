import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { z } from "zod";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "../../..");

const emptyToUndefined = (val: unknown): unknown => (val === "" ? undefined : val);

/**
 * Normalizes LLM_MODEL by trimming whitespace, stripping surrounding single or double quotes,
 * and removing a leading "models/" prefix (Gemini resource prefix) so a bare model ID remains.
 */
export function normalizeLlmModel(val: unknown): unknown {
  if (typeof val !== "string") {
    return val;
  }
  let s = val.trim();
  while (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/^models\//i, "").trim();
  return s;
}

/**
 * Normalizes LLM_ENDPOINT by trimming whitespace, stripping surrounding single or double quotes,
 * and removing trailing slashes.
 */
export function normalizeLlmEndpoint(val: unknown): unknown {
  if (typeof val !== "string") {
    return val;
  }
  let s = val.trim();
  while (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    s = s.slice(1, -1).trim();
  }
  return s.replace(/\/+$/, "");
}

export const SttProviderNameSchema = z.enum([
  "mock",
  "deepgram",
  "assemblyai",
  "azure",
  "whisper-local",
]);

export const LlmProviderNameSchema = z.enum([
  "mock",
  "ollama",
  "anthropic",
  "openai",
  "azure-openai",
  "gemini",
]);

export const EmbeddingProviderNameSchema = z.enum(["auto", "mock", "ollama"]);
export const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
export const DEFAULT_OLLAMA_LLM_MODEL = "qwen2.5:3b";
export const DEFAULT_OLLAMA_EMBEDDING_MODEL = "nomic-embed-text";

export const BotProviderNameSchema = z.enum(["mock", "recall"]);
export const RecallRegionSchema = z.enum([
  "us-west-2",
  "us-east-1",
  "eu-central-1",
  "ap-northeast-1",
]);
export const RecallTranscriptionProviderSchema = z.enum([
  "recallai_streaming",
  "deepgram_streaming",
]);

const boolFromEnv = (defaultValue: boolean) =>
  z.preprocess((val) => {
    if (val === undefined || val === "") {
      return defaultValue;
    }
    if (typeof val === "boolean") {
      return val;
    }
    if (typeof val === "string") {
      const lower = val.trim().toLowerCase();
      if (lower === "true" || lower === "1" || lower === "yes") {
        return true;
      }
      if (lower === "false" || lower === "0" || lower === "no") {
        return false;
      }
    }
    return val;
  }, z.boolean());

const REAL_CLOUD_LLM_PROVIDERS = new Set(["gemini", "openai", "anthropic"]);

export const EnvSchema = z
  .object({
    PORT: z.preprocess(emptyToUndefined, z.coerce.number().int().positive().default(4000)),
    WEB_ORIGIN: z.preprocess(emptyToUndefined, z.string().url().default("http://localhost:3000")),
    PUBLIC_BASE_URL: z.preprocess(
      emptyToUndefined,
      z.string().url().default("http://localhost:3000"),
    ),
    DATABASE_PATH: z.preprocess(emptyToUndefined, z.string().min(1).default("./data/vinxa.db")),
    AUDIO_DIR: z.preprocess(emptyToUndefined, z.string().min(1).default("./data/audio")),
    STT_PROVIDER: z.preprocess(emptyToUndefined, SttProviderNameSchema.default("mock")),
    STT_API_KEY: z.string().default(""),
    STT_REGION: z.string().default(""),
    LLM_PROVIDER: z.preprocess(emptyToUndefined, LlmProviderNameSchema.default("mock")),
    LLM_API_KEY: z.string().default(""),
    LLM_MODEL: z.preprocess(normalizeLlmModel, z.string().default("")),
    LLM_ENDPOINT: z.preprocess(normalizeLlmEndpoint, z.string().default("")),
    OLLAMA_BASE_URL: z.preprocess(
      normalizeLlmEndpoint,
      z.string().default(DEFAULT_OLLAMA_BASE_URL),
    ),
    EMBEDDING_PROVIDER: z.preprocess(emptyToUndefined, EmbeddingProviderNameSchema.default("auto")),
    EMBEDDING_MODEL: z.preprocess(normalizeLlmModel, z.string().default("")),
    MAX_RECORDING_MINUTES: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).max(600).default(120),
    ),
    SPEAKER_REFINEMENT: z.preprocess(emptyToUndefined, z.enum(["auto", "off"]).default("auto")),
    SPEAKER_REFINEMENT_MAX_MINUTES: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).max(120).default(30),
    ),
    SPEAKER_REFINEMENT_MAX_TOTAL_MB: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).max(2048).default(256),
    ),
    WEBHOOK_SIGNING_SECRET: z.string().default(""),
    BOT_PROVIDER: z.preprocess(emptyToUndefined, BotProviderNameSchema.default("mock")),
    BOT_NAME: z.preprocess(emptyToUndefined, z.string().trim().min(1).max(64).default("Vinxa Bot")),
    RECALL_API_KEY: z.string().default(""),
    RECALL_REGION: z.preprocess(emptyToUndefined, RecallRegionSchema.default("us-west-2")),
    RECALL_WEBHOOK_SECRET: z.string().default(""),
    RECALL_TRANSCRIPTION_PROVIDER: z.preprocess(
      emptyToUndefined,
      RecallTranscriptionProviderSchema.default("recallai_streaming"),
    ),
    PUBLIC_WEBHOOK_URL: z.preprocess(normalizeLlmEndpoint, z.string().default("")),
    WEBHOOK_INGRESS_PORT: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).max(65535).default(4001),
    ),
    BOT_WAITING_ROOM_TIMEOUT_SEC: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(30).max(3600).default(600),
    ),
    BOT_NOONE_JOINED_TIMEOUT_SEC: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(30).max(3600).default(300),
    ),
    BOT_INACTIVITY_TIMEOUT_SEC: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(10).max(3600).default(600),
    ),
    BOT_AUTO_DELETE_MEDIA: boolFromEnv(true),
    BOT_RATE_LIMIT_PER_MIN: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).max(60).default(5),
    ),
  })
  .superRefine((data, ctx) => {
    if (data.STT_PROVIDER === "deepgram" && !data.STT_API_KEY.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["STT_API_KEY"],
        message: "STT_API_KEY is required when STT_PROVIDER=deepgram",
      });
    }

    if (REAL_CLOUD_LLM_PROVIDERS.has(data.LLM_PROVIDER)) {
      if (!data.LLM_API_KEY.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["LLM_API_KEY"],
          message: `LLM_API_KEY is required when LLM_PROVIDER=${data.LLM_PROVIDER}`,
        });
      }
      if (!data.LLM_MODEL.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["LLM_MODEL"],
          message: `LLM_MODEL is required when LLM_PROVIDER=${data.LLM_PROVIDER}. Pick a current fast model from your provider's docs and set LLM_MODEL in .env.`,
        });
      }
    }

    const endpoint = data.LLM_ENDPOINT.trim();
    if (endpoint.length > 0) {
      const urlCheck = z.string().url().safeParse(endpoint);
      if (!urlCheck.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["LLM_ENDPOINT"],
          message: "LLM_ENDPOINT must be a valid URL when specified",
        });
      }
    }

    const ollamaUrl = data.OLLAMA_BASE_URL.trim() || DEFAULT_OLLAMA_BASE_URL;
    const ollamaUrlCheck = z.string().url().safeParse(ollamaUrl);
    if (!ollamaUrlCheck.success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["OLLAMA_BASE_URL"],
        message: "OLLAMA_BASE_URL must be a valid URL",
      });
    }

    const publicWebhook = data.PUBLIC_WEBHOOK_URL.trim();
    if (publicWebhook.length > 0) {
      let parsedWebhookUrl: URL | null = null;
      try {
        parsedWebhookUrl = new URL(publicWebhook);
      } catch {
        parsedWebhookUrl = null;
      }
      if (!parsedWebhookUrl || parsedWebhookUrl.protocol !== "https:") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["PUBLIC_WEBHOOK_URL"],
          message: "PUBLIC_WEBHOOK_URL must be a valid https:// URL when specified",
        });
      }
    }

    if (data.BOT_PROVIDER === "recall") {
      if (!data.RECALL_API_KEY.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["RECALL_API_KEY"],
          message: "RECALL_API_KEY is required when BOT_PROVIDER=recall",
        });
      }
      if (!data.RECALL_WEBHOOK_SECRET.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["RECALL_WEBHOOK_SECRET"],
          message:
            "RECALL_WEBHOOK_SECRET is required when BOT_PROVIDER=recall (copy workspace verification secret from Recall dashboard)",
        });
      }
      if (data.WEBHOOK_INGRESS_PORT === data.PORT) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["WEBHOOK_INGRESS_PORT"],
          message: "WEBHOOK_INGRESS_PORT must differ from main API PORT to isolate public ingress",
        });
      }
    }
  });

export type ServerEnv = z.infer<typeof EnvSchema>;

/**
 * Returns names of variables where an existing processEnv entry differs from the repository .env file.
 * Returns variable names only (never values) so callers can warn without leaking secrets.
 */
export function findOverriddenEnvVars(
  keys: readonly string[],
  processEnv: Record<string, string | undefined> = process.env,
  envFilePath: string = path.resolve(REPO_ROOT, ".env"),
): string[] {
  if (!fs.existsSync(envFilePath)) {
    return [];
  }
  const fileVars = dotenv.parse(fs.readFileSync(envFilePath, "utf8"));
  const overridden: string[] = [];
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(processEnv, key)) {
      continue;
    }
    const liveVal = processEnv[key];
    if (liveVal === undefined) {
      continue;
    }
    const fileVal = Object.prototype.hasOwnProperty.call(fileVars, key) ? fileVars[key] : undefined;
    if (fileVal !== undefined && liveVal !== fileVal) {
      overridden.push(key);
    }
  }
  return overridden;
}

/**
 * Validates raw environment variables against EnvSchema and fails fast with a readable error.
 */
export function parseEnv(rawEnv: Record<string, string | undefined>): ServerEnv {
  const parsed = EnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => {
        const key = issue.path.length > 0 ? issue.path.join(".") : "env";
        return `- ${key}: ${issue.message}`;
      })
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${details}`);
  }
  return parsed.data;
}

/**
 * Loads .env from the repository root (without overriding existing process.env) and validates it.
 */
export function loadEnv(): ServerEnv {
  dotenv.config({ path: path.resolve(REPO_ROOT, ".env"), quiet: true });
  return parseEnv(process.env);
}
