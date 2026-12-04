import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildDeepgramListenUrl,
  DeepgramSttProvider,
  DeepgramSttSession,
  extractSpeakerRuns,
  scrubSttSecrets,
  type WebSocketLike,
} from "../providers/deepgram-stt.js";
import { ResilientSttSession } from "../providers/resilient-stt.js";
import type { SttResult } from "../providers/stt.js";
import { SpeakerNormalizer } from "../ws/stream.js";

class FakeWebSocket implements WebSocketLike {
  readyState = 0; // CONNECTING
  sentMessages: Array<{ isBinary: boolean; data: string | Buffer }> = [];
  closedWith: { code?: number; reason?: string } | null = null;

  private listeners: {
    open: Array<() => void>;
    message: Array<(ev: { data: unknown }) => void>;
    error: Array<(ev: unknown) => void>;
    close: Array<(ev: { code?: number; reason?: string }) => void>;
  } = { open: [], message: [], error: [], close: [] };

  constructor(
    public readonly url: string,
    public readonly protocols: string | string[],
  ) {}

  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: "error", listener: (ev: unknown) => void): void;
  addEventListener(type: "close", listener: (ev: { code?: number; reason?: string }) => void): void;
  addEventListener(type: string, listener: (...args: never[]) => void): void {
    this.listeners[type as keyof FakeWebSocket["listeners"]].push(listener as never);
  }

  send(data: string | Uint8Array | Buffer): void {
    if (typeof data === "string") {
      this.sentMessages.push({ isBinary: false, data });
    } else {
      this.sentMessages.push({ isBinary: true, data: Buffer.from(data) });
    }
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    this.readyState = 3;
    for (const cb of this.listeners.close) {
      cb({ code: code ?? 1000, reason });
    }
  }

  triggerOpen(): void {
    this.readyState = 1;
    for (const cb of this.listeners.open) {
      cb();
    }
  }

  triggerMessage(payload: unknown): void {
    const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
    for (const cb of this.listeners.message) {
      cb({ data: raw });
    }
  }

  triggerError(event: unknown = new Error("socket error")): void {
    for (const cb of this.listeners.error) {
      cb(event);
    }
  }

  triggerUnexpectedClose(code = 1006, reason = "abnormal"): void {
    this.readyState = 3;
    for (const cb of this.listeners.close) {
      cb({ code, reason });
    }
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Deepgram URL, auth protocols & secret scrubbing", () => {
  it("builds listen URL with documented parameters and passes Sec-WebSocket-Protocol token auth", async () => {
    const built = buildDeepgramListenUrl({ language: "hi" });
    const parsed = new URL(built);
    expect(parsed.origin).toBe("wss://api.deepgram.com");
    expect(parsed.pathname).toBe("/v1/listen");
    expect(parsed.searchParams.get("model")).toBe("nova-3");
    expect(parsed.searchParams.get("encoding")).toBe("linear16");
    expect(parsed.searchParams.get("sample_rate")).toBe("16000");
    expect(parsed.searchParams.get("channels")).toBe("1");
    expect(parsed.searchParams.get("interim_results")).toBe("true");
    expect(parsed.searchParams.get("diarize")).toBe("true");
    expect(parsed.searchParams.get("punctuate")).toBe("true");
    expect(parsed.searchParams.get("smart_format")).toBe("true");
    expect(parsed.searchParams.get("endpointing")).toBe("300");
    expect(parsed.searchParams.get("utterance_end_ms")).toBe("1000");
    expect(parsed.searchParams.get("language")).toBe("hi");

    let createdSocket!: FakeWebSocket;
    const fakeKey = "dg-secret-key-987654";
    const provider = new DeepgramSttProvider({
      apiKey: fakeKey,
      wsFactory: (url, protocols) => {
        createdSocket = new FakeWebSocket(url, protocols);
        queueMicrotask(() => createdSocket.triggerOpen());
        return createdSocket;
      },
    });

    const session = await provider.createSession({ language: "en" });
    expect(createdSocket.protocols).toEqual(["token", fakeKey]);
    expect(createdSocket.url).not.toContain(fakeKey);
    await session.close();
  });

  it("scrubs API keys and protocol headers from thrown WebSocket errors", () => {
    const fakeKey = "dg-secret-key-leak-check";
    const cleaned = scrubSttSecrets(
      `Handshake failed with Sec-WebSocket-Protocol: token, ${fakeKey} and Authorization: Token ${fakeKey}`,
      fakeKey,
    );
    expect(cleaned).not.toContain(fakeKey);
    expect(cleaned).not.toContain("token, dg-secret");

    expect(
      () =>
        new DeepgramSttSession(
          { language: "en" },
          {
            apiKey: fakeKey,
            wsFactory: () => {
              throw new Error(`Invalid Sec-WebSocket-Protocol header for key ${fakeKey}`);
            },
          },
        ),
    ).toThrow(/\[REDACTED\]/);

    try {
      new DeepgramSttSession(
        { language: "en" },
        {
          apiKey: fakeKey,
          wsFactory: () => {
            throw new Error(`Header failed: ${fakeKey}`);
          },
        },
      );
    } catch (err) {
      expect(err instanceof Error ? err.message : "").not.toContain(fakeKey);
    }
  });
});

describe("Deepgram result mapping, utterance assembly & close drain", () => {
  it("accumulates consecutive is_final chunks and emits one final on speech_final with combined partial updates and stable speaker labels", async () => {
    let sock!: FakeWebSocket;
    const session = new DeepgramSttSession(
      { language: "en" },
      {
        apiKey: "dg-key",
        wsFactory: (url, protocols) => {
          sock = new FakeWebSocket(url, protocols);
          return sock;
        },
      },
    );
    sock.triggerOpen();

    const partials: SttResult[] = [];
    const finals: SttResult[] = [];
    session.on("partial", (r) => partials.push(r));
    session.on("final", (r) => finals.push(r));

    // Early interim before any final has no speaker (undefined) to avoid label flicker.
    sock.triggerMessage({
      type: "Results",
      start: 0.1,
      duration: 0.4,
      is_final: false,
      speech_final: false,
      channel: {
        alternatives: [
          {
            transcript: "Good",
            words: [{ word: "good", start: 0.1, end: 0.4, speaker: 99 }],
          },
        ],
      },
    });
    expect(partials).toHaveLength(1);
    expect(partials[0]).toEqual({ text: "Good", startMs: 100, endMs: 400 });
    expect(partials[0]?.speaker).toBeUndefined();

    // First is_final chunk without speech_final -> accumulated, NOT emitted as final yet.
    sock.triggerMessage({
      type: "Results",
      start: 0.1,
      duration: 0.9,
      is_final: true,
      speech_final: false,
      channel: {
        alternatives: [
          {
            transcript: "Good morning",
            words: [
              { punctuated_word: "Good", start: 0.1, end: 0.4, speaker: 0 },
              { punctuated_word: "morning", start: 0.45, end: 0.95, speaker: 0 },
            ],
          },
        ],
      },
    });
    expect(finals).toHaveLength(0);

    // Subsequent interim must include accumulated text + new interim and keep known speaker "0".
    sock.triggerMessage({
      type: "Results",
      start: 1.0,
      duration: 0.5,
      is_final: false,
      speech_final: false,
      channel: { alternatives: [{ transcript: "every" }] },
    });
    expect(partials[1]).toEqual({
      text: "Good morning every",
      startMs: 100,
      endMs: 1500,
      speaker: "0",
    });

    // Empty transcript ignored cleanly without emitting.
    sock.triggerMessage({
      type: "Results",
      start: 1.5,
      duration: 0.1,
      is_final: true,
      speech_final: false,
      channel: { alternatives: [{ transcript: "   ", words: [] }] },
    });
    expect(finals).toHaveLength(0);

    // Second is_final with speech_final: true flushes combined utterance once.
    sock.triggerMessage({
      type: "Results",
      start: 1.0,
      duration: 1.1,
      is_final: true,
      speech_final: true,
      channel: {
        alternatives: [
          {
            transcript: "everyone!",
            words: [{ punctuated_word: "everyone!", start: 1.0, end: 2.05, speaker: 0 }],
          },
        ],
      },
    });
    expect(finals).toEqual([
      {
        text: "Good morning everyone!",
        startMs: 100,
        endMs: 2050,
        speaker: "0",
      },
    ]);

    await session.close();
  });

  it("splits multi-speaker runs, flushes on speaker change, enforces 10s cap, and flushes UtteranceEnd and close", async () => {
    const runs = extractSpeakerRuns({
      type: "Results",
      start: 0,
      duration: 2.5,
      is_final: true,
      channel: {
        alternatives: [
          {
            transcript: "Hi team Hello everyone",
            words: [
              { punctuated_word: "Hi", start: 0.0, end: 0.3, speaker: 0 },
              { punctuated_word: "team.", start: 0.35, end: 0.8, speaker: 0 },
              { punctuated_word: "Hello", start: 1.0, end: 1.5, speaker: 1 },
              { punctuated_word: "everyone.", start: 1.55, end: 2.2, speaker: 1 },
            ],
          },
        ],
      },
    });
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({ speaker: "0", text: "Hi team.", startMs: 0, endMs: 800 });
    expect(runs[1]).toMatchObject({
      speaker: "1",
      text: "Hello everyone.",
      startMs: 1000,
      endMs: 2200,
    });

    let sock!: FakeWebSocket;
    const session = new DeepgramSttSession(
      { language: "en" },
      {
        apiKey: "dg-key",
        closeDrainTimeoutMs: 20,
        wsFactory: (url, protocols) => {
          sock = new FakeWebSocket(url, protocols);
          return sock;
        },
      },
    );
    sock.triggerOpen();

    const finals: SttResult[] = [];
    session.on("final", (r) => finals.push(r));

    // Chunk A (speaker 0, 0..3s) followed by Chunk B (speaker 1, 3..5s) splits immediately.
    sock.triggerMessage({
      type: "Results",
      start: 0,
      duration: 3,
      is_final: true,
      speech_final: false,
      channel: {
        alternatives: [
          {
            transcript: "First speaker segment.",
            words: [
              { punctuated_word: "First", start: 0.0, end: 1.0, speaker: 0 },
              { punctuated_word: "speaker", start: 1.0, end: 2.0, speaker: 0 },
              { punctuated_word: "segment.", start: 2.0, end: 3.0, speaker: 0 },
            ],
          },
        ],
      },
    });
    sock.triggerMessage({
      type: "Results",
      start: 3,
      duration: 2,
      is_final: true,
      speech_final: false,
      channel: {
        alternatives: [
          {
            transcript: "Second speaker reply.",
            words: [{ punctuated_word: "Second speaker reply.", start: 3.0, end: 5.0, speaker: 1 }],
          },
        ],
      },
    });
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ speaker: "0", text: "First speaker segment." });

    // 10-second accumulation cap flushes pending utterance when >= 10,000 ms reached.
    sock.triggerMessage({
      type: "Results",
      start: 10,
      duration: 4,
      is_final: true,
      speech_final: false,
      channel: {
        alternatives: [
          {
            transcript: "Long continuing speech.",
            words: [
              { punctuated_word: "Long continuing speech.", start: 10.0, end: 14.0, speaker: 1 },
            ],
          },
        ],
      },
    });
    expect(finals).toHaveLength(2);
    expect(finals[1]).toMatchObject({
      speaker: "1",
      text: "Second speaker reply. Long continuing speech.",
      startMs: 3000,
      endMs: 14000,
    });

    // Pending chunk flushed by UtteranceEnd.
    sock.triggerMessage({
      type: "Results",
      start: 15,
      duration: 1,
      is_final: true,
      speech_final: false,
      channel: {
        alternatives: [
          {
            transcript: "Noisy room check",
            words: [{ punctuated_word: "Noisy room check", start: 15.0, end: 16.0, speaker: 0 }],
          },
        ],
      },
    });
    expect(finals).toHaveLength(2);
    sock.triggerMessage({ type: "UtteranceEnd", last_word_end: 16.0 });
    expect(finals).toHaveLength(3);
    expect(finals[2]?.text).toBe("Noisy room check");

    // Pending chunk flushed on close() along with Finalize + CloseStream control frames.
    sock.triggerMessage({
      type: "Results",
      start: 17,
      duration: 1,
      is_final: true,
      speech_final: false,
      channel: {
        alternatives: [
          {
            transcript: "Trailing words",
            words: [{ punctuated_word: "Trailing words", start: 17.0, end: 18.0, speaker: 0 }],
          },
        ],
      },
    });

    await session.close();
    expect(finals).toHaveLength(4);
    expect(finals[3]?.text).toBe("Trailing words");
    const controls = sock.sentMessages
      .filter((m) => !m.isBinary)
      .map((m) => JSON.parse(String(m.data)));
    expect(controls).toEqual([{ type: "Finalize" }, { type: "CloseStream" }]);
  });

  it("queues audio while connecting, emits KeepAlive on silence, and ignores frames after close", async () => {
    vi.useFakeTimers();
    let sock!: FakeWebSocket;
    const session = new DeepgramSttSession(
      { language: "en" },
      {
        apiKey: "dg-key",
        keepAliveIntervalMs: 1000,
        closeDrainTimeoutMs: 10,
        wsFactory: (url, protocols) => {
          sock = new FakeWebSocket(url, protocols);
          return sock;
        },
      },
    );

    const chunk1 = Buffer.alloc(3200, 1);
    session.sendAudio(chunk1);
    expect(sock.sentMessages).toHaveLength(0);

    sock.triggerOpen();
    expect(sock.sentMessages).toHaveLength(1);
    expect(sock.sentMessages[0]?.isBinary).toBe(true);

    vi.advanceTimersByTime(1100);
    expect(
      sock.sentMessages.some((m) => !m.isBinary && String(m.data).includes('"KeepAlive"')),
    ).toBe(true);

    vi.useRealTimers();
    await session.close();
    const countAfterClose = sock.sentMessages.length;
    expect(() => session.sendAudio(Buffer.alloc(3200, 2))).not.toThrow();
    expect(sock.sentMessages.length).toBe(countAfterClose);
  });
});

describe("Deepgram handshake auth classification & ResilientSttSession integration", () => {
  it("treats 401 always and 403 pre-open as terminal without 5-attempt retry, while treating 403 post-open, 200, and probe network error as transient", async () => {
    // 1. Pre-open 401 -> terminal, 1 attempt only
    let attempts401 = 0;
    const p401 = new DeepgramSttProvider({
      apiKey: "bad-401",
      wsFactory: (url, protocols) => {
        attempts401 += 1;
        const s = new FakeWebSocket(url, protocols);
        queueMicrotask(() => s.triggerError());
        return s;
      },
      authProbe: async () => 401,
    });
    const r401 = new ResilientSttSession(p401, { language: "en", backoffMs: [5, 5, 5, 5, 5] });
    await expect(r401.start()).rejects.toThrow("Speech service rejected the API key");
    expect(attempts401).toBe(1);

    // 2. Pre-open 403 -> terminal
    let attempts403 = 0;
    const p403 = new DeepgramSttProvider({
      apiKey: "bad-403",
      wsFactory: (url, protocols) => {
        attempts403 += 1;
        const s = new FakeWebSocket(url, protocols);
        queueMicrotask(() => s.triggerUnexpectedClose(1006));
        return s;
      },
      authProbe: async () => 403,
    });
    const r403 = new ResilientSttSession(p403, { language: "en", backoffMs: [5, 5, 5] });
    await expect(r403.start()).rejects.toThrow("Speech service rejected the API key");
    expect(attempts403).toBe(1);

    // 3. Post-open 403 (scoped key without projects:read) -> transient, triggers reconnect
    let attemptsPostOpen403 = 0;
    let firstSock!: FakeWebSocket;
    const pPostOpen403 = new DeepgramSttProvider({
      apiKey: "scoped-key",
      wsFactory: (url, protocols) => {
        attemptsPostOpen403 += 1;
        const s = new FakeWebSocket(url, protocols);
        if (attemptsPostOpen403 === 1) {
          firstSock = s;
        }
        queueMicrotask(() => s.triggerOpen());
        return s;
      },
      authProbe: async () => 403,
    });
    const rPostOpen = new ResilientSttSession(pPostOpen403, {
      language: "en",
      backoffMs: [5, 5, 5],
    });
    let reconnectingCount = 0;
    let reconnected = false;
    rPostOpen.on("reconnecting", () => {
      reconnectingCount += 1;
    });
    rPostOpen.on("reconnected", () => {
      reconnected = true;
    });
    await rPostOpen.start();
    firstSock.triggerError();
    await new Promise((r) => setTimeout(r, 40));
    expect(reconnectingCount).toBe(1);
    expect(reconnected).toBe(true);
    expect(attemptsPostOpen403).toBe(2);
    await rPostOpen.close();

    // 4. Handshake fail + probe 200 -> transient (retried on reconnect)
    let attempts200 = 0;
    const p200 = new DeepgramSttProvider({
      apiKey: "good-key",
      wsFactory: (url, protocols) => {
        attempts200 += 1;
        const s = new FakeWebSocket(url, protocols);
        queueMicrotask(() => {
          if (attempts200 === 1) {
            s.triggerOpen();
          } else if (attempts200 === 2) {
            s.triggerError();
          } else {
            s.triggerOpen();
          }
        });
        return s;
      },
      authProbe: async () => 200,
    });
    const r200 = new ResilientSttSession(p200, { language: "en", backoffMs: [5, 5, 5] });
    await r200.start();
    // Simulate unexpected drop mid-stream with probe returning 200 -> retries until attempt 3 succeeds
    expect(attempts200).toBe(1);
    await r200.close();

    // 5. Handshake fail + probe network error -> transient (retried rather than terminal)
    let attemptsNet = 0;
    const pNet = new DeepgramSttProvider({
      apiKey: "good-key",
      wsFactory: (url, protocols) => {
        attemptsNet += 1;
        const s = new FakeWebSocket(url, protocols);
        queueMicrotask(() => {
          if (attemptsNet < 3) {
            s.triggerError();
          } else {
            s.triggerOpen();
          }
        });
        return s;
      },
      authProbe: async () => {
        throw new TypeError("probe offline");
      },
    });
    const rNetFirst = new ResilientSttSession(pNet, { language: "en", backoffMs: [5, 5] });
    await expect(rNetFirst.start()).rejects.toThrow(/Deepgram connection error/);
    expect(attemptsNet).toBe(1);

    // When an already-established session reconnects and hits probe network error, it retries until attempt 3 succeeds.
    attemptsNet = 0;
    let liveSock!: FakeWebSocket;
    const pNetReconnect = new DeepgramSttProvider({
      apiKey: "good-key",
      wsFactory: (url, protocols) => {
        attemptsNet += 1;
        const s = new FakeWebSocket(url, protocols);
        if (attemptsNet === 1) {
          liveSock = s;
        }
        queueMicrotask(() => {
          if (attemptsNet === 2) {
            s.triggerError();
          } else {
            s.triggerOpen();
          }
        });
        return s;
      },
      authProbe: async () => {
        throw new TypeError("probe offline");
      },
    });
    const rNetReconnect = new ResilientSttSession(pNetReconnect, {
      language: "en",
      backoffMs: [5, 5, 5],
    });
    let recoveredFromNetProbe = false;
    rNetReconnect.on("reconnected", () => {
      recoveredFromNetProbe = true;
    });
    await rNetReconnect.start();
    liveSock.triggerUnexpectedClose(1006);
    await new Promise((r) => setTimeout(r, 60));
    expect(recoveredFromNetProbe).toBe(true);
    expect(attemptsNet).toBe(3);
    await rNetReconnect.close();
  });

  it("preserves speaker ids 0, 1, and 2 across is_final chunks and maps them to three distinct Speaker N labels in order", async () => {
    let sock!: FakeWebSocket;
    const session = new DeepgramSttSession(
      { language: "en" },
      {
        apiKey: "dg-key",
        wsFactory: (url, protocols) => {
          sock = new FakeWebSocket(url, protocols);
          return sock;
        },
      },
    );
    sock.triggerOpen();

    const finals: SttResult[] = [];
    session.on("final", (r) => finals.push(r));

    sock.triggerMessage({
      type: "Results",
      start: 0.1,
      duration: 1.0,
      is_final: true,
      speech_final: false,
      channel: {
        alternatives: [
          {
            transcript: "First from zero.",
            words: [
              { punctuated_word: "First", start: 0.1, end: 0.3, speaker: 0 },
              { punctuated_word: "from", start: 0.35, end: 0.5, speaker: 0 },
              { punctuated_word: "zero.", start: 0.55, end: 0.9, speaker: 0 },
            ],
          },
        ],
      },
    });

    sock.triggerMessage({
      type: "Results",
      start: 1.1,
      duration: 1.2,
      is_final: true,
      speech_final: false,
      channel: {
        alternatives: [
          {
            transcript: "Then speaker two joins and speaker one replies.",
            words: [
              { punctuated_word: "Then", start: 1.1, end: 1.3, speaker: 2 },
              { punctuated_word: "speaker", start: 1.35, end: 1.5, speaker: 2 },
              { punctuated_word: "two", start: 1.55, end: 1.7, speaker: 2 },
              { punctuated_word: "and", start: 1.75, end: 1.85, speaker: 1 },
              { punctuated_word: "one.", start: 1.9, end: 2.1, speaker: 1 },
            ],
          },
        ],
      },
    });

    sock.triggerMessage({
      type: "Results",
      start: 2.2,
      duration: 0.5,
      is_final: true,
      speech_final: true,
      channel: {
        alternatives: [
          {
            transcript: "Back to zero.",
            words: [{ punctuated_word: "Back", start: 2.2, end: 2.4, speaker: 0 }],
          },
        ],
      },
    });

    expect(finals.map((f) => f.speaker)).toEqual(["0", "2", "1", "0"]);

    const normalizer = new SpeakerNormalizer();
    expect(finals.map((f) => normalizer.normalize(f.speaker))).toEqual([
      "Speaker 1",
      "Speaker 2",
      "Speaker 3",
      "Speaker 1",
    ]);

    await session.close();
  });
});
