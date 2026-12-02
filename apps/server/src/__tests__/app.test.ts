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
      expect(okRes.json()).toEqual({ status: "ok" });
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
});
