import { describe, expect, it } from "vitest";
import { parseEnv } from "../env.js";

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
  });

  it("treats empty strings for defaulted fields as omitted", () => {
    const env = parseEnv({
      PORT: "",
      WEB_ORIGIN: "",
      STT_PROVIDER: "",
      LLM_PROVIDER: "",
    });
    expect(env.PORT).toBe(4000);
    expect(env.WEB_ORIGIN).toBe("http://localhost:3000");
    expect(env.STT_PROVIDER).toBe("mock");
    expect(env.LLM_PROVIDER).toBe("mock");
  });

  it("accepts valid custom configuration", () => {
    const env = parseEnv({
      PORT: "4500",
      WEB_ORIGIN: "http://127.0.0.1:3000",
      STT_PROVIDER: "deepgram",
      STT_API_KEY: "test-key",
      LLM_PROVIDER: "openai",
      LLM_API_KEY: "test-llm-key",
    });
    expect(env.PORT).toBe(4500);
    expect(env.WEB_ORIGIN).toBe("http://127.0.0.1:3000");
    expect(env.STT_PROVIDER).toBe("deepgram");
    expect(env.LLM_PROVIDER).toBe("openai");
  });

  it("fails fast with a clear message on invalid PORT", () => {
    expect(() => parseEnv({ PORT: "not-a-port" })).toThrow(
      /Invalid environment configuration[\s\S]*PORT/,
    );
  });

  it("fails fast with a clear message on invalid WEB_ORIGIN", () => {
    expect(() => parseEnv({ WEB_ORIGIN: "not-a-url" })).toThrow(
      /Invalid environment configuration[\s\S]*WEB_ORIGIN/,
    );
  });

  it("fails fast with a clear message on unknown STT_PROVIDER or LLM_PROVIDER", () => {
    expect(() => parseEnv({ STT_PROVIDER: "unknown-stt" })).toThrow(
      /Invalid environment configuration[\s\S]*STT_PROVIDER/,
    );
    expect(() => parseEnv({ LLM_PROVIDER: "unknown-llm" })).toThrow(
      /Invalid environment configuration[\s\S]*LLM_PROVIDER/,
    );
  });
});
