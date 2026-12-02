import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ServerWsMessage, ServerWsMessageSchema } from "@vinxa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { openDatabase } from "../db/connection.js";
import { createMeetingRepository } from "../db/repository.js";
import { parseEnv, type ServerEnv } from "../env.js";
import { ResilientSttSession } from "../providers/resilient-stt.js";
import type { SttProvider, SttResult, SttSession } from "../providers/stt.js";

const tempDirs: string[] = [];

function createTempHarness(): { dbPath: string; audioDir: string; env: ServerEnv } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinxa-reconnect-test-"));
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

/**
 * Test-only FlakyMockStt provider (never selectable via env) for testing reconnect & buffering.
 */
class FlakyMockSession extends EventEmitter implements SttSession {
  public readonly receivedChunks: Buffer[] = [];
  constructor(private readonly onAudioFn: (chunk: Buffer, session: FlakyMockSession) => void) {
    super();
  }
  sendAudio(chunk: Buffer): void {
    this.receivedChunks.push(chunk);
    this.onAudioFn(chunk, this);
  }
  async close(): Promise<void> {
    this.emit("close");
  }
}

describe("ResilientSttSession & WS reconnect", () => {
  it("drops mid-stream, buffers audio, flushes in order on recovery, and shifts timestamps by exact buffered offset", async () => {
    let sessionCount = 0;
    const sessions: FlakyMockSession[] = [];

    const flakyProvider: SttProvider = {
      name: "flaky-test",
      supportsDiarization: true,
      async createSession() {
        sessionCount += 1;
        const idx = sessionCount;
        const session = new FlakyMockSession((chunk, s) => {
          if (idx === 1 && s.receivedChunks.length === 1) {
            // Emit one committed final and an in-flight partial, then drop unexpectedly.
            s.emit("final", { text: "First turn", startMs: 0, endMs: 450, speaker: "Speaker 1" });
            s.emit("partial", {
              text: "In flight partial",
              startMs: 450,
              endMs: 490,
              speaker: "Speaker 1",
            });
            s.emit("error", new Error("Simulated network drop"));
          } else if (idx === 2 && chunk[0] === 3) {
            // When the 3rd flushed chunk reaches session 2, emit a final with local timestamps [50, 280].
            s.emit("final", {
              text: "Buffered turn",
              startMs: 50,
              endMs: 280,
              speaker: "Speaker 2",
            });
          }
        });
        sessions.push(session);
        return session;
      },
    };

    const resilient = new ResilientSttSession(flakyProvider, {
      language: "en",
      backoffMs: [10, 20, 40, 80, 160],
    });

    const finals: SttResult[] = [];
    const partials: SttResult[] = [];
    const events: string[] = [];

    resilient.on("partial", (r) => partials.push(r));
    resilient.on("final", (r) => finals.push(r));
    resilient.on("reconnecting", () => events.push("reconnecting"));

    const reconnectedPromise = new Promise<void>((resolve) => {
      resilient.on("reconnected", () => {
        events.push("reconnected");
        resolve();
      });
    });

    await resilient.start();

    // Send 500 ms (16,000 bytes) to session 1 -> triggers drop after 1st chunk.
    resilient.sendAudio(Buffer.alloc(16_000, 0));

    // While reconnecting, send 3 distinct 100 ms chunks (300 ms = 9,600 bytes total buffered).
    // Total audio received before session 2 starts = 800 ms; buffered = 300 ms -> offset = 500 ms.
    const c1 = Buffer.alloc(3200, 1);
    const c2 = Buffer.alloc(3200, 2);
    const c3 = Buffer.alloc(3200, 3);
    resilient.sendAudio(c1);
    resilient.sendAudio(c2);
    resilient.sendAudio(c3);

    await reconnectedPromise;

    expect(events).toEqual(["reconnecting", "reconnected"]);
    expect(partials).toHaveLength(1);
    expect(sessions[1]?.receivedChunks.map((b) => b[0])).toEqual([1, 2, 3]);
    expect(finals).toHaveLength(2);
    expect(finals[0]).toMatchObject({ text: "First turn", startMs: 0, endMs: 450 });
    // Session 2 emitted [50, 280] shifted by exact first-flushed-byte offset 500 ms -> [550, 780].
    expect(finals[1]).toMatchObject({ text: "Buffered turn", startMs: 550, endMs: 780 });

    await resilient.close();
  });

  it("clamps reconnect timestamp offset against lastEmittedEndMs so timestamps never go backwards", async () => {
    let sessionCount = 0;

    const flakyProvider: SttProvider = {
      name: "flaky-clamp",
      supportsDiarization: false,
      async createSession() {
        sessionCount += 1;
        const idx = sessionCount;
        return new FlakyMockSession((_chunk, s) => {
          if (idx === 1) {
            // Only 200 ms of audio sent, yet session emits endMs=1200 (like fixture replay).
            s.emit("final", { text: "Fast fixture", startMs: 0, endMs: 1200 });
            s.emit("error", new Error("Drop"));
          } else if (idx === 2) {
            s.emit("final", { text: "After reconnect", startMs: 0, endMs: 400 });
          }
        });
      },
    };

    const resilient = new ResilientSttSession(flakyProvider, {
      language: "en",
      backoffMs: [10, 20, 40, 80, 160],
    });

    const finals: SttResult[] = [];
    resilient.on("final", (r) => finals.push(r));
    const reconnected = new Promise<void>((resolve) =>
      resilient.on("reconnected", () => resolve()),
    );

    await resilient.start();
    resilient.sendAudio(Buffer.alloc(6400, 1)); // 200 ms
    resilient.sendAudio(Buffer.alloc(3200, 2)); // 100 ms buffered -> firstByteMs=200 < lastEmittedEndMs=1200
    await reconnected;

    expect(finals).toHaveLength(2);
    expect(finals[1]?.startMs).toBe(1200);
    expect(finals[1]?.endMs).toBe(1600);
    await resilient.close();
  });

  it("caps buffered audio at 30 seconds (960,000 bytes) and drops oldest chunks beyond the cap", async () => {
    let sessionCount = 0;
    const sessions: FlakyMockSession[] = [];

    const flakyProvider: SttProvider = {
      name: "flaky-cap",
      supportsDiarization: false,
      async createSession() {
        sessionCount += 1;
        const idx = sessionCount;
        const session = new FlakyMockSession((_chunk, s) => {
          if (idx === 1) {
            s.emit("error", new Error("Drop"));
          } else if (idx === 2 && s.receivedChunks.length === 30) {
            s.emit("final", { text: "Post-overflow", startMs: 0, endMs: 100 });
          }
        });
        sessions.push(session);
        return session;
      },
    };

    // Uses default 30-second (960,000-byte) cap.
    const resilient = new ResilientSttSession(flakyProvider, {
      language: "en",
      backoffMs: [25, 25, 25, 25, 25],
    });

    const finals: SttResult[] = [];
    resilient.on("final", (r) => finals.push(r));
    const reconnected = new Promise<void>((resolve) =>
      resilient.on("reconnected", () => resolve()),
    );

    await resilient.start();
    // Trigger drop on session 1 with 1 chunk (1 second = 32,000 bytes).
    resilient.sendAudio(Buffer.alloc(32_000, 0));

    // Send 35 tagged 1-second chunks (35 * 32,000 = 1,120,000 bytes > 960,000-byte cap).
    for (let sec = 1; sec <= 35; sec += 1) {
      resilient.sendAudio(Buffer.alloc(32_000, sec));
    }

    await reconnected;

    const flushedTags = sessions[1]?.receivedChunks.map((c) => c[0]) ?? [];
    expect(flushedTags).toHaveLength(30);
    // Oldest 5 seconds (1..5) dropped; newest 30 seconds (6..35) flushed in order.
    expect(flushedTags[0]).toBe(6);
    expect(flushedTags[29]).toBe(35);
    // Total audio received = 36,000 ms, buffered kept = 30,000 ms -> offset = 6,000 ms.
    expect(finals[0]?.startMs).toBe(6000);
    expect(finals[0]?.endMs).toBe(6100);

    await resilient.close();
  });

  it("gives up after 5 failed reconnect attempts, finalizes meeting once, preserves saved segments, and releases stream lock", async () => {
    const { dbPath, audioDir, env } = createTempHarness();
    const db = openDatabase(dbPath);
    let createCalls = 0;

    const flakyFailProvider: SttProvider = {
      name: "flaky-giveup",
      supportsDiarization: true,
      async createSession() {
        createCalls += 1;
        if (createCalls === 1) {
          return new FlakyMockSession((_chunk, s) => {
            s.emit("final", {
              text: "Saved before total outage",
              startMs: 0,
              endMs: 800,
              speaker: "Speaker 1",
            });
            s.emit("partial", {
              text: "Discarded partial",
              startMs: 800,
              endMs: 950,
              speaker: "Speaker 1",
            });
            s.emit("error", new Error("Outage"));
          });
        }
        throw new Error(`Connect attempt ${createCalls - 1} failed`);
      },
    };

    const app = await buildApp(env, {
      db,
      createSttProvider: () => flakyFailProvider,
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

      const messages: ServerWsMessage[] = [];
      const ws = new WebSocket(`${wsBase}/ws/meetings/${id}/stream`);
      ws.addEventListener("message", (event) => {
        if (typeof event.data === "string") {
          messages.push(ServerWsMessageSchema.parse(JSON.parse(event.data)));
        }
      });

      await new Promise<void>((resolve) =>
        ws.addEventListener("open", () => resolve(), { once: true }),
      );
      ws.send(JSON.stringify({ type: "start", language: "en" }));

      await new Promise<void>((resolve) => {
        const check = () => {
          if (messages.some((m) => m.type === "status" && m.state === "live")) {
            resolve();
          }
        };
        ws.addEventListener("message", check);
        check();
      });

      ws.send(new Uint8Array(3200));

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for close")), 5000);
        ws.addEventListener(
          "close",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });

      // 1 initial createSession + 5 failed retry attempts = 6 total calls.
      expect(createCalls).toBe(6);

      const reconnectingStatuses = messages.filter(
        (m) => m.type === "status" && m.state === "reconnecting",
      );
      expect(reconnectingStatuses).toHaveLength(5);

      const errorStatuses = messages.filter((m) => m.type === "status" && m.state === "error");
      expect(errorStatuses).toHaveLength(1);

      const repo = createMeetingRepository(db, { audioDir });
      const detail = repo.getMeeting(id);
      expect(detail?.status).toBe("done");
      expect(detail?.endedAt).toBeTruthy();
      expect(detail?.segments).toHaveLength(1);
      expect(detail?.segments[0]?.text).toBe("Saved before total outage");

      // Stream lock must be released and finalized meeting rejects any new stream with 409 (not stuck active).
      await expect(app.injectWS(`/ws/meetings/${id}/stream`)).rejects.toThrow(
        "Unexpected server response: 409",
      );
    } finally {
      await app.close();
      db.close();
    }
  });
});
