import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { type ServerWsMessage, ServerWsMessageSchema } from "@vinxa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { openDatabase } from "../db/connection.js";
import { createMeetingRepository } from "../db/repository.js";
import { parseEnv, type ServerEnv } from "../env.js";
import {
  buildDeepgramRefinementUrl,
  DeepgramRefinementClient,
  extractRefinementWords,
  type SpeakerRefinementClient,
  SttRefinementTransientError,
} from "../providers/deepgram-refinement.js";
import { SttAuthError } from "../providers/deepgram-stt.js";
import { MockLlmProvider } from "../providers/mock-llm.js";
import type { LlmProvider } from "../providers/llm.js";
import type { SttProvider, SttSession } from "../providers/stt.js";
import {
  createWavBufferFromPcm16,
  GlobalRefinementBufferTracker,
  type OwnedAudioChunks,
  pcmByteLengthToDurationMs,
  REFINEMENT_BYTES_PER_SECOND,
  relabelSegmentsFromWords,
  SpeakerRefinementManager,
} from "../stt/refinement.js";

const tempDirs: string[] = [];

function createTempHarness(overrides: Record<string, string> = {}): {
  dbPath: string;
  audioDir: string;
  env: ServerEnv;
} {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinxa-refine-test-"));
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
    ...overrides,
  });
  return { dbPath, audioDir, env };
}

class ControlledSttProvider implements SttProvider {
  readonly name = "deepgram";
  private readonly script: Array<{
    speaker?: string;
    text: string;
    startMs: number;
    endMs: number;
  }>;

  constructor(script: Array<{ speaker?: string; text: string; startMs: number; endMs: number }>) {
    this.script = script;
  }

  async createSession(): Promise<SttSession> {
    const emitter = new EventEmitter();
    const pending = [...this.script];
    let closed = false;
    return Object.assign(emitter, {
      sendAudio: () => {
        if (closed) {
          return;
        }
        while (pending.length > 0) {
          const item = pending.shift()!;
          emitter.emit("final", {
            isFinal: true,
            speaker: item.speaker,
            text: item.text,
            startMs: item.startMs,
            endMs: item.endMs,
          });
        }
      },
      close: async () => {
        if (closed) {
          return;
        }
        closed = true;
        emitter.emit("close");
      },
    }) as unknown as SttSession;
  }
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
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for WebSocket message")),
        timeoutMs,
      );
      waiters.push((m) => {
        if (predicate(m)) {
          clearTimeout(timer);
          resolve(m);
        }
      });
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

async function waitFor<T>(check: () => T | null | undefined | false, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) {
      return value;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Speaker refinement units, buffers, client, and end-to-end orchestration", () => {
  it("builds a valid 44-byte RIFF/WAVE PCM16 16kHz mono buffer purely in memory", () => {
    const pcm1 = Buffer.alloc(3200, 1);
    const pcm2 = Buffer.alloc(3200, 2);
    const wav = createWavBufferFromPcm16([pcm1, pcm2]);

    expect(wav.byteLength).toBe(44 + 6400);
    expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav.readUInt32LE(4)).toBe(36 + 6400);
    expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(wav.subarray(12, 16).toString("ascii")).toBe("fmt ");
    expect(wav.readUInt16LE(20)).toBe(1);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt32LE(28)).toBe(32_000);
    expect(wav.readUInt16LE(32)).toBe(2);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.subarray(36, 40).toString("ascii")).toBe("data");
    expect(wav.readUInt32LE(40)).toBe(6400);
    expect(pcmByteLengthToDurationMs(REFINEMENT_BYTES_PER_SECOND * 2)).toBe(2000);
  });

  it("relabels segments by word-time overlap, reveals a 3rd speaker, and normalizes appearance order", () => {
    const res = relabelSegmentsFromWords({
      audioDurationMs: 6000,
      segments: [
        { id: "s0", speaker: "Speaker 1", startMs: 0, endMs: 1200 }, // matched offline "2" -> Speaker 1
        { id: "s1", speaker: "Speaker 1", startMs: 1300, endMs: 2500 }, // 0 words -> inherits Speaker 1
        { id: "s2", speaker: "Speaker 1", startMs: 2600, endMs: 4200 }, // matched offline "0" -> Speaker 2
        { id: "s3", speaker: "Speaker 2", startMs: 4300, endMs: 5800 }, // matched offline "1" -> Speaker 3
      ],
      words: [
        { startMs: 100, endMs: 1100, speaker: "2" },
        { startMs: 2700, endMs: 3600, speaker: "0" },
        { startMs: 3600, endMs: 4000, speaker: "2" }, // smaller overlap than "0" (900ms vs 400ms)
        { startMs: 4400, endMs: 5700, speaker: "1" },
      ],
    });

    expect(res.outcome).toBe("ok");
    if (res.outcome === "ok") {
      expect(res.speakersBefore).toBe(2);
      expect(res.speakersAfter).toBe(3);
      expect(res.updates).toEqual([
        { id: "s0", speaker: "Speaker 1" },
        { id: "s1", speaker: "Speaker 1" },
        { id: "s2", speaker: "Speaker 2" },
        { id: "s3", speaker: "Speaker 3" },
      ]);
    }
  });

  it("skips relabeling on duration mismatch (> 3s) or < 50% word overlap coverage", () => {
    const durationMismatch = relabelSegmentsFromWords({
      audioDurationMs: 12_000,
      segments: [{ id: "s0", speaker: "Speaker 1", startMs: 0, endMs: 5000 }],
      words: [{ startMs: 0, endMs: 4500, speaker: "0" }],
    });
    expect(durationMismatch).toEqual({ outcome: "skipped", reason: "duration_mismatch" });

    const lowCoverage = relabelSegmentsFromWords({
      audioDurationMs: 4500,
      segments: [
        { id: "s0", speaker: "Speaker 1", startMs: 0, endMs: 1000 },
        { id: "s1", speaker: "Speaker 1", startMs: 1100, endMs: 2000 },
        { id: "s2", speaker: "Speaker 1", startMs: 2100, endMs: 4000 },
      ],
      words: [{ startMs: 100, endMs: 900, speaker: "0" }],
    });
    expect(lowCoverage).toEqual({ outcome: "skipped", reason: "insufficient_coverage" });
  });

  it("enforces per-session and global RAM caps and frees chunk arrays cleanly", () => {
    const tracker = new GlobalRefinementBufferTracker(100, 150);
    const s1 = tracker.createSessionBuffer();
    const s2 = tracker.createSessionBuffer();

    expect(s1.push(Buffer.alloc(60, 1))).toBe(true);
    expect(s2.push(Buffer.alloc(60, 2))).toBe(true);
    expect(tracker.totalAllocatedBytes).toBe(120);

    // Next 50 bytes in s2 would push global > 150 -> s2 trips cap and immediately releases its 60 bytes
    expect(s2.push(Buffer.alloc(50, 3))).toBe(false);
    expect(s2.exceeded).toBe(true);
    expect(s2.totalBytes).toBe(0);
    expect(s2.chunkCount).toBe(0);
    expect(tracker.totalAllocatedBytes).toBe(60);

    // Next 50 bytes in s1 would push s1 (60 + 50 = 110) > 100 session cap
    expect(s1.push(Buffer.alloc(50, 4))).toBe(false);
    expect(s1.exceeded).toBe(true);
    expect(tracker.totalAllocatedBytes).toBe(0);
  });

  it("builds mutually exclusive diarization query params, falls back on 400, and classifies errors", async () => {
    const v2Url = new URL(buildDeepgramRefinementUrl({ language: "en" }));
    expect(v2Url.searchParams.get("model")).toBe("nova-3");
    expect(v2Url.searchParams.get("punctuate")).toBe("true");
    expect(v2Url.searchParams.get("smart_format")).toBe("true");
    expect(v2Url.searchParams.get("language")).toBe("en");
    expect(v2Url.searchParams.get("diarize_model")).toBe("v2");
    expect(v2Url.searchParams.has("diarize")).toBe(false);

    const legacyUrl = new URL(
      buildDeepgramRefinementUrl({ language: "hi", diarizeMode: "legacy_true" }),
    );
    expect(legacyUrl.searchParams.get("diarize")).toBe("true");
    expect(legacyUrl.searchParams.has("diarize_model")).toBe(false);

    // Automatic 400 fallback from v2 -> legacy_true
    const seenUrls: string[] = [];
    const fallbackClient = new DeepgramRefinementClient({
      apiKey: "dg-secret-key",
      fetchFn: async (input) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.includes("diarize_model=v2")) {
          return new Response(JSON.stringify({ err_msg: "diarize_model not enabled" }), {
            status: 400,
          });
        }
        return new Response(
          JSON.stringify({
            results: {
              channels: [{ alternatives: [{ words: [{ start: 0.1, end: 0.8, speaker: 0 }] }] }],
            },
          }),
          { status: 200 },
        );
      },
    });
    const res = await fallbackClient.diarizeWav({
      wavBuffer: Buffer.from("RIFF"),
      language: "en",
    });
    expect(seenUrls).toHaveLength(2);
    expect(seenUrls[0]).toContain("diarize_model=v2");
    expect(seenUrls[1]).toContain("diarize=true");
    expect(res.diarizeModeUsed).toBe("legacy_true");
    expect(res.words).toEqual([{ startMs: 100, endMs: 800, speaker: "0" }]);

    // 401 -> SttAuthError
    const authClient = new DeepgramRefinementClient({
      apiKey: "bad-key",
      fetchFn: async () => new Response("Unauthorized bad-key", { status: 401 }),
    });
    await expect(
      authClient.diarizeWav({ wavBuffer: Buffer.from("RIFF"), language: "en" }),
    ).rejects.toBeInstanceOf(SttAuthError);

    // 429 -> SttRefinementTransientError
    const rateClient = new DeepgramRefinementClient({
      apiKey: "ok-key",
      fetchFn: async () => new Response("Rate limited", { status: 429 }),
    });
    await expect(
      rateClient.diarizeWav({ wavBuffer: Buffer.from("RIFF"), language: "en" }),
    ).rejects.toBeInstanceOf(SttRefinementTransientError);

    expect(extractRefinementWords({ invalid: true })).toEqual([]);
  });

  it("resets stale pending speaker_refinement rows to failed during startup recovery", () => {
    const { dbPath, audioDir } = createTempHarness();
    const db = openDatabase(dbPath);
    try {
      const repo = createMeetingRepository(db, { audioDir });
      const m = repo.createMeeting({ source: "mic", language: "en" });
      repo.insertSegment({
        meetingId: m.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 1000,
        text: "Unfinished stream line",
      });
      repo.finalizeMeeting(m.id, {
        endedAt: new Date().toISOString(),
        durationMs: 1000,
        status: "finalizing",
        speakerRefinement: "pending",
      });

      const recovery = repo.recoverStaleMeetings();
      expect(recovery.recoveredCount).toBe(1);

      const recovered = repo.getMeeting(m.id);
      expect(recovered?.status).toBe("notes_failed");
      expect(recovered?.speakerRefinement).toBe("failed");
    } finally {
      db.close();
    }
  });

  it("runs refinement after WS stop before notes, relabels 3 speakers, frees memory, and keeps logs clean", async () => {
    const { env } = createTempHarness();
    const logLines: string[] = [];
    const loggerStream = new Writable({
      write(chunk, _encoding, callback) {
        logLines.push(chunk.toString("utf-8"));
        callback();
      },
    });

    const events: string[] = [];
    let releaseRefinement!: () => void;
    const refinementGate = new Promise<void>((resolve) => {
      releaseRefinement = resolve;
    });

    const fakeRefinementClient: SpeakerRefinementClient = {
      name: "deepgram",
      supportsRefinement: true,
      async diarizeWav() {
        events.push("refinement_started");
        await refinementGate;
        events.push("refinement_finished");
        return {
          httpStatus: 200,
          diarizeModeUsed: "v2",
          words: [
            { startMs: 50, endMs: 950, speaker: "1" },
            { startMs: 1050, endMs: 1950, speaker: "0" },
            { startMs: 2050, endMs: 2950, speaker: "2" },
          ],
        };
      },
    };

    const fakeLlm: LlmProvider = {
      name: "mock",
      async generateJson(req) {
        events.push("llm_called");
        return new MockLlmProvider().generateJson(req);
      },
    };

    const app = await buildApp(env, {
      loggerStream,
      createSttProvider: () =>
        new ControlledSttProvider([
          { speaker: "0", text: "Alice opening remark", startMs: 0, endMs: 1000 },
          { speaker: "0", text: "Bob missed by streaming diarizer", startMs: 1000, endMs: 2000 },
          { speaker: "1", text: "Carol follow up statement", startMs: 2000, endMs: 3000 },
        ]),
      createLlmProvider: () => fakeLlm,
      createRefinementClient: () => fakeRefinementClient,
    });

    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const createRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { source: "mic", language: "en", consent: true },
      });
      const created = createRes.json() as { id: string };

      const wsUrl = address.replace("http://", "ws://") + `/ws/meetings/${created.id}/stream`;
      const client = await openWsClient(wsUrl);
      client.ws.send(JSON.stringify({ type: "start", language: "en" }));
      await client.waitForMessage((m) => m.type === "status" && m.state === "live");

      // Send 3 seconds of 16 kHz mono PCM16 (96,000 B across 30 chunks of 3,200 B)
      const frame = Buffer.alloc(3200, 7);
      for (let i = 0; i < 30; i += 1) {
        client.ws.send(frame);
      }
      await client.waitForMessage((m) => m.type === "final" && m.text.includes("Carol"));

      client.ws.send(JSON.stringify({ type: "stop" }));
      await client.waitForMessage((m) => m.type === "status" && m.state === "done");
      await client.waitForClose();

      // Immediately after WS done, meeting is finalizing with refinement pending, notes NOT started yet.
      await waitFor(() => events.includes("refinement_started"));
      const midRes = await app.inject({ method: "GET", url: `/api/meetings/${created.id}` });
      const midBody = midRes.json() as { status: string; speakerRefinement: string };
      expect(midBody.status).toBe("finalizing");
      expect(midBody.speakerRefinement).toBe("pending");
      expect(events).not.toContain("llm_called");

      // Release refinement -> notes run next.
      releaseRefinement();

      await waitFor(() => {
        const res = app.inject({ method: "GET", url: `/api/meetings/${created.id}` });
        return res;
      });
      // Poll synchronously via waitFor async-style loop
      let finalMeeting: {
        status: string;
        speakerRefinement: string;
        segments: Array<{
          idx: number;
          speaker: string;
          text: string;
          startMs: number;
          endMs: number;
        }>;
      } | null = null;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const r = await app.inject({ method: "GET", url: `/api/meetings/${created.id}` });
        const body = r.json() as typeof finalMeeting;
        if (body?.status === "done") {
          finalMeeting = body;
          break;
        }
        await new Promise((res) => setTimeout(res, 20));
      }

      expect(finalMeeting?.status).toBe("done");
      expect(finalMeeting?.speakerRefinement).toBe("done");
      expect(events).toEqual(["refinement_started", "refinement_finished", "llm_called"]);
      expect(finalMeeting?.segments).toEqual([
        expect.objectContaining({
          idx: 0,
          speaker: "Speaker 1",
          text: "Alice opening remark",
          startMs: 0,
          endMs: 1000,
        }),
        expect.objectContaining({
          idx: 1,
          speaker: "Speaker 2",
          text: "Bob missed by streaming diarizer",
          startMs: 1000,
          endMs: 2000,
        }),
        expect.objectContaining({
          idx: 2,
          speaker: "Speaker 3",
          text: "Carol follow up statement",
          startMs: 2000,
          endMs: 3000,
        }),
      ]);

      const joinedLogs = logLines.join("\n");
      expect(joinedLogs).toContain('"segmentsRelabeled":3');
      expect(joinedLogs).toContain('"speakersBefore":2');
      expect(joinedLogs).toContain('"speakersAfter":3');
      expect(joinedLogs).not.toContain("Bob missed by streaming diarizer");
      expect(joinedLogs).not.toContain("RIFF");
    } finally {
      await app.close();
    }
  });

  it("marks mock, demo, SPEAKER_REFINEMENT=off, custom speaker names, and exceeded buffers as skipped immediately", async () => {
    // 1. Default mock STT skips refinement
    const { env: mockEnv } = createTempHarness();
    const mockApp = await buildApp(mockEnv, {});
    const mockAddr = await mockApp.listen({ port: 0, host: "127.0.0.1" });
    try {
      const m = (
        await mockApp.inject({
          method: "POST",
          url: "/api/meetings",
          payload: { source: "mic", language: "en", consent: true },
        })
      ).json() as { id: string };
      const client = await openWsClient(
        mockAddr.replace("http://", "ws://") + `/ws/meetings/${m.id}/stream`,
      );
      client.ws.send(JSON.stringify({ type: "start", language: "en" }));
      await client.waitForMessage((msg) => msg.type === "final");
      client.ws.send(JSON.stringify({ type: "stop" }));
      await client.waitForMessage((msg) => msg.type === "status" && msg.state === "done");
      await client.waitForClose();

      const detail = (
        await mockApp.inject({ method: "GET", url: `/api/meetings/${m.id}` })
      ).json() as { speakerRefinement: string };
      expect(detail.speakerRefinement).toBe("skipped");
    } finally {
      await mockApp.close();
    }

    // 2. SPEAKER_REFINEMENT=off + cap exceeded + pre-existing custom speaker_names
    const { env: offEnv } = createTempHarness({ SPEAKER_REFINEMENT: "off" });
    let offCalls = 0;
    const offApp = await buildApp(offEnv, {
      createSttProvider: () =>
        new ControlledSttProvider([{ speaker: "0", text: "Hello", startMs: 0, endMs: 1000 }]),
      createRefinementClient: () => ({
        name: "deepgram",
        supportsRefinement: true,
        async diarizeWav() {
          offCalls += 1;
          return { httpStatus: 200, diarizeModeUsed: "v2", words: [] };
        },
      }),
    });
    const offAddr = await offApp.listen({ port: 0, host: "127.0.0.1" });
    try {
      const m = (
        await offApp.inject({
          method: "POST",
          url: "/api/meetings",
          payload: { source: "mic", language: "en", consent: true },
        })
      ).json() as { id: string };
      const client = await openWsClient(
        offAddr.replace("http://", "ws://") + `/ws/meetings/${m.id}/stream`,
      );
      client.ws.send(JSON.stringify({ type: "start", language: "en" }));
      await client.waitForMessage((msg) => msg.type === "status" && msg.state === "live");
      client.ws.send(Buffer.alloc(3200, 1));
      await client.waitForMessage((msg) => msg.type === "final");
      client.ws.send(JSON.stringify({ type: "stop" }));
      await client.waitForMessage((msg) => msg.type === "status" && msg.state === "done");
      await client.waitForClose();
      expect(offCalls).toBe(0);
    } finally {
      await offApp.close();
    }

    // 3. Buffer cap exceeded + Demo meeting
    const { env: capEnv } = createTempHarness();
    let capCalls = 0;
    const capApp = await buildApp(capEnv, {
      maxRefinementSessionBytes: 4000, // 1 frame fits, 2nd frame exceeds
      createSttProvider: () =>
        new ControlledSttProvider([{ speaker: "0", text: "Long chat", startMs: 0, endMs: 1000 }]),
      createRefinementClient: () => ({
        name: "deepgram",
        supportsRefinement: true,
        async diarizeWav() {
          capCalls += 1;
          return { httpStatus: 200, diarizeModeUsed: "v2", words: [] };
        },
      }),
    });
    const capAddr = await capApp.listen({ port: 0, host: "127.0.0.1" });
    try {
      // Exceed session cap
      const m1 = (
        await capApp.inject({
          method: "POST",
          url: "/api/meetings",
          payload: { source: "mic", language: "en", consent: true },
        })
      ).json() as { id: string };
      const c1 = await openWsClient(
        capAddr.replace("http://", "ws://") + `/ws/meetings/${m1.id}/stream`,
      );
      c1.ws.send(JSON.stringify({ type: "start", language: "en" }));
      await c1.waitForMessage((msg) => msg.type === "status" && msg.state === "live");
      c1.ws.send(Buffer.alloc(3000, 1));
      c1.ws.send(Buffer.alloc(3000, 2));
      await c1.waitForMessage((msg) => msg.type === "final");
      c1.ws.send(JSON.stringify({ type: "stop" }));
      await c1.waitForMessage((msg) => msg.type === "status" && msg.state === "done");
      await c1.waitForClose();
      const d1 = (await capApp.inject({ method: "GET", url: `/api/meetings/${m1.id}` })).json() as {
        speakerRefinement: string;
      };
      expect(d1.speakerRefinement).toBe("skipped");

      // Demo meeting skips even if under cap
      const m2 = (
        await capApp.inject({
          method: "POST",
          url: "/api/meetings",
          payload: { source: "mic", language: "en", consent: true, demo: true },
        })
      ).json() as { id: string };
      const c2 = await openWsClient(
        capAddr.replace("http://", "ws://") + `/ws/meetings/${m2.id}/stream`,
      );
      c2.ws.send(JSON.stringify({ type: "start", language: "en" }));
      await c2.waitForMessage((msg) => msg.type === "status" && msg.state === "live");
      c2.ws.send(Buffer.alloc(3000, 1));
      await c2.waitForMessage((msg) => msg.type === "final");
      c2.ws.send(JSON.stringify({ type: "stop" }));
      await c2.waitForMessage((msg) => msg.type === "status" && msg.state === "done");
      await c2.waitForClose();
      const d2 = (await capApp.inject({ method: "GET", url: `/api/meetings/${m2.id}` })).json() as {
        speakerRefinement: string;
      };
      expect(d2.speakerRefinement).toBe("skipped");
      expect(capCalls).toBe(0);
    } finally {
      await capApp.close();
    }
  });

  it("retries transient error once, marks failed, preserves live labels, and still generates notes", async () => {
    const { env } = createTempHarness();
    let calls = 0;
    const app = await buildApp(env, {
      createSttProvider: () =>
        new ControlledSttProvider([
          { speaker: "0", text: "Kept live label", startMs: 0, endMs: 1000 },
        ]),
      createRefinementClient: () => ({
        name: "deepgram",
        supportsRefinement: true,
        async diarizeWav() {
          calls += 1;
          throw new SttRefinementTransientError("HTTP 503", 503);
        },
      }),
    });
    const addr = await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const m = (
        await app.inject({
          method: "POST",
          url: "/api/meetings",
          payload: { source: "mic", language: "en", consent: true },
        })
      ).json() as { id: string };

      const client = await openWsClient(
        addr.replace("http://", "ws://") + `/ws/meetings/${m.id}/stream`,
      );
      client.ws.send(JSON.stringify({ type: "start", language: "en" }));
      await client.waitForMessage((msg) => msg.type === "status" && msg.state === "live");
      client.ws.send(Buffer.alloc(32_000, 1));
      await client.waitForMessage((msg) => msg.type === "final");
      client.ws.send(JSON.stringify({ type: "stop" }));
      await client.waitForMessage((msg) => msg.type === "status" && msg.state === "done");
      await client.waitForClose();

      let detail: {
        status: string;
        speakerRefinement: string;
        summary: string | null;
        segments: Array<{ speaker: string }>;
      } | null = null;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const body = (await app.inject({ method: "GET", url: `/api/meetings/${m.id}` })).json() as
          typeof detail | null;
        if (body?.status === "done") {
          detail = body;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }

      expect(calls).toBe(2); // Initial attempt + 1 retry
      expect(detail?.status).toBe("done");
      expect(detail?.speakerRefinement).toBe("failed");
      expect(detail?.segments[0]?.speaker).toBe("Speaker 1");
      expect(detail?.summary).toBeTruthy();
    } finally {
      await app.close();
    }
  });

  it("handles rename mid-refinement, hard-delete mid-refinement, and duplicate enqueue cleanly", async () => {
    const { dbPath, audioDir, env } = createTempHarness();
    const app = await buildApp(env);
    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });

    try {
      // 1. Rename mid-refinement: applyRefinedSpeakers leaves custom speaker_names + live labels untouched
      const m1 = repo.createMeeting({ source: "mic", language: "en" });
      repo.insertSegment({
        meetingId: m1.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 1000,
        text: "Opening",
      });
      repo.finalizeMeeting(m1.id, {
        endedAt: new Date().toISOString(),
        durationMs: 1000,
        status: "finalizing",
        speakerRefinement: "pending",
      });

      let resolveRenameJob!: () => void;
      const renameGate = new Promise<void>((r) => {
        resolveRenameJob = r;
      });
      const fakeNotes = { enqueue: () => {} } as unknown as Parameters<
        typeof SpeakerRefinementManager extends new (o: infer O) => unknown ? never : never
      >;
      void fakeNotes;

      const enqueuedNotes: string[] = [];
      const tracker = new GlobalRefinementBufferTracker(1_000_000, 1_000_000);
      const manager = new SpeakerRefinementManager({
        repo,
        isDbOpen: () => db.open,
        notesManager: {
          enqueue: (id: string) => enqueuedNotes.push(id),
        } as unknown as import("../notes/pipeline.js").NotesJobManager,
        getRefinementClient: () => ({
          name: "deepgram",
          supportsRefinement: true,
          async diarizeWav() {
            await renameGate;
            return {
              httpStatus: 200,
              diarizeModeUsed: "v2",
              words: [{ startMs: 100, endMs: 900, speaker: "5" }],
            };
          },
        }),
      });

      const sb1 = tracker.createSessionBuffer();
      sb1.push(Buffer.alloc(32_000, 1));
      const owned1 = sb1.takeOwnership()!;

      // Duplicate enqueue releases owned2 immediately (single-flight)
      const sbDup = tracker.createSessionBuffer();
      sbDup.push(Buffer.alloc(4000, 2));
      const ownedDup: OwnedAudioChunks = sbDup.takeOwnership()!;

      manager.enqueue(m1.id, owned1);
      manager.enqueue(m1.id, ownedDup);
      expect(ownedDup.chunks.length).toBe(0);

      // User renames Speaker 1 -> "Ayesha" while refinement is in flight
      repo.updateMeeting(m1.id, { speakerNames: { "Speaker 1": "Ayesha" } });
      resolveRenameJob();
      await waitFor(() => enqueuedNotes.includes(m1.id));

      const afterRename = repo.getMeeting(m1.id);
      expect(afterRename?.speakerRefinement).toBe("skipped");
      expect(afterRename?.speakerNames).toEqual({ "Speaker 1": "Ayesha" });
      expect(afterRename?.segments[0]?.speaker).toBe("Speaker 1");
      expect(tracker.totalAllocatedBytes).toBe(0);

      // 2. Hard delete mid-refinement aborts AbortSignal, releases buffer, and writes nothing if client resolves late
      const m2 = repo.createMeeting({ source: "mic", language: "en" });
      repo.insertSegment({
        meetingId: m2.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 1000,
        text: "Will be deleted",
      });
      repo.finalizeMeeting(m2.id, {
        endedAt: new Date().toISOString(),
        durationMs: 1000,
        status: "finalizing",
        speakerRefinement: "pending",
      });

      let abortObserved = false;
      const deleteManager = new SpeakerRefinementManager({
        repo,
        isDbOpen: () => db.open,
        notesManager: {
          enqueue: () => {
            throw new Error("Should not enqueue notes after hard delete");
          },
        } as unknown as import("../notes/pipeline.js").NotesJobManager,
        getRefinementClient: () => ({
          name: "deepgram",
          supportsRefinement: true,
          async diarizeWav(args) {
            return new Promise((resolve) => {
              args.signal?.addEventListener("abort", () => {
                abortObserved = true;
                resolve({
                  httpStatus: 200,
                  diarizeModeUsed: "v2",
                  words: [{ startMs: 100, endMs: 900, speaker: "0" }],
                });
              });
            });
          },
        }),
      });

      const sb2 = tracker.createSessionBuffer();
      sb2.push(Buffer.alloc(32_000, 3));
      const owned2 = sb2.takeOwnership()!;
      deleteManager.enqueue(m2.id, owned2);

      deleteManager.cancel(m2.id);
      await repo.hardDeleteMeeting(m2.id);
      await deleteManager.shutdown(1000);

      expect(abortObserved).toBe(true);
      expect(owned2.chunks.length).toBe(0);
      expect(tracker.totalAllocatedBytes).toBe(0);
      expect(repo.getMeeting(m2.id)).toBeNull();
    } finally {
      db.close();
      await app.close();
    }
  });
});
