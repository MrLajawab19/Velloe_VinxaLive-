import { EventEmitter } from "node:events";
import { mapSpokenLanguageToProviderParams, SpokenLanguageSchema } from "@vinxa/shared";
import type { SttProvider, SttResult, SttSession } from "./stt.js";

const DEEPGRAM_WS_URL = "wss://api.deepgram.com/v1/listen";
const DEEPGRAM_PROJECTS_URL = "https://api.deepgram.com/v1/projects";
const DEFAULT_MODEL = "nova-3";
const MAX_CONNECTING_QUEUE_BYTES = 320_000; // ~10s of 16 kHz mono PCM16
const MAX_UTTERANCE_ACCUMULATION_MS = 10_000;
const KEEPALIVE_INTERVAL_MS = 4_000;
const CLOSE_DRAIN_TIMEOUT_MS = 1_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 5_000;

export class SttAuthError extends Error {
  readonly terminal = true;

  constructor(message = "Speech service rejected the API key") {
    super(message);
    this.name = "SttAuthError";
  }
}

export class SttConnectionError extends Error {
  constructor(message = "Speech recognition connection error") {
    super(message);
    this.name = "SttConnectionError";
  }
}

export function isTerminalSttError(err: unknown): boolean {
  return (
    err instanceof SttAuthError ||
    (err instanceof Error &&
      (err.name === "SttAuthError" || (err as { terminal?: boolean }).terminal === true))
  );
}

/**
 * Strips any raw API key or Sec-WebSocket-Protocol token material from strings before logging or throwing.
 */
export function scrubSttSecrets(raw: string, apiKey?: string): string {
  let out = raw;
  if (apiKey && apiKey.length > 0) {
    out = out.split(apiKey).join("[REDACTED]");
  }
  out = out.replace(
    /Sec-WebSocket-Protocol\s*[:=]\s*[^\r\n]+/gi,
    "Sec-WebSocket-Protocol: [REDACTED]",
  );
  out = out.replace(
    /Authorization\s*[:=]\s*(Token|Bearer)\s+\S+/gi,
    "Authorization: $1 [REDACTED]",
  );
  out = out.replace(/Token\s+[A-Za-z0-9._-]{8,}/g, "Token [REDACTED]");
  return out;
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string | Uint8Array | Buffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { code?: number; reason?: string }) => void,
  ): void;
}

export type WebSocketFactory = (url: string, protocols: string | string[]) => WebSocketLike;
export type AuthProbeFn = (apiKey: string, signal: AbortSignal) => Promise<number>;

export interface DeepgramSttOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  wsFactory?: WebSocketFactory;
  authProbe?: AuthProbeFn;
  keepAliveIntervalMs?: number;
  closeDrainTimeoutMs?: number;
  handshakeTimeoutMs?: number;
}

interface DeepgramWord {
  word?: string;
  punctuated_word?: string;
  start?: number;
  end?: number;
  speaker?: number | string;
}

interface DeepgramResultsMessage {
  type: "Results";
  start?: number;
  duration?: number;
  is_final?: boolean;
  speech_final?: boolean;
  channel?: {
    alternatives?: Array<{
      transcript?: string;
      confidence?: number;
      words?: DeepgramWord[];
    }>;
  };
}

interface DeepgramUtteranceEndMessage {
  type: "UtteranceEnd";
  last_word_end?: number;
}

interface DeepgramErrorMessage {
  type: "Error";
  err_code?: string;
  err_msg?: string;
  description?: string;
}

type DeepgramServerMessage =
  DeepgramResultsMessage | DeepgramUtteranceEndMessage | DeepgramErrorMessage | { type: string };

interface PendingUtterance {
  speaker?: string;
  texts: string[];
  startMs: number;
  endMs: number;
  confidence?: number;
}

interface SpeakerRunChunk {
  speaker?: string;
  text: string;
  startMs: number;
  endMs: number;
  confidence?: number;
}

const WS_CONNECTING = 0;
const WS_OPEN = 1;

function secToMs(seconds: number | undefined, fallbackMs = 0): number {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    return fallbackMs;
  }
  return Math.round(seconds * 1000);
}

/**
 * Splits a Deepgram final alternative's words into contiguous speaker runs.
 */
export function extractSpeakerRuns(msg: DeepgramResultsMessage): SpeakerRunChunk[] {
  const alt = msg.channel?.alternatives?.[0];
  if (!alt) {
    return [];
  }

  const transcript = (alt.transcript ?? "").trim();
  if (!transcript) {
    return [];
  }

  const msgStartMs = secToMs(msg.start, 0);
  const msgEndMs = Math.max(msgStartMs, msgStartMs + secToMs(msg.duration, 0));
  const confidence = typeof alt.confidence === "number" ? alt.confidence : undefined;
  const words = Array.isArray(alt.words) ? alt.words : [];

  if (words.length === 0) {
    return [
      { speaker: undefined, text: transcript, startMs: msgStartMs, endMs: msgEndMs, confidence },
    ];
  }

  const runs: SpeakerRunChunk[] = [];
  let currentSpeaker: string | undefined;
  let hasSpeakerSet = false;
  let wordTexts: string[] = [];
  let runStartMs = msgStartMs;
  let runEndMs = msgEndMs;

  const flushRun = () => {
    if (wordTexts.length === 0) {
      return;
    }
    const text = wordTexts.join(" ").trim();
    if (text) {
      runs.push({
        speaker: currentSpeaker,
        text,
        startMs: runStartMs,
        endMs: Math.max(runStartMs, runEndMs),
        confidence,
      });
    }
    wordTexts = [];
  };

  for (const w of words) {
    const token = (w.punctuated_word ?? w.word ?? "").trim();
    if (!token) {
      continue;
    }
    const speaker =
      w.speaker !== undefined && w.speaker !== null ? String(w.speaker).trim() : undefined;
    const wStart = secToMs(w.start, msgStartMs);
    const wEnd = secToMs(w.end, Math.max(wStart, msgEndMs));

    if (!hasSpeakerSet) {
      hasSpeakerSet = true;
      currentSpeaker = speaker;
      runStartMs = wStart;
      runEndMs = wEnd;
      wordTexts.push(token);
      continue;
    }

    if (speaker !== undefined && currentSpeaker !== undefined && speaker !== currentSpeaker) {
      flushRun();
      currentSpeaker = speaker;
      runStartMs = wStart;
      runEndMs = wEnd;
      wordTexts.push(token);
    } else {
      if (currentSpeaker === undefined && speaker !== undefined) {
        currentSpeaker = speaker;
      }
      wordTexts.push(token);
      runEndMs = Math.max(runEndMs, wEnd);
    }
  }

  flushRun();

  if (runs.length === 0) {
    return [
      { speaker: undefined, text: transcript, startMs: msgStartMs, endMs: msgEndMs, confidence },
    ];
  }

  // If only 1 speaker run exists, preserve Deepgram's formatted alternative transcript when it matches word count cleanly.
  if (runs.length === 1 && words.every((w) => w.punctuated_word === undefined)) {
    runs[0]!.text = transcript;
  }

  return runs;
}

export function buildDeepgramListenUrl(args: {
  language: string;
  model?: string;
  baseUrl?: string;
}): string {
  const parsedMode = SpokenLanguageSchema.safeParse(args.language);
  const mapped = parsedMode.success
    ? mapSpokenLanguageToProviderParams(parsedMode.data, "deepgram")
    : { model: DEFAULT_MODEL, language: args.language.trim() || "en" };

  const url = new URL(args.baseUrl ?? DEEPGRAM_WS_URL);
  url.searchParams.set("model", args.model ?? mapped.model);
  url.searchParams.set("encoding", "linear16");
  url.searchParams.set("sample_rate", "16000");
  url.searchParams.set("channels", "1");
  url.searchParams.set("interim_results", "true");
  url.searchParams.set("diarize", "true");
  url.searchParams.set("punctuate", "true");
  url.searchParams.set("smart_format", "true");
  url.searchParams.set("endpointing", "300");
  url.searchParams.set("utterance_end_ms", "1000");
  url.searchParams.set("language", mapped.language);
  return url.toString();
}

async function defaultAuthProbe(apiKey: string, signal: AbortSignal): Promise<number> {
  const res = await fetch(DEEPGRAM_PROJECTS_URL, {
    method: "GET",
    headers: {
      Authorization: `Token ${apiKey}`,
    },
    signal,
  });
  return res.status;
}

/**
 * Single live Deepgram streaming session over global WebSocket.
 */
export class DeepgramSttSession implements SttSession {
  private readonly emitter = new EventEmitter();
  private readonly socket: WebSocketLike;
  private readonly apiKey: string;
  private readonly authProbe: AuthProbeFn;
  private readonly keepAliveIntervalMs: number;
  private readonly closeDrainTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;

  private connectingQueue: Buffer[] = [];
  private connectingQueueBytes = 0;

  private everOpened = false;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private lastAudioSentAt = Date.now();
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private handshakeTimer: NodeJS.Timeout | null = null;

  private pending: PendingUtterance | null = null;
  private lastKnownSpeaker: string | undefined;

  private resolveReady!: () => void;
  private rejectReady!: (err: Error) => void;
  private readonly readyPromise: Promise<void>;
  private readySettled = false;

  private resolveSocketClosed: (() => void) | null = null;
  private failurePromise: Promise<void> | null = null;

  constructor(opts: { language: string }, config: DeepgramSttOptions) {
    this.apiKey = config.apiKey;
    this.authProbe = config.authProbe ?? defaultAuthProbe;
    this.keepAliveIntervalMs = config.keepAliveIntervalMs ?? KEEPALIVE_INTERVAL_MS;
    this.closeDrainTimeoutMs = config.closeDrainTimeoutMs ?? CLOSE_DRAIN_TIMEOUT_MS;
    this.handshakeTimeoutMs = config.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;

    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    // Prevent unhandled rejection when session failure occurs without a caller awaiting waitUntilOpen().
    void this.readyPromise.catch(() => {});

    const url = buildDeepgramListenUrl({
      language: opts.language,
      model: config.model,
      baseUrl: config.baseUrl,
    });

    const factory: WebSocketFactory =
      config.wsFactory ?? ((wsUrl, protocols) => new WebSocket(wsUrl, protocols));

    try {
      this.socket = factory(url, ["token", this.apiKey]);
    } catch (err) {
      const msg = scrubSttSecrets(
        err instanceof Error ? err.message : "WebSocket connection failed",
        this.apiKey,
      );
      throw new SttConnectionError(msg);
    }
    this.attachSocketHandlers();

    this.handshakeTimer = setTimeout(() => {
      if (!this.everOpened && !this.closed) {
        void this.handleTransportFailure("handshake_timeout");
      }
    }, this.handshakeTimeoutMs);
  }

  waitUntilOpen(): Promise<void> {
    return this.readyPromise;
  }

  sendAudio(chunk: Buffer): void {
    if (this.closed || chunk.byteLength === 0) {
      return;
    }

    this.lastAudioSentAt = Date.now();

    try {
      if (this.socket.readyState === WS_CONNECTING) {
        this.enqueueConnectingChunk(chunk);
        return;
      }
      if (this.socket.readyState === WS_OPEN) {
        this.socket.send(chunk);
      }
    } catch {
      // Never throw synchronously from sendAudio(); transport errors flow through error/close events.
      if (!this.closed) {
        void this.handleTransportFailure("send_error");
      }
    }
  }

  on(event: "partial", cb: (r: SttResult) => void): void;
  on(event: "final", cb: (r: SttResult) => void): void;
  on(event: "error", cb: (e: Error) => void): void;
  on(event: "close", cb: () => void): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, cb: (...args: any[]) => void): void {
    this.emitter.on(event, cb);
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    this.closePromise = (async () => {
      this.closed = true;
      this.clearTimers();
      this.connectingQueue = [];
      this.connectingQueueBytes = 0;

      if (this.everOpened && this.socket.readyState === WS_OPEN) {
        try {
          this.socket.send(JSON.stringify({ type: "Finalize" }));
          this.socket.send(JSON.stringify({ type: "CloseStream" }));
        } catch {
          // Ignore send errors while closing.
        }

        await new Promise<void>((resolve) => {
          this.resolveSocketClosed = resolve;
          const timer = setTimeout(() => {
            this.resolveSocketClosed = null;
            resolve();
          }, this.closeDrainTimeoutMs);
          if (typeof timer.unref === "function") {
            timer.unref();
          }
        });
      }

      this.flushPendingUtterance();

      try {
        if (this.socket.readyState === WS_CONNECTING || this.socket.readyState === WS_OPEN) {
          await new Promise<void>((resolve) => {
            this.resolveSocketClosed = resolve;
            const timer = setTimeout(
              () => {
                this.resolveSocketClosed = null;
                resolve();
              },
              Math.min(this.closeDrainTimeoutMs, 250),
            );
            if (typeof timer.unref === "function") {
              timer.unref();
            }
            this.socket.close(1000, "Client closed stream");
          });
        }
      } catch {
        this.resolveSocketClosed = null;
      }

      if (!this.readySettled) {
        this.readySettled = true;
        this.resolveReady();
      }

      this.emitter.emit("close");
    })();

    return this.closePromise;
  }

  /**
   * Feeds a raw Deepgram JSON payload (exposed cleanly so unit tests can also exercise exact parsing).
   */
  handleServerPayload(rawText: string): void {
    if (this.closed && !this.closePromise) {
      return;
    }

    let msg: DeepgramServerMessage;
    try {
      msg = JSON.parse(rawText) as DeepgramServerMessage;
    } catch {
      return;
    }

    if (msg.type === "UtteranceEnd") {
      this.flushPendingUtterance();
      return;
    }

    if (msg.type === "Error") {
      const errMsg = msg as DeepgramErrorMessage;
      const code =
        `${errMsg.err_code ?? ""} ${errMsg.err_msg ?? ""} ${errMsg.description ?? ""}`.toUpperCase();
      if (code.includes("INVALID_AUTH") || code.includes("401")) {
        const authErr = new SttAuthError();
        this.settleReadyError(authErr);
        if (!this.closed) {
          this.closed = true;
          this.clearTimers();
          if (this.emitter.listenerCount("error") > 0) {
            this.emitter.emit("error", authErr);
          }
          this.emitter.emit("close");
        }
      } else {
        const transient = new SttConnectionError(
          scrubSttSecrets(`Deepgram error (${errMsg.err_code ?? "STREAM_ERROR"})`, this.apiKey),
        );
        if (!this.closed) {
          if (this.emitter.listenerCount("error") > 0) {
            this.emitter.emit("error", transient);
          }
        }
      }
      return;
    }

    if (msg.type !== "Results") {
      return;
    }

    const resMsg = msg as DeepgramResultsMessage;
    const alt = resMsg.channel?.alternatives?.[0];
    const transcript = (alt?.transcript ?? "").trim();

    if (!resMsg.is_final) {
      if (!transcript) {
        return;
      }
      const msgStartMs = secToMs(resMsg.start, 0);
      const msgEndMs = Math.max(msgStartMs, msgStartMs + secToMs(resMsg.duration, 0));
      const words = Array.isArray(alt?.words) ? alt.words : [];
      const firstWordStart =
        words[0]?.start !== undefined ? secToMs(words[0].start, msgStartMs) : msgStartMs;
      const lastWordEnd =
        words.at(-1)?.end !== undefined ? secToMs(words.at(-1)?.end, msgEndMs) : msgEndMs;

      if (this.pending) {
        this.emitter.emit("partial", {
          text: `${this.pending.texts.join(" ")} ${transcript}`.trim(),
          startMs: this.pending.startMs,
          endMs: Math.max(this.pending.endMs, lastWordEnd),
          ...(this.pending.speaker !== undefined
            ? { speaker: this.pending.speaker }
            : this.lastKnownSpeaker !== undefined
              ? { speaker: this.lastKnownSpeaker }
              : {}),
        });
      } else {
        this.emitter.emit("partial", {
          text: transcript,
          startMs: firstWordStart,
          endMs: Math.max(firstWordStart, lastWordEnd),
          ...(this.lastKnownSpeaker !== undefined ? { speaker: this.lastKnownSpeaker } : {}),
        });
      }
      return;
    }

    // is_final === true
    if (!transcript) {
      if (resMsg.speech_final) {
        this.flushPendingUtterance();
      }
      return;
    }

    const runs = extractSpeakerRuns(resMsg);
    for (const run of runs) {
      if (run.speaker !== undefined) {
        this.lastKnownSpeaker = run.speaker;
      }

      if (this.pending) {
        const speakerChanged =
          this.pending.speaker !== undefined &&
          run.speaker !== undefined &&
          this.pending.speaker !== run.speaker;

        if (speakerChanged) {
          this.flushPendingUtterance();
          this.pending = {
            speaker: run.speaker,
            texts: [run.text],
            startMs: run.startMs,
            endMs: run.endMs,
            confidence: run.confidence,
          };
        } else {
          if (this.pending.speaker === undefined && run.speaker !== undefined) {
            this.pending.speaker = run.speaker;
          }
          this.pending.texts.push(run.text);
          this.pending.endMs = Math.max(this.pending.endMs, run.endMs);
          if (run.confidence !== undefined) {
            this.pending.confidence = run.confidence;
          }
        }
      } else {
        this.pending = {
          speaker: run.speaker,
          texts: [run.text],
          startMs: run.startMs,
          endMs: run.endMs,
          confidence: run.confidence,
        };
      }

      if (this.pending.endMs - this.pending.startMs >= MAX_UTTERANCE_ACCUMULATION_MS) {
        this.flushPendingUtterance();
      }
    }

    if (resMsg.speech_final) {
      this.flushPendingUtterance();
    }
  }

  private flushPendingUtterance(): void {
    if (!this.pending) {
      return;
    }
    const text = this.pending.texts.join(" ").trim();
    const pending = this.pending;
    this.pending = null;
    if (!text) {
      return;
    }

    this.emitter.emit("final", {
      text,
      startMs: pending.startMs,
      endMs: Math.max(pending.startMs, pending.endMs),
      ...(pending.speaker !== undefined ? { speaker: pending.speaker } : {}),
      ...(pending.confidence !== undefined ? { confidence: pending.confidence } : {}),
    });
  }

  private enqueueConnectingChunk(chunk: Buffer): void {
    if (chunk.byteLength >= MAX_CONNECTING_QUEUE_BYTES) {
      const tail = chunk.subarray(chunk.byteLength - MAX_CONNECTING_QUEUE_BYTES);
      this.connectingQueue = [tail];
      this.connectingQueueBytes = tail.byteLength;
      return;
    }

    while (
      this.connectingQueueBytes + chunk.byteLength > MAX_CONNECTING_QUEUE_BYTES &&
      this.connectingQueue.length > 0
    ) {
      const dropped = this.connectingQueue.shift();
      if (dropped) {
        this.connectingQueueBytes -= dropped.byteLength;
      }
    }

    this.connectingQueue.push(chunk);
    this.connectingQueueBytes += chunk.byteLength;
  }

  private attachSocketHandlers(): void {
    this.socket.addEventListener("open", () => {
      if (this.closed) {
        return;
      }
      this.everOpened = true;
      if (this.handshakeTimer) {
        clearTimeout(this.handshakeTimer);
        this.handshakeTimer = null;
      }

      if (!this.readySettled) {
        this.readySettled = true;
        this.resolveReady();
      }

      const queued = this.connectingQueue;
      this.connectingQueue = [];
      this.connectingQueueBytes = 0;
      for (const chunk of queued) {
        if (this.socket.readyState === WS_OPEN && !this.closed) {
          this.socket.send(chunk);
        }
      }

      this.keepAliveTimer = setInterval(() => {
        if (!this.closed && this.socket.readyState === WS_OPEN) {
          if (Date.now() - this.lastAudioSentAt >= this.keepAliveIntervalMs) {
            try {
              this.socket.send(JSON.stringify({ type: "KeepAlive" }));
            } catch {
              // Ignore keep-alive send failures; socket error/close handles reconnect.
            }
          }
        }
      }, this.keepAliveIntervalMs);
      if (typeof this.keepAliveTimer.unref === "function") {
        this.keepAliveTimer.unref();
      }
    });

    this.socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        this.handleServerPayload(event.data);
      } else if (event.data instanceof ArrayBuffer) {
        this.handleServerPayload(Buffer.from(event.data).toString("utf-8"));
      }
    });

    this.socket.addEventListener("error", () => {
      if (!this.closed) {
        void this.handleTransportFailure("ws_error");
      }
    });

    this.socket.addEventListener("close", (event) => {
      if (this.resolveSocketClosed) {
        const done = this.resolveSocketClosed;
        this.resolveSocketClosed = null;
        done();
        return;
      }

      if (this.closed) {
        return;
      }

      if (!this.everOpened) {
        void this.handleTransportFailure(`ws_close_${event.code ?? 1006}`);
        return;
      }

      this.closed = true;
      this.clearTimers();
      this.flushPendingUtterance();
      this.emitter.emit("close");
    });
  }

  private async handleTransportFailure(reason: string): Promise<void> {
    if (this.failurePromise) {
      return this.failurePromise;
    }

    this.failurePromise = (async () => {
      this.clearTimers();
      const error = await this.classifyFailure(reason);
      this.settleReadyError(error);

      if (!this.closed) {
        this.closed = true;
        this.flushPendingUtterance();
        try {
          if (this.socket.readyState === WS_CONNECTING || this.socket.readyState === WS_OPEN) {
            this.socket.close();
          }
        } catch {
          // Ignore.
        }
        if (this.emitter.listenerCount("error") > 0) {
          this.emitter.emit("error", error);
        }
        this.emitter.emit("close");
      }
    })();

    return this.failurePromise;
  }

  private async classifyFailure(reason: string): Promise<Error> {
    // Only probe HTTP /v1/projects when handshake/connection fails, ensuring secrets are never exposed.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      const status = await this.authProbe(this.apiKey, controller.signal);
      if (status === 401) {
        return new SttAuthError();
      }
      if (status === 403 && !this.everOpened) {
        return new SttAuthError();
      }
      return new SttConnectionError(
        scrubSttSecrets(`Deepgram connection error (${reason}, probe=${status})`, this.apiKey),
      );
    } catch {
      // Probe network failure is treated as transient so ResilientSttSession can retry.
      return new SttConnectionError(
        scrubSttSecrets(`Deepgram connection error (${reason})`, this.apiKey),
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private settleReadyError(err: Error): void {
    if (!this.readySettled) {
      this.readySettled = true;
      this.rejectReady(err);
    }
  }

  private clearTimers(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }
}

export class DeepgramSttProvider implements SttProvider {
  readonly name = "deepgram";
  readonly supportsDiarization = true;

  constructor(private readonly options: DeepgramSttOptions) {}

  async createSession(opts: { language: string }): Promise<SttSession> {
    const session = new DeepgramSttSession(opts, this.options);
    await session.waitUntilOpen();
    return session;
  }
}
