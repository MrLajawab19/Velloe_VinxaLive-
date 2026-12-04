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
  "anthropic",
  "openai",
  "azure-openai",
  "gemini",
]);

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
