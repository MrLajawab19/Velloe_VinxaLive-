import { describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { parseEnv } from "../env.js";

describe("GET /api/health", () => {
  it("returns 200 ok and restricts CORS to WEB_ORIGIN", async () => {
    const env = parseEnv({
      WEB_ORIGIN: "http://localhost:3000",
      DATABASE_PATH: ":memory:",
    });
    const app = await buildApp(env);

    try {
      const okRes = await app.inject({
        method: "GET",
        url: "/api/health",
        headers: { origin: "http://localhost:3000" },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json()).toEqual({
        status: "ok",
        providers: { stt: "mock", llm: "mock" },
      });
      expect(okRes.headers["access-control-allow-origin"]).toBe("http://localhost:3000");

      const blockedRes = await app.inject({
        method: "GET",
        url: "/api/health",
        headers: { origin: "http://evil.example.com" },
      });
      expect(blockedRes.headers["access-control-allow-origin"]).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it("reports active provider names without exposing API keys, model names, or endpoints", async () => {
    const env = parseEnv({
      WEB_ORIGIN: "http://localhost:3000",
      DATABASE_PATH: ":memory:",
      STT_PROVIDER: "deepgram",
      STT_API_KEY: "dg-secret-key-abc",
      LLM_PROVIDER: "openai",
      LLM_API_KEY: "sk-secret-xyz",
      LLM_MODEL: "gpt-4o-mini",
      LLM_ENDPOINT: "https://internal.proxy.example/v1",
    });
    const app = await buildApp(env);

    try {
      const res = await app.inject({
        method: "GET",
        url: "/api/health",
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body).toEqual({
        status: "ok",
        providers: { stt: "deepgram", llm: "openai" },
      });

      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain("dg-secret-key-abc");
      expect(serialized).not.toContain("sk-secret-xyz");
      expect(serialized).not.toContain("gpt-4o-mini");
      expect(serialized).not.toContain("internal.proxy.example");
    } finally {
      await app.close();
    }
  });
});
