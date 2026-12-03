import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { NotesOutputSchema } from "@vinxa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildApp } from "../app.js";
import { openDatabase } from "../db/connection.js";
import { createMeetingRepository } from "../db/repository.js";
import { parseEnv } from "../env.js";
import { AnthropicLlmProvider } from "../providers/llm-anthropic.js";
import { GeminiLlmProvider } from "../providers/llm-gemini.js";
import {
  LLM_NOT_FOUND_MESSAGE,
  LlmAuthError,
  LlmBlockedError,
  LlmMaxTokensError,
  LlmModelNotFoundError,
  LlmResponseError,
  LlmTransientError,
} from "../providers/llm-http.js";
import { OpenAiLlmProvider } from "../providers/llm-openai.js";

const StrictSampleSchema = z.object({
  title: z.string().trim().min(1).max(20),
  code: z.string().regex(/^[A-Z]+$/),
  tags: z.array(z.string()).min(1).max(3),
  owner: z.string().max(10).optional(),
});

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Cloud LLM adapters (Gemini, OpenAI, Anthropic)", () => {
  it("builds correct Gemini request, strips unsupported keywords, enforces Zod limits, and maps 401/429/500/bad JSON", async () => {
    const calls: Array<{
      url: string;
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }> = [];
    const key = "gem-secret-test-key";

    let nextResponse: { status: number; body: unknown } = {
      status: 200,
      body: {
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    title: "Sprint Sync",
                    code: "ALPHA",
                    tags: ["one"],
                  }),
                },
              ],
            },
          },
        ],
      },
    };

    const provider = new GeminiLlmProvider({
      apiKey: key,
      model: "custom-fast-model",
      fetchFn: async (input, init) => {
        calls.push({
          url: String(input),
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return new Response(JSON.stringify(nextResponse.body), {
          status: nextResponse.status,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    const out = await provider.generateJson({
      system: "Sys prompt",
      user: "User prompt",
      schema: StrictSampleSchema,
      maxTokens: 512,
    });
    expect(out).toEqual({ title: "Sprint Sync", code: "ALPHA", tags: ["one"] });

    expect(calls[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/custom-fast-model:generateContent",
    );
    expect(calls[0]?.url).not.toContain(key);
    expect(calls[0]?.headers["x-goog-api-key"]).toBe(key);

    const genConfig = calls[0]?.body.generationConfig as Record<string, unknown>;
    expect(genConfig.responseMimeType).toBe("application/json");
    expect(genConfig.maxOutputTokens).toBeGreaterThanOrEqual(2048);
    expect(genConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
    const serializedSchema = JSON.stringify(genConfig.responseJsonSchema);
    expect(serializedSchema).not.toContain("minLength");
    expect(serializedSchema).not.toContain("maxLength");
    expect(serializedSchema).not.toContain('"pattern"');

    // Response violating stripped Zod limits (e.g. title > 20 chars) is rejected locally by Zod.
    nextResponse = {
      status: 200,
      body: {
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    title: "A".repeat(40),
                    code: "bad-lowercase",
                    tags: ["one"],
                  }),
                },
              ],
            },
          },
        ],
      },
    };
    await expect(
      provider.generateJson({ system: "S", user: "U", schema: StrictSampleSchema }),
    ).rejects.toThrow();

    // Non-JSON text output rejected cleanly.
    nextResponse = {
      status: 200,
      body: { candidates: [{ content: { parts: [{ text: "not json" }] } }] },
    };
    await expect(
      provider.generateJson({ system: "S", user: "U", schema: StrictSampleSchema }),
    ).rejects.toThrow(SyntaxError);

    // HTTP status error mapping without exposing body.
    nextResponse = { status: 401, body: { error: { message: `bad ${key}` } } };
    await expect(
      provider.generateJson({ system: "S", user: "U", schema: StrictSampleSchema }),
    ).rejects.toThrow(LlmAuthError);

    nextResponse = { status: 429, body: { error: "slow down" } };
    await expect(
      provider.generateJson({ system: "S", user: "U", schema: StrictSampleSchema }),
    ).rejects.toThrow(LlmTransientError);

    nextResponse = { status: 503, body: { error: "unavailable" } };
    await expect(
      provider.generateJson({ system: "S", user: "U", schema: StrictSampleSchema }),
    ).rejects.toThrow(LlmTransientError);
  });

  it("handles Gemini thought parts, MAX_TOKENS truncation, empty text, SAFETY/prompt blocks, and HTTP 400 fallback", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    let handler: (attempt: number) => { status: number; body: unknown } = () => ({
      status: 200,
      body: {},
    });
    let callCount = 0;

    const provider = new GeminiLlmProvider({
      apiKey: "gem-test-key",
      model: "gemini-test-model",
      fetchFn: async (_input, init) => {
        callCount += 1;
        sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        const res = handler(callCount);
        return new Response(JSON.stringify(res.body), {
          status: res.status,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    // 1. Response containing a thought part plus a valid text part skips the thought part.
    handler = () => ({
      status: 200,
      body: {
        candidates: [
          {
            finishReason: "STOP",
            content: {
              parts: [
                { thought: true, text: "{invalid thought json that must be ignored" },
                {
                  text: JSON.stringify({
                    title: "Thought Skipped",
                    code: "OK",
                    tags: ["clean"],
                  }),
                },
              ],
            },
          },
        ],
      },
    });
    expect(
      await provider.generateJson({ system: "S", user: "U", schema: StrictSampleSchema }),
    ).toEqual({ title: "Thought Skipped", code: "OK", tags: ["clean"] });

    // 2. MAX_TOKENS truncated response throws distinct LlmMaxTokensError without leaking text.
    handler = () => ({
      status: 200,
      body: {
        candidates: [
          {
            finishReason: "MAX_TOKENS",
            content: { parts: [{ text: '{"title":"Truncated' }] },
          },
        ],
      },
    });
    await expect(
      provider.generateJson({ system: "S", user: "U", schema: StrictSampleSchema }),
    ).rejects.toThrow(LlmMaxTokensError);

    // 3. Empty-text response throws LlmResponseError cleanly.
    handler = () => ({
      status: 200,
      body: {
        candidates: [
          {
            finishReason: "STOP",
            content: { parts: [{ thought: true, text: "thinking only" }, { text: "   " }] },
          },
        ],
      },
    });
    await expect(
      provider.generateJson({ system: "S", user: "U", schema: StrictSampleSchema }),
    ).rejects.toThrow(LlmResponseError);

    // 4. SAFETY candidate finishReason or promptFeedback block throws distinct LlmBlockedError.
    handler = () => ({
      status: 200,
      body: {
        candidates: [{ finishReason: "SAFETY" }],
      },
    });
    await expect(
      provider.generateJson({ system: "S", user: "U", schema: StrictSampleSchema }),
    ).rejects.toThrow(LlmBlockedError);

    handler = () => ({
      status: 200,
      body: {
        promptFeedback: { blockReason: "PROHIBITED_CONTENT" },
        candidates: [],
      },
    });
    await expect(
      provider.generateJson({ system: "S", user: "U", schema: StrictSampleSchema }),
    ).rejects.toThrow(LlmBlockedError);

    // 5. HTTP 400 fallback retries once with plain responseMimeType: "application/json" (no schema/thinkingConfig).
    const beforeFallbackCount = sentBodies.length;
    let firstAttempt = true;
    handler = () => {
      if (firstAttempt) {
        firstAttempt = false;
        return { status: 400, body: { error: "schema rejected" } };
      }
      return {
        status: 200,
        body: {
          candidates: [
            {
              finishReason: "STOP",
              content: {
                parts: [{ text: JSON.stringify({ title: "Recovered", code: "FB", tags: ["ok"] }) }],
              },
            },
          ],
        },
      };
    };
    expect(
      await provider.generateJson({ system: "S", user: "U", schema: StrictSampleSchema }),
    ).toEqual({ title: "Recovered", code: "FB", tags: ["ok"] });

    const fallbackGenConfig = sentBodies[beforeFallbackCount + 1]?.generationConfig as Record<
      string,
      unknown
    >;
    expect(fallbackGenConfig.responseMimeType).toBe("application/json");
    expect(fallbackGenConfig.responseJsonSchema).toBeUndefined();
    expect(fallbackGenConfig.thinkingConfig).toBeUndefined();
  });

  it("maps HTTP 404 across Gemini, OpenAI, and Anthropic to LlmModelNotFoundError without leaking keys, request body, or response body", async () => {
    const secretKey = "secret-404-key-xyz";
    const secretPrompt = "SENSITIVE_PROMPT_SHOULD_NOT_LEAK";
    const secretVendorBody = "VENDOR_404_BODY_SECRET";

    const make404Fetch = () => async () =>
      new Response(JSON.stringify({ error: { message: secretVendorBody } }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });

    const providers = [
      new GeminiLlmProvider({
        apiKey: secretKey,
        model: "missing-gemini-model",
        fetchFn: make404Fetch(),
      }),
      new OpenAiLlmProvider({
        apiKey: secretKey,
        model: "missing-openai-model",
        fetchFn: make404Fetch(),
      }),
      new AnthropicLlmProvider({
        apiKey: secretKey,
        model: "missing-anthropic-model",
        fetchFn: make404Fetch(),
      }),
    ];

    for (const provider of providers) {
      let caught: unknown;
      try {
        await provider.generateJson({
          system: secretPrompt,
          user: secretPrompt,
          schema: StrictSampleSchema,
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(LlmModelNotFoundError);
      expect((caught as Error).name).toBe("LlmModelNotFoundError");
      expect((caught as Error).message).toBe(LLM_NOT_FOUND_MESSAGE);
      expect((caught as Error).message).not.toContain(secretKey);
      expect((caught as Error).message).not.toContain(secretPrompt);
      expect((caught as Error).message).not.toContain(secretVendorBody);
    }
  });

  it("builds OpenAI strict json_schema request, omits null optional fields, enforces Zod limits, and supports abort/timeout", async () => {
    const calls: Array<{
      url: string;
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }> = [];
    const key = "oa-secret-test-key";
    let mode: "ok" | "invalid_limits" | "hang" = "ok";

    const provider = new OpenAiLlmProvider({
      apiKey: key,
      model: "custom-openai-model",
      endpoint: "https://proxy.example.test/",
      requestTimeoutMs: 40,
      fetchFn: async (input, init) => {
        if (mode === "hang") {
          return new Promise<Response>((_res, rej) => {
            init?.signal?.addEventListener("abort", () => {
              const e = new Error("Aborted");
              e.name = "AbortError";
              rej(e);
            });
          });
        }
        calls.push({
          url: String(input),
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        const content =
          mode === "invalid_limits"
            ? JSON.stringify({
                title: "Too long title over twenty chars",
                code: "123",
                tags: [],
                owner: null,
              })
            : JSON.stringify({ title: "Ok Title", code: "BETA", tags: ["t1"], owner: null });
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    const out = await provider.generateJson({
      system: "Sys",
      user: "Usr",
      schema: StrictSampleSchema,
    });
    expect(out).toEqual({ title: "Ok Title", code: "BETA", tags: ["t1"] });
    expect(calls[0]?.url).toBe("https://proxy.example.test/v1/chat/completions");
    expect(calls[0]?.headers.Authorization).toBe(`Bearer ${key}`);

    const rf = calls[0]?.body.response_format as {
      type: string;
      json_schema: { strict: boolean; schema: Record<string, unknown> };
    };
    expect(rf.type).toBe("json_schema");
    expect(rf.json_schema.strict).toBe(true);
    expect(rf.json_schema.schema.additionalProperties).toBe(false);
    expect(rf.json_schema.schema.required).toEqual(["title", "code", "tags", "owner"]);
    const ownerProp = (rf.json_schema.schema.properties as Record<string, { type: unknown }>).owner;
    expect(ownerProp?.type).toEqual(["string", "null"]);
    const serialized = JSON.stringify(rf.json_schema.schema);
    for (const kw of ["minLength", "maxLength", "minItems", "maxItems", "pattern", "format"]) {
      expect(serialized).not.toContain(`"${kw}"`);
    }

    mode = "invalid_limits";
    await expect(
      provider.generateJson({ system: "S", user: "U", schema: StrictSampleSchema }),
    ).rejects.toThrow();

    mode = "hang";
    await expect(
      provider.generateJson({ system: "S", user: "U", schema: StrictSampleSchema }),
    ).rejects.toThrow(/Aborted/);
  });

  it("builds Anthropic forced tool_choice without thinking, strips unsupported keywords, and falls back to text JSON block", async () => {
    const calls: Array<{
      url: string;
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }> = [];
    const key = "ant-secret-test-key";
    let mode: "tool" | "text_fallback" | "bad_limits" | "403" = "tool";

    const provider = new AnthropicLlmProvider({
      apiKey: key,
      model: "custom-claude-model",
      fetchFn: async (input, init) => {
        calls.push({
          url: String(input),
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        if (mode === "403") {
          return new Response(JSON.stringify({ error: { message: `denied ${key}` } }), {
            status: 403,
          });
        }
        if (mode === "text_fallback") {
          return new Response(
            JSON.stringify({
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ title: "Fallback", code: "OK", tags: ["x"] }),
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (mode === "bad_limits") {
          return new Response(
            JSON.stringify({
              content: [
                {
                  type: "tool_use",
                  name: "emit_json",
                  input: { title: "Valid", code: "123_BAD", tags: ["x"] },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            content: [
              {
                type: "tool_use",
                name: "emit_json",
                input: { title: "Notes Title", code: "GAMMA", tags: ["a", "b"] },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const out = await provider.generateJson({
      system: "Sys",
      user: "Usr",
      schema: StrictSampleSchema,
    });
    expect(out).toEqual({ title: "Notes Title", code: "GAMMA", tags: ["a", "b"] });

    expect(calls[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[0]?.headers["x-api-key"]).toBe(key);
    expect(calls[0]?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(Object.hasOwn(calls[0]?.body ?? {}, "thinking")).toBe(false);
    expect(calls[0]?.body.tool_choice).toEqual({ type: "tool", name: "emit_json" });

    const tools = calls[0]?.body.tools as Array<{ input_schema: Record<string, unknown> }>;
    const serialized = JSON.stringify(tools[0]?.input_schema);
    for (const kw of ["minLength", "maxLength", "minItems", "maxItems", "pattern", "format"]) {
      expect(serialized).not.toContain(`"${kw}"`);
    }

    mode = "text_fallback";
    expect(
      await provider.generateJson({ system: "S", user: "U", schema: StrictSampleSchema }),
    ).toEqual({ title: "Fallback", code: "OK", tags: ["x"] });

    mode = "bad_limits";
    await expect(
      provider.generateJson({ system: "S", user: "U", schema: StrictSampleSchema }),
    ).rejects.toThrow();

    mode = "403";
    await expect(
      provider.generateJson({ system: "S", user: "U", schema: StrictSampleSchema }),
    ).rejects.toThrow("LLM key rejected");
  });

  it("never exposes a fake LLM API key in Fastify logs or failure state when underlying fetch throws with the key", async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinxa-llm-leak-"));
    tempDirs.push(rootDir);
    const dbPath = path.join(rootDir, "data", "vinxa.db");
    const audioDir = path.join(rootDir, "audio");
    fs.mkdirSync(audioDir, { recursive: true });

    const fakeKey = "sk-super-secret-llm-key-000111";
    const env = parseEnv({
      DATABASE_PATH: dbPath,
      AUDIO_DIR: audioDir,
      WEB_ORIGIN: "http://localhost:3000",
      PUBLIC_BASE_URL: "http://localhost:3000",
      LLM_PROVIDER: "openai",
      LLM_API_KEY: fakeKey,
      LLM_MODEL: "test-model",
    });

    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });
    const m = repo.createMeeting({ source: "mic", language: "en" });
    repo.insertSegment({
      meetingId: m.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 1200,
      text: "Check secret leak defense",
    });
    repo.setStatus(m.id, "notes_failed");
    db.close();

    const logs: string[] = [];
    const loggerStream = new Writable({
      write(chunk, _encoding, callback) {
        logs.push(chunk.toString("utf-8"));
        callback();
      },
    });

    const leakingProvider = new OpenAiLlmProvider({
      apiKey: fakeKey,
      model: "test-model",
      fetchFn: async () => {
        throw new Error(`Socket failed while sending Bearer ${fakeKey}`);
      },
    });

    await expect(
      leakingProvider.generateJson({ system: "S", user: "U", schema: NotesOutputSchema }),
    ).rejects.toSatisfy((err: Error) => !err.message.includes(fakeKey));

    const app = await buildApp(env, {
      loggerStream,
      createLlmProvider: () => leakingProvider,
    });

    try {
      const regenRes = await app.inject({
        method: "POST",
        url: `/api/meetings/${m.id}/regenerate`,
      });
      expect(regenRes.statusCode).toBe(202);

      let detail = (await app.inject({ method: "GET", url: `/api/meetings/${m.id}` })).json();
      for (let i = 0; i < 40 && detail.status === "finalizing"; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        detail = (await app.inject({ method: "GET", url: `/api/meetings/${m.id}` })).json();
      }

      expect(detail.status).toBe("notes_failed");
      expect(detail.lastNotesError).toBe("LlmTransientError");
      expect(detail.lastNotesError).not.toContain(fakeKey);
      const joinedLogs = logs.join("");
      expect(joinedLogs).not.toContain(fakeKey);
      expect(NotesOutputSchema).toBeDefined();
    } finally {
      await app.close();
    }
  });
});
