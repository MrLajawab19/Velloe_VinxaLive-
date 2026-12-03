import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findOverriddenEnvVars, parseEnv } from "../env.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("parseEnv", () => {
  it("applies safe mock defaults when variables are omitted", () => {
    const env = parseEnv({});
    expect(env.PORT).toBe(4000);
    expect(env.WEB_ORIGIN).toBe("http://localhost:3000");
    expect(env.PUBLIC_BASE_URL).toBe("http://localhost:3000");
    expect(env.DATABASE_PATH).toBe("./data/vinxa.db");
    expect(env.AUDIO_DIR).toBe("./data/audio");
    expect(env.STT_PROVIDER).toBe("mock");
    expect(env.LLM_PROVIDER).toBe("mock");
    expect(env.MAX_RECORDING_MINUTES).toBe(120);
  });

  it("treats empty strings for defaulted fields as omitted", () => {
    const env = parseEnv({
      PORT: "",
      WEB_ORIGIN: "",
      STT_PROVIDER: "",
      LLM_PROVIDER: "",
      MAX_RECORDING_MINUTES: "",
    });
    expect(env.PORT).toBe(4000);
    expect(env.WEB_ORIGIN).toBe("http://localhost:3000");
    expect(env.STT_PROVIDER).toBe("mock");
    expect(env.LLM_PROVIDER).toBe("mock");
    expect(env.MAX_RECORDING_MINUTES).toBe(120);
  });

  it("accepts valid custom cloud and recording cap configuration", () => {
    const env = parseEnv({
      PORT: "4500",
      WEB_ORIGIN: "http://127.0.0.1:3000",
      STT_PROVIDER: "deepgram",
      STT_API_KEY: "test-key",
      LLM_PROVIDER: "openai",
      LLM_API_KEY: "test-llm-key",
      LLM_MODEL: "custom-model-id",
      LLM_ENDPOINT: "https://api.example.test",
      MAX_RECORDING_MINUTES: "90",
    });
    expect(env.PORT).toBe(4500);
    expect(env.WEB_ORIGIN).toBe("http://127.0.0.1:3000");
    expect(env.STT_PROVIDER).toBe("deepgram");
    expect(env.LLM_PROVIDER).toBe("openai");
    expect(env.LLM_MODEL).toBe("custom-model-id");
    expect(env.MAX_RECORDING_MINUTES).toBe(90);
  });

  it("fails fast with clear errors when real provider keys or LLM_MODEL are missing", () => {
    expect(() => parseEnv({ STT_PROVIDER: "deepgram" })).toThrow(/STT_API_KEY/);

    for (const provider of ["gemini", "openai", "anthropic"] as const) {
      expect(() =>
        parseEnv({
          LLM_PROVIDER: provider,
          LLM_MODEL: "custom-model",
        }),
      ).toThrow(/LLM_API_KEY/);

      expect(() =>
        parseEnv({
          LLM_PROVIDER: provider,
          LLM_API_KEY: "test-key",
        }),
      ).toThrow(/LLM_MODEL/);
    }
  });

  it("fails fast on invalid PORT, WEB_ORIGIN, LLM_ENDPOINT, MAX_RECORDING_MINUTES, or provider names", () => {
    expect(() => parseEnv({ PORT: "not-a-port" })).toThrow(
      /Invalid environment configuration[\s\S]*PORT/,
    );
    expect(() => parseEnv({ WEB_ORIGIN: "not-a-url" })).toThrow(
      /Invalid environment configuration[\s\S]*WEB_ORIGIN/,
    );
    expect(() => parseEnv({ LLM_ENDPOINT: "not-a-url" })).toThrow(
      /Invalid environment configuration[\s\S]*LLM_ENDPOINT/,
    );
    expect(() => parseEnv({ MAX_RECORDING_MINUTES: "0" })).toThrow(/MAX_RECORDING_MINUTES/);
    expect(() => parseEnv({ MAX_RECORDING_MINUTES: "601" })).toThrow(/MAX_RECORDING_MINUTES/);
    expect(() => parseEnv({ STT_PROVIDER: "unknown-stt" })).toThrow(
      /Invalid environment configuration[\s\S]*STT_PROVIDER/,
    );
    expect(() => parseEnv({ LLM_PROVIDER: "unknown-llm" })).toThrow(
      /Invalid environment configuration[\s\S]*LLM_PROVIDER/,
    );
  });

  it("normalizes LLM_MODEL (whitespace, surrounding quotes, models/ prefix) and LLM_ENDPOINT (whitespace, quotes, trailing slashes)", () => {
    const env = parseEnv({
      LLM_PROVIDER: "gemini",
      LLM_API_KEY: "test-key",
      LLM_MODEL: '  "models/gemini-2.5-flash"  ',
      LLM_ENDPOINT: "  'https://proxy.example.test///'  ",
    });
    expect(env.LLM_MODEL).toBe("gemini-2.5-flash");
    expect(env.LLM_ENDPOINT).toBe("https://proxy.example.test");

    const singleQuoted = parseEnv({
      LLM_PROVIDER: "gemini",
      LLM_API_KEY: "test-key",
      LLM_MODEL: "'models/gemini-custom'",
      LLM_ENDPOINT: '""',
    });
    expect(singleQuoted.LLM_MODEL).toBe("gemini-custom");
    expect(singleQuoted.LLM_ENDPOINT).toBe("");
  });

  it("detects when process.env overrides keys set in .env without returning values", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vinxa-env-test-"));
    tempDirs.push(dir);
    const envPath = path.join(dir, ".env");
    fs.writeFileSync(
      envPath,
      "LLM_PROVIDER=gemini\nLLM_MODEL=gemini-2.5-flash\nLLM_ENDPOINT=\n",
      "utf8",
    );

    const conflicts = findOverriddenEnvVars(
      ["LLM_PROVIDER", "LLM_MODEL", "LLM_ENDPOINT"],
      {
        LLM_PROVIDER: "openai",
        LLM_MODEL: "gemini-2.5-flash",
      },
      envPath,
    );
    expect(conflicts).toEqual(["LLM_PROVIDER"]);
  });
});
