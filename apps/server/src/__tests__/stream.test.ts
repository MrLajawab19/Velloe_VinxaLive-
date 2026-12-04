import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { type ServerWsMessage, ServerWsMessageSchema, type SttResult } from "@vinxa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { openDatabase } from "../db/connection.js";
import { createMeetingRepository } from "../db/repository.js";
import { parseEnv, type ServerEnv } from "../env.js";
import { SttAuthError } from "../providers/deepgram-stt.js";
import { MockLlmProvider } from "../providers/mock-llm.js";
import { MockSttProvider } from "../providers/mock-stt.js";
import type { SttProvider, SttSession } from "../providers/stt.js";
import { SpeakerNormalizer } from "../ws/stream.js";

const tempDirs: string[] = [];

function createTempHarness(): { dbPath: string; audioDir: string; env: ServerEnv } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinxa-ws-test-"));
  tempDirs.push(rootDir);
  const dbPath = path.join(rootDir, "data", "vinxa.db");
  const audioDir = path.join(rootDir, "audio");
  fs.mkdirSync(audioDir, { recursive: true });
  const env = parseEnv({
    DATABASE_PATH: dbPath,
    AUDIO_DIR: audioDir,
    WEB_ORIGIN: "http://localhost:3000",
    PUBLIC_BASE_URL: "http://localhost:3000",
    STT_PROVIDER: "mock",
    LLM_PROVIDER: "mock",
  });
  return { dbPath, audioDir, env };
}

async function openWsClient(url: string): Promise<{
  ws: WebSocket;
  messages: ServerWsMessage[];
  waitForMessage: (
    predicate: (m: ServerWsMessage) => boolean,
    timeoutMs?: number,
  ) => Promise<ServerWsMessage>;
  waitForClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
}> {
  const messages: ServerWsMessage[] = [];
  const waiters: Array<(m: ServerWsMessage) => void> = [];

  const ws = new WebSocket(url);

  ws.addEventListener("message", (event) => {
    if (typeof event.data !== "string") {
      return;
    }
    const parsed = ServerWsMessageSchema.parse(JSON.parse(event.data));
    messages.push(parsed);
    for (const waiter of waiters) {
      waiter(parsed);
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket connection failed")), {
      once: true,
    });
  });

  const waitForMessage = (
    predicate: (m: ServerWsMessage) => boolean,
    timeoutMs = 5000,
  ): Promise<ServerWsMessage> => {
    const existing = messages.find(predicate);
    if (existing) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timed out waiting for WebSocket message"));
      }, timeoutMs);
      const handler = (m: ServerWsMessage) => {
        if (predicate(m)) {
          clearTimeout(timer);
          resolve(m);
        }
      };
      waiters.push(handler);
    });
  };

  const waitForClose = (timeoutMs = 5000): Promise<{ code: number; reason: string }> => {
    if (ws.readyState === WebSocket.CLOSED) {
      return Promise.resolve({ code: 1000, reason: "" });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for WS close")),
        timeoutMs,
      );
      ws.addEventListener(
        "close",
        (ev) => {
          clearTimeout(timer);
          resolve({ code: ev.code, reason: ev.reason });
        },
        { once: true },
      );
    });
  };

  return { ws, messages, waitForMessage, waitForClose };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("SpeakerNormalizer", () => {
  it("normalizes provider speaker IDs in order of first appearance and defaults missing to Speaker 1", () => {
    const normalizer = new SpeakerNormalizer();
    expect(normalizer.normalize(undefined)).toBe("Speaker 1");
    expect(normalizer.normalize("")).toBe("Speaker 1");
    expect(normalizer.normalize("spk_b")).toBe("Speaker 1");
    expect(normalizer.normalize("spk_a")).toBe("Speaker 2");
    expect(normalizer.normalize("spk_b")).toBe("Speaker 1");
    expect(normalizer.normalize("spk_c")).toBe("Speaker 3");
  });
});

describe("WebSocket /ws/meetings/:id/stream", () => {
  it("recovers stale recording and finalizing meetings on server startup", async () => {
    const { dbPath, audioDir, env } = createTempHarness();
    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });

    const withSegments = repo.createMeeting({ source: "mic", language: "en" });
    repo.insertSegment({
      meetingId: withSegments.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 4200,
      text: "Saved before crash",
    });

    const staleFinalizingWithSegments = repo.createMeeting({ source: "mic", language: "en" });
    repo.insertSegment({
      meetingId: staleFinalizingWithSegments.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 2500,
      text: "Interrupted mid-notes generation",
    });
    repo.setStatus(staleFinalizingWithSegments.id, "finalizing");

    const finalizingEmpty = repo.createMeeting({ source: "tab", language: "en" });
    repo.setStatus(finalizingEmpty.id, "finalizing");
    db.close();

    const mockLlm = new MockLlmProvider();
    let llmJsonCalls = 0;
    const app = await buildApp(env, {
      createLlmProvider: () => ({
        name: "mock-spy",
        async generateJson(params) {
          llmJsonCalls += 1;
          return mockLlm.generateJson(params);
        },
        generateText(params) {
          return mockLlm.generateText(params);
        },
      }),
    });
    try {
      // Stale "recording" with segments is finalized and queued for startup notes generation -> "done".
      let detailA = (
        await app.inject({ method: "GET", url: `/api/meetings/${withSegments.id}` })
      ).json();
      for (let i = 0; i < 40 && detailA.status === "finalizing"; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        detailA = (
          await app.inject({ method: "GET", url: `/api/meetings/${withSegments.id}` })
        ).json();
      }
      expect(detailA.status).toBe("done");
      expect(detailA.summary).toBeTruthy();
      expect(detailA.durationMs).toBe(4200);
      expect(detailA.endedAt).toBe(new Date(Date.parse(detailA.startedAt) + 4200).toISOString());

      // Stale "finalizing" with segments and no summary transitions to "notes_failed" without calling LLM.
      const detailStaleFinalizing = (
        await app.inject({ method: "GET", url: `/api/meetings/${staleFinalizingWithSegments.id}` })
      ).json();
      expect(detailStaleFinalizing.status).toBe("notes_failed");
      expect(detailStaleFinalizing.summary).toBeNull();

      // Stale "finalizing" with 0 segments transitions directly to "done".
      const resB = await app.inject({ method: "GET", url: `/api/meetings/${finalizingEmpty.id}` });
      const detailB = resB.json();
      expect(detailB.status).toBe("done");
      expect(detailB.endedAt).toBeTruthy();
      expect(detailB.durationMs).toBeGreaterThanOrEqual(0);

      expect(llmJsonCalls).toBe(1);
    } finally {
      await app.close();
    }
  });

  it("rejects unknown meeting, non-recording status, wrong Origin, and concurrent streams", async () => {
    const { env } = createTempHarness();
    const app = await buildApp(env, {
      createSttProvider: () => new MockSttProvider({ wordDelayMs: 5, utteranceGapMs: 10 }),
    });

    try {
      await app.ready();

      // Unknown meeting id -> 404
      await expect(app.injectWS("/ws/meetings/missing-id/stream")).rejects.toThrow(
        "Unexpected server response: 404",
      );

      // Create recording meeting
      const createRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic" },
      });
      const { id } = createRes.json() as { id: string };

      // Wrong Origin -> 403
      await expect(
        app.injectWS(`/ws/meetings/${id}/stream`, {
          headers: { origin: "http://evil.example.com" },
        }),
      ).rejects.toThrow("Unexpected server response: 403");

      // Valid Origin connects and holds single active stream lock
      const ws1 = await app.injectWS(`/ws/meetings/${id}/stream`, {
        headers: { origin: "http://localhost:3000" },
      });

      // Second concurrent stream rejected -> 409
      await expect(app.injectWS(`/ws/meetings/${id}/stream`)).rejects.toThrow(
        "Unexpected server response: 409",
      );

      ws1.send(JSON.stringify({ type: "start", language: "en" }));
      await new Promise<void>((resolve) => {
        ws1.on("message", (data) => {
          const parsed = ServerWsMessageSchema.parse(JSON.parse(data.toString("utf-8")));
          if (parsed.type === "status" && parsed.state === "live") {
            resolve();
          }
        });
      });

      ws1.send(JSON.stringify({ type: "stop" }));
      await new Promise<void>((resolve) => {
        ws1.once("close", () => resolve());
      });

      // Non-recording meeting ("done") -> 409
      await expect(app.injectWS(`/ws/meetings/${id}/stream`)).rejects.toThrow(
        "Unexpected server response: 409",
      );
    } finally {
      await app.close();
    }
  });

  it("handles invalid messages, ignores pre-start binaries, rejects oversized frames, and releases lock", async () => {
    const { env } = createTempHarness();
    const app = await buildApp(env, {
      createSttProvider: () => new MockSttProvider({ wordDelayMs: 2, utteranceGapMs: 5 }),
    });

    try {
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      const wsBase = address.replace("http://", "ws://");

      const createRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic" },
      });
      const { id } = createRes.json() as { id: string };

      const client = await openWsClient(`${wsBase}/ws/meetings/${id}/stream`);

      // Binary frame before "start" is ignored cleanly.
      client.ws.send(new Uint8Array(3200));

      // Invalid JSON produces error status without crashing.
      client.ws.send("{not valid json");
      const jsonErr = await client.waitForMessage(
        (m) => m.type === "status" && m.state === "error" && m.message === "Invalid JSON message",
      );
      expect(jsonErr.type).toBe("status");

      // Invalid schema shape produces error status without crashing.
      client.ws.send(JSON.stringify({ type: "bogus" }));
      const shapeErr = await client.waitForMessage(
        (m) =>
          m.type === "status" &&
          m.state === "error" &&
          m.message === "Invalid WebSocket message format",
      );
      expect(shapeErr.type).toBe("status");

      // Oversized binary frame (> 64 KB) produces error status, closes, and finalizes/releases lock.
      client.ws.send(new Uint8Array(64 * 1024 + 1));
      const sizeErr = await client.waitForMessage(
        (m) =>
          m.type === "status" &&
          m.state === "error" &&
          m.message === "Audio frame exceeds 64 KB limit",
      );
      expect(sizeErr.type).toBe("status");
      const closed = await client.waitForClose();
      expect(closed.code).toBe(1009);
    } finally {
      await app.close();
    }
  });

  it("streams partials before finals, persists only finals with Speaker N & idx, and finalizes idempotently on stop", async () => {
    const { dbPath, audioDir, env } = createTempHarness();
    const db = openDatabase(dbPath);
    const app = await buildApp(env, {
      db,
      createSttProvider: () => new MockSttProvider({ wordDelayMs: 2, utteranceGapMs: 5 }),
    });

    try {
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      const wsBase = address.replace("http://", "ws://");

      const createRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic", language: "en" },
      });
      const { id } = createRes.json() as { id: string };

      const client = await openWsClient(`${wsBase}/ws/meetings/${id}/stream`);
      client.ws.send(JSON.stringify({ type: "start", language: "en" }));

      await client.waitForMessage((m) => m.type === "ready");
      await client.waitForMessage((m) => m.type === "status" && m.state === "live");

      // Wait until the 5 fixture finals arrive.
      await client.waitForMessage(
        () => client.messages.filter((m) => m.type === "final").length >= 5,
        5000,
      );

      client.ws.send(JSON.stringify({ type: "stop" }));
      await client.waitForMessage((m) => m.type === "status" && m.state === "done");
      await client.waitForClose();

      const partials = client.messages.filter((m) => m.type === "partial");
      const finals = client.messages.filter((m) => m.type === "final");
      expect(partials.length).toBeGreaterThan(finals.length);
      expect(finals).toHaveLength(5);

      const firstFinalIdx = client.messages.findIndex((m) => m.type === "final");
      const firstPartialIdx = client.messages.findIndex((m) => m.type === "partial");
      expect(firstPartialIdx).toBeGreaterThan(-1);
      expect(firstPartialIdx).toBeLessThan(firstFinalIdx);

      const repo = createMeetingRepository(db, { audioDir });
      let detail = repo.getMeeting(id);
      for (let i = 0; i < 40 && detail?.status !== "done"; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        detail = repo.getMeeting(id);
      }
      expect(detail).not.toBeNull();
      expect(detail?.status).toBe("done");
      expect(detail?.summary).toBeTruthy();
      expect(detail?.endedAt).toBeTruthy();
      expect(detail?.durationMs).toBeGreaterThanOrEqual(0);
      expect(detail?.segments).toHaveLength(5);
      expect(detail?.segments.map((s) => s.idx)).toEqual([0, 1, 2, 3, 4]);
      expect(detail?.segments.map((s) => s.speaker)).toEqual([
        "Speaker 1",
        "Speaker 2",
        "Speaker 3",
        "Speaker 1",
        "Speaker 2",
      ]);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("finalizes and preserves saved segments on abrupt socket close without stop", async () => {
    const { dbPath, audioDir, env } = createTempHarness();
    const db = openDatabase(dbPath);
    const app = await buildApp(env, {
      db,
      createSttProvider: () => new MockSttProvider({ wordDelayMs: 2, utteranceGapMs: 5 }),
    });

    try {
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      const wsBase = address.replace("http://", "ws://");

      const createRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic" },
      });
      const { id } = createRes.json() as { id: string };

      const client = await openWsClient(`${wsBase}/ws/meetings/${id}/stream`);
      client.ws.send(JSON.stringify({ type: "start", language: "en" }));

      await client.waitForMessage((m) => m.type === "final", 5000);
      // Close socket without sending {type:"stop"}.
      client.ws.close(1000, "Client dropped");
      await client.waitForClose();

      const repo = createMeetingRepository(db, { audioDir });
      let detail = repo.getMeeting(id);
      for (let i = 0; i < 30 && detail?.status !== "done"; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        detail = repo.getMeeting(id);
      }

      expect(detail?.status).toBe("done");
      expect(detail?.endedAt).toBeTruthy();
      expect(detail?.segments.length).toBeGreaterThanOrEqual(1);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("relays STT session errors and releases the active stream lock on failure", async () => {
    const { env } = createTempHarness();

    class FailingSession extends EventEmitter implements SttSession {
      sendAudio(_chunk: Buffer): void {
        this.emit("error", new Error("Simulated STT failure"));
      }
      async close(): Promise<void> {
        this.emit("close");
      }
    }

    let attempts = 0;
    const failingProvider: SttProvider = {
      name: "failing-test",
      supportsDiarization: false,
      async createSession(): Promise<SttSession> {
        attempts += 1;
        if (attempts === 1) {
          return new FailingSession() as unknown as SttSession;
        }
        throw new Error("Upstream STT unreachable");
      },
    };

    const app = await buildApp(env, {
      createSttProvider: () => failingProvider,
      sttBackoffMs: [5, 5, 5, 5, 5],
    });

    try {
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      const wsBase = address.replace("http://", "ws://");

      const createRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic" },
      });
      const { id } = createRes.json() as { id: string };

      const client = await openWsClient(`${wsBase}/ws/meetings/${id}/stream`);
      client.ws.send(JSON.stringify({ type: "start", language: "en" }));
      await client.waitForMessage((m) => m.type === "ready" && m.provider === "failing-test");
      await client.waitForMessage((m) => m.type === "status" && m.state === "live");

      client.ws.send(new Uint8Array(3200));
      await client.waitForMessage((m) => m.type === "status" && m.state === "reconnecting");
      const errMsg = await client.waitForMessage((m) => m.type === "status" && m.state === "error");
      expect(errMsg.type).toBe("status");
      await client.waitForClose();

      const detailRes = await app.inject({ method: "GET", url: `/api/meetings/${id}` });
      expect(detailRes.json().status).toBe("done");
    } finally {
      await app.close();
    }
  });

  it("normalizes missing STT speaker to Speaker 1 without random alternation", async () => {
    const { dbPath, audioDir, env } = createTempHarness();
    const db = openDatabase(dbPath);

    class NoSpeakerSession extends EventEmitter implements SttSession {
      sendAudio(_chunk: Buffer): void {
        const result: SttResult = {
          text: "No speaker field emitted",
          startMs: 100,
          endMs: 900,
        };
        this.emit("partial", result);
        this.emit("final", result);
      }
      async close(): Promise<void> {
        this.emit("close");
      }
    }

    const app = await buildApp(env, {
      db,
      createSttProvider: () => ({
        name: "no-speaker",
        supportsDiarization: false,
        async createSession() {
          return new NoSpeakerSession() as unknown as SttSession;
        },
      }),
    });

    try {
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      const wsBase = address.replace("http://", "ws://");

      const createRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic" },
      });
      const { id } = createRes.json() as { id: string };

      const client = await openWsClient(`${wsBase}/ws/meetings/${id}/stream`);
      client.ws.send(JSON.stringify({ type: "start", language: "en" }));
      await client.waitForMessage((m) => m.type === "status" && m.state === "live");

      client.ws.send(new Uint8Array(3200));
      await client.waitForMessage((m) => m.type === "final");

      client.ws.send(JSON.stringify({ type: "stop" }));
      await client.waitForClose();

      const repo = createMeetingRepository(db, { audioDir });
      const detail = repo.getMeeting(id);
      expect(detail?.segments[0]?.speaker).toBe("Speaker 1");
    } finally {
      await app.close();
      db.close();
    }
  });

  it("skips LLM calls and finishes as done when a stream stops with zero segments", async () => {
    const { dbPath, audioDir, env } = createTempHarness();
    const db = openDatabase(dbPath);
    let llmCalls = 0;

    class SilentSession extends EventEmitter implements SttSession {
      sendAudio(_chunk: Buffer): void {
        // Deliberately emit no transcript segments.
      }
      async close(): Promise<void> {
        this.emit("close");
      }
    }

    const app = await buildApp(env, {
      db,
      createSttProvider: () => ({
        name: "silent-stt",
        supportsDiarization: false,
        async createSession() {
          return new SilentSession() as unknown as SttSession;
        },
      }),
      createLlmProvider: () => ({
        name: "spy-llm",
        async generateJson() {
          llmCalls += 1;
          throw new Error("Should not be called for zero-segment meetings");
        },
        async generateText() {
          llmCalls += 1;
          return "";
        },
      }),
    });

    try {
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      const wsBase = address.replace("http://", "ws://");

      const createRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic" },
      });
      const { id } = createRes.json() as { id: string };

      const client = await openWsClient(`${wsBase}/ws/meetings/${id}/stream`);
      client.ws.send(JSON.stringify({ type: "start", language: "en" }));
      await client.waitForMessage((m) => m.type === "status" && m.state === "live");

      client.ws.send(JSON.stringify({ type: "stop" }));
      await client.waitForMessage((m) => m.type === "status" && m.state === "done");
      await client.waitForClose();

      const repo = createMeetingRepository(db, { audioDir });
      const detail = repo.getMeeting(id);
      expect(detail?.status).toBe("done");
      expect(detail?.segments).toHaveLength(0);
      expect(llmCalls).toBe(0);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("rejects DELETE /api/meetings/:id with 409 while a live WebSocket stream is active and allows delete once stopped", async () => {
    const { env } = createTempHarness();
    const app = await buildApp(env, {
      createSttProvider: () => new MockSttProvider({ wordDelayMs: 5, utteranceGapMs: 10 }),
    });

    try {
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      const wsBase = address.replace("http://", "ws://");

      const createRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic" },
      });
      const { id } = createRes.json() as { id: string };

      const client = await openWsClient(`${wsBase}/ws/meetings/${id}/stream`);
      client.ws.send(JSON.stringify({ type: "start", language: "en" }));
      await client.waitForMessage((m) => m.type === "status" && m.state === "live");

      const blockedDelete = await app.inject({
        method: "DELETE",
        url: `/api/meetings/${id}`,
      });
      expect(blockedDelete.statusCode).toBe(409);
      expect(blockedDelete.json().error).toBe("active_stream");

      client.ws.send(JSON.stringify({ type: "stop" }));
      await client.waitForMessage((m) => m.type === "status" && m.state === "done");
      await client.waitForClose();

      const okDelete = await app.inject({
        method: "DELETE",
        url: `/api/meetings/${id}`,
      });
      expect(okDelete.statusCode).toBe(204);
    } finally {
      await app.close();
    }
  });

  it("stops recording cleanly at maxRecordingMs, sends friendly status, and closes STT session", async () => {
    const { dbPath, audioDir, env } = createTempHarness();
    const db = openDatabase(dbPath);
    let sessionClosed = false;

    class LongSession extends EventEmitter implements SttSession {
      sendAudio(): void {
        this.emit("final", {
          text: "Captured before credit-safety cap",
          startMs: 0,
          endMs: 900,
          speaker: "spk_0",
        });
      }
      async close(): Promise<void> {
        sessionClosed = true;
        this.emit("close");
      }
    }

    const app = await buildApp(env, {
      db,
      maxRecordingMs: 60,
      createSttProvider: () => ({
        name: "long-test",
        supportsDiarization: true,
        async createSession() {
          return new LongSession() as unknown as SttSession;
        },
      }),
    });

    try {
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      const wsBase = address.replace("http://", "ws://");

      const createRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic" },
      });
      const { id } = createRes.json() as { id: string };

      const client = await openWsClient(`${wsBase}/ws/meetings/${id}/stream`);
      client.ws.send(JSON.stringify({ type: "start", language: "en" }));
      await client.waitForMessage((m) => m.type === "status" && m.state === "live");

      client.ws.send(new Uint8Array(3200));
      await client.waitForMessage((m) => m.type === "final");

      const capStatus = await client.waitForMessage(
        (m) =>
          m.type === "status" &&
          m.state === "finalizing" &&
          m.message === "Maximum recording length reached",
        3000,
      );
      expect(capStatus.type).toBe("status");
      await client.waitForMessage((m) => m.type === "status" && m.state === "done");
      await client.waitForClose();
      expect(sessionClosed).toBe(true);

      const repo = createMeetingRepository(db, { audioDir });
      let detail = repo.getMeeting(id);
      for (let i = 0; i < 40 && detail?.status !== "done"; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        detail = repo.getMeeting(id);
      }
      expect(detail?.status).toBe("done");
      expect(detail?.segments).toHaveLength(1);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("sends terminal auth error without retrying and never logs fake STT_API_KEY", async () => {
    const { dbPath, audioDir } = createTempHarness();
    const fakeSttKey = "dg-secret-key-never-log-me";
    const env = parseEnv({
      DATABASE_PATH: dbPath,
      AUDIO_DIR: audioDir,
      WEB_ORIGIN: "http://localhost:3000",
      PUBLIC_BASE_URL: "http://localhost:3000",
      STT_PROVIDER: "deepgram",
      STT_API_KEY: fakeSttKey,
    });

    const logChunks: string[] = [];
    const loggerStream = new Writable({
      write(chunk, _encoding, callback) {
        logChunks.push(chunk.toString("utf-8"));
        callback();
      },
    });

    let attempts = 0;
    const app = await buildApp(env, {
      loggerStream,
      sttBackoffMs: [5, 5, 5, 5, 5],
      createSttProvider: () => ({
        name: "deepgram",
        supportsDiarization: true,
        async createSession() {
          attempts += 1;
          throw new SttAuthError(`Speech service rejected key ${fakeSttKey}`);
        },
      }),
    });

    try {
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      const wsBase = address.replace("http://", "ws://");

      const createRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic" },
      });
      const { id } = createRes.json() as { id: string };

      const client = await openWsClient(`${wsBase}/ws/meetings/${id}/stream`);
      client.ws.send(JSON.stringify({ type: "start", language: "en" }));

      const errMsg = await client.waitForMessage((m) => m.type === "status" && m.state === "error");
      expect(errMsg).toEqual({
        type: "status",
        state: "error",
        message: "Speech service rejected the API key",
      });
      await client.waitForClose();
      expect(attempts).toBe(1);

      const allLogs = logChunks.join("");
      expect(allLogs).not.toContain(fakeSttKey);
    } finally {
      await app.close();
    }
  });

  it("never touches injected real STT or real LLM for a demo=true WebSocket meeting, while real meetings do", async () => {
    const { dbPath, audioDir } = createTempHarness();
    const env = parseEnv({
      DATABASE_PATH: dbPath,
      AUDIO_DIR: audioDir,
      WEB_ORIGIN: "http://localhost:3000",
      PUBLIC_BASE_URL: "http://localhost:3000",
    });

    let realSttCalls = 0;
    let realLlmCalls = 0;

    const app = await buildApp(env, {
      sttBackoffMs: [5, 5],
      createSttProvider: () => ({
        name: "deepgram",
        supportsDiarization: true,
        async createSession() {
          realSttCalls += 1;
          throw new SttAuthError("Should never be called for demo");
        },
      }),
      createLlmProvider: () => ({
        name: "openai",
        async generateJson() {
          realLlmCalls += 1;
          throw new Error("Real LLM should not be called for demo");
        },
        async generateText() {
          realLlmCalls += 1;
          return "";
        },
      }),
    });

    try {
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      const wsBase = address.replace("http://", "ws://");

      // 1. Demo meeting succeeds end-to-end with zero calls to real providers
      const demoRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic", language: "en", demo: true },
      });
      expect(demoRes.statusCode).toBe(201);
      const { id: demoId } = demoRes.json() as { id: string };

      const demoWs = await openWsClient(`${wsBase}/ws/meetings/${demoId}/stream`);
      demoWs.ws.send(JSON.stringify({ type: "start", language: "en" }));
      const readyMsg = await demoWs.waitForMessage((m) => m.type === "ready");
      expect(readyMsg).toEqual({ type: "ready", provider: "mock" });
      await demoWs.waitForMessage((m) => m.type === "final");

      demoWs.ws.send(JSON.stringify({ type: "stop" }));
      await demoWs.waitForMessage((m) => m.type === "status" && m.state === "done");
      await demoWs.waitForClose();

      let detail = (await app.inject({ method: "GET", url: `/api/meetings/${demoId}` })).json();
      for (let i = 0; i < 40 && detail.status === "finalizing"; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        detail = (await app.inject({ method: "GET", url: `/api/meetings/${demoId}` })).json();
      }
      expect(detail.status).toBe("done");
      expect(detail.isDemo).toBe(true);
      expect(realSttCalls).toBe(0);
      expect(realLlmCalls).toBe(0);

      // 2. Normal non-demo meeting DOES call real STT
      const normalRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic", language: "en", demo: false },
      });
      const { id: normalId } = normalRes.json() as { id: string };
      const normalWs = await openWsClient(`${wsBase}/ws/meetings/${normalId}/stream`);
      normalWs.ws.send(JSON.stringify({ type: "start", language: "en" }));
      await normalWs.waitForMessage((m) => m.type === "status" && m.state === "error");
      await normalWs.waitForClose();
      expect(realSttCalls).toBe(1);
    } finally {
      await app.close();
    }
  });

  it("emits Speaker ? on unknown partials until a speaker is known, keeps last known speaker, and logs finalize counts without transcript text", async () => {
    const { dbPath, audioDir } = createTempHarness();
    const env = parseEnv({
      DATABASE_PATH: dbPath,
      AUDIO_DIR: audioDir,
      WEB_ORIGIN: "http://localhost:3000",
      PUBLIC_BASE_URL: "http://localhost:3000",
    });

    const loggedLines: string[] = [];
    const loggerStream = new Writable({
      write(chunk, _enc, cb) {
        loggedLines.push(chunk.toString("utf8"));
        cb();
      },
    });

    class ScriptedSpeakerSession extends EventEmitter implements SttSession {
      async sendAudio(): Promise<void> {}
      emitPartial(r: SttResult) {
        this.emit("partial", r);
      }
      emitFinal(r: SttResult) {
        this.emit("final", r);
      }
      async close(): Promise<void> {
        this.emit("close");
      }
    }

    let scripted!: ScriptedSpeakerSession;
    const app = await buildApp(env, {
      loggerStream,
      createSttProvider: () => ({
        name: "fake-deepgram",
        supportsDiarization: true,
        async createSession() {
          scripted = new ScriptedSpeakerSession();
          return scripted;
        },
      }),
    });

    try {
      const address = await app.listen({ port: 0, host: "127.0.0.1" });
      const wsBase = address.replace("http://", "ws://");

      const createRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic", language: "en" },
      });
      const { id: meetingId } = createRes.json() as { id: string };

      const client = await openWsClient(`${wsBase}/ws/meetings/${meetingId}/stream`);
      client.ws.send(JSON.stringify({ type: "start", language: "en" }));
      await client.waitForMessage((m) => m.type === "status" && m.state === "live");

      // 1. Unknown partial before any speaker is observed -> "Speaker ?"
      scripted.emitPartial({ text: "hello", startMs: 100, endMs: 300 });
      const firstPartial = await client.waitForMessage((m) => m.type === "partial");
      expect(firstPartial.speaker).toBe("Speaker ?");

      // 2. Final with provider speaker "2" normalizes to "Speaker 1"
      scripted.emitFinal({
        text: "SENSITIVE_SPOKEN_SECRET_ONE",
        startMs: 100,
        endMs: 900,
        speaker: "2",
      });
      const firstFinal = await client.waitForMessage((m) => m.type === "final");
      expect(firstFinal.speaker).toBe("Speaker 1");

      // 3. Subsequent partial without speaker preserves last known speaker ("Speaker 1")
      scripted.emitPartial({ text: "next...", startMs: 1000, endMs: 1200 });
      const secondPartial = await client.waitForMessage(
        (m) => m.type === "partial" && m.text === "next...",
      );
      expect(secondPartial.speaker).toBe("Speaker 1");

      // 4. Another final from provider speaker "0" normalizes to "Speaker 2"
      scripted.emitFinal({
        text: "SENSITIVE_SPOKEN_SECRET_TWO",
        startMs: 1300,
        endMs: 2000,
        speaker: "0",
      });
      const secondFinal = await client.waitForMessage(
        (m) => m.type === "final" && m.text === "SENSITIVE_SPOKEN_SECRET_TWO",
      );
      expect(secondFinal.speaker).toBe("Speaker 2");

      client.ws.send(JSON.stringify({ type: "stop" }));
      await client.waitForMessage((m) => m.type === "status" && m.state === "done");
      await client.waitForClose();

      const allLogs = loggedLines.join("\n");
      expect(allLogs).not.toContain("SENSITIVE_SPOKEN_SECRET_ONE");
      expect(allLogs).not.toContain("SENSITIVE_SPOKEN_SECRET_TWO");
      expect(allLogs).toContain('"distinctProviderSpeakerCount":2');
      expect(allLogs).toContain('"Speaker 1":1');
      expect(allLogs).toContain('"Speaker 2":1');
    } finally {
      await app.close();
    }
  });
});
