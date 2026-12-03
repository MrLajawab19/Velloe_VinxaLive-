import { EventEmitter } from "node:events";
import { isTerminalSttError, SttAuthError } from "./deepgram-stt.js";
import type { SttProvider, SttResult, SttSession } from "./stt.js";

const BYTES_PER_MS = 32; // 16 kHz * 2 bytes/sample * 1 channel = 32,000 bytes/sec
const DEFAULT_MAX_BUFFER_BYTES = 30 * 32_000; // 30 seconds
const DEFAULT_BACKOFF_MS = [500, 1000, 2000, 4000, 8000];

export interface ResilientSttOptions {
  language: string;
  maxBufferBytes?: number;
  backoffMs?: readonly number[];
}

/**
 * Wraps an SttProvider session with automatic exponential-backoff reconnect,
 * a 30-second bounded oldest-drop audio buffer, and monotonic timestamps.
 */
export class ResilientSttSession implements SttSession {
  private readonly emitter = new EventEmitter();
  private readonly maxBufferBytes: number;
  private readonly backoffMs: readonly number[];

  private innerSession: SttSession | null = null;
  private buffer: Buffer[] = [];
  private bufferedBytes = 0;

  private totalAudioBytesReceived = 0;
  private sessionOffsetMs = 0;
  private lastEmittedEndMs = 0;

  private reconnecting = false;
  private closedByCaller = false;
  private gaveUp = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;

  constructor(
    private readonly provider: SttProvider,
    private readonly options: ResilientSttOptions,
  ) {
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  }

  /**
   * Opens the initial underlying STT session.
   */
  async start(): Promise<void> {
    const initial = await this.provider.createSession({ language: this.options.language });
    if (this.closedByCaller) {
      await initial.close();
      return;
    }
    this.attachInner(initial);
  }

  sendAudio(chunk: Buffer): void {
    if (this.closedByCaller || this.gaveUp) {
      return;
    }

    this.totalAudioBytesReceived += chunk.byteLength;

    if (this.reconnecting || !this.innerSession) {
      this.enqueueBufferedChunk(chunk);
      return;
    }

    this.innerSession.sendAudio(chunk);
  }

  on(event: "partial", cb: (r: SttResult) => void): void;
  on(event: "final", cb: (r: SttResult) => void): void;
  on(event: "error", cb: (e: Error) => void): void;
  on(event: "close", cb: () => void): void;
  on(event: "reconnecting", cb: (info: { attempt: number }) => void): void;
  on(event: "reconnected", cb: () => void): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, cb: (...args: any[]) => void): void {
    this.emitter.on(event, cb);
  }

  async close(): Promise<void> {
    if (this.closedByCaller) {
      return;
    }
    this.closedByCaller = true;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.buffer = [];
    this.bufferedBytes = 0;

    const current = this.innerSession;
    this.innerSession = null;
    if (current) {
      await current.close();
    }

    this.emitter.emit("close");
  }

  private enqueueBufferedChunk(chunk: Buffer): void {
    if (chunk.byteLength === 0) {
      return;
    }

    if (chunk.byteLength >= this.maxBufferBytes) {
      // Keep only the newest maxBufferBytes bytes if a single chunk exceeds the cap.
      const tail = chunk.subarray(chunk.byteLength - this.maxBufferBytes);
      this.buffer = [tail];
      this.bufferedBytes = tail.byteLength;
      return;
    }

    while (this.bufferedBytes + chunk.byteLength > this.maxBufferBytes && this.buffer.length > 0) {
      const dropped = this.buffer.shift();
      if (dropped) {
        this.bufferedBytes -= dropped.byteLength;
      }
    }

    this.buffer.push(chunk);
    this.bufferedBytes += chunk.byteLength;
  }

  private attachInner(session: SttSession): void {
    this.innerSession = session;

    session.on("partial", (result: SttResult) => {
      if (this.innerSession !== session || this.closedByCaller || this.reconnecting) {
        return;
      }
      this.emitter.emit("partial", this.shiftResult(result, false));
    });

    session.on("final", (result: SttResult) => {
      if (this.innerSession !== session || this.closedByCaller || this.reconnecting) {
        return;
      }
      this.emitter.emit("final", this.shiftResult(result, true));
    });

    session.on("error", (err: Error) => {
      if (this.innerSession !== session || this.closedByCaller || this.gaveUp) {
        return;
      }
      if (isTerminalSttError(err)) {
        this.failTerminally(new SttAuthError(err.message), session);
        return;
      }
      this.handleUnexpectedDrop(session);
    });

    session.on("close", () => {
      if (this.innerSession !== session || this.closedByCaller || this.gaveUp) {
        return;
      }
      if (this.provider.name === "mock") {
        // Mock fixture playback reached end-of-script cleanly; wait for client stop.
        this.innerSession = null;
        return;
      }
      this.handleUnexpectedDrop(session);
    });
  }

  private shiftResult(result: SttResult, isFinal: boolean): SttResult {
    const rawStart = result.startMs + this.sessionOffsetMs;
    const rawEnd = result.endMs + this.sessionOffsetMs;
    const startMs = Math.max(rawStart, this.lastEmittedEndMs);
    const endMs = Math.max(rawEnd, startMs);

    if (isFinal) {
      this.lastEmittedEndMs = Math.max(this.lastEmittedEndMs, endMs);
      // Successful final indicates the newly connected session is healthy.
      this.reconnectAttempt = 0;
    }

    return {
      ...result,
      startMs,
      endMs,
    };
  }

  private handleUnexpectedDrop(deadSession: SttSession): void {
    if (
      this.innerSession !== deadSession ||
      this.reconnecting ||
      this.closedByCaller ||
      this.gaveUp
    ) {
      return;
    }

    this.innerSession = null;
    this.reconnecting = true;
    void deadSession.close().catch(() => {});

    this.scheduleNextReconnect();
  }

  private scheduleNextReconnect(): void {
    if (this.closedByCaller || this.gaveUp) {
      return;
    }

    const maxAttempts = this.backoffMs.length;
    if (this.reconnectAttempt >= maxAttempts) {
      this.gaveUp = true;
      this.reconnecting = false;
      this.buffer = [];
      this.bufferedBytes = 0;
      this.emitter.emit(
        "error",
        new Error(
          `Speech recognition disconnected and could not recover after ${maxAttempts} attempts.`,
        ),
      );
      this.emitter.emit("close");
      return;
    }

    const attemptNumber = this.reconnectAttempt + 1;
    const delayMs = this.backoffMs[this.reconnectAttempt] ?? 8000;
    this.reconnectAttempt += 1;

    this.emitter.emit("reconnecting", { attempt: attemptNumber });

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.attemptReconnect();
    }, delayMs);
  }

  private async attemptReconnect(): Promise<void> {
    if (this.closedByCaller || this.gaveUp) {
      return;
    }

    try {
      const nextSession = await this.provider.createSession({ language: this.options.language });

      if (this.closedByCaller) {
        await nextSession.close();
        return;
      }

      // Compute timeline position of the first buffered byte (or current timeline if buffer empty),
      // clamped so emitted timestamps never move backwards behind lastEmittedEndMs.
      const firstByteTimelineMs = Math.max(
        0,
        Math.round((this.totalAudioBytesReceived - this.bufferedBytes) / BYTES_PER_MS),
      );
      this.sessionOffsetMs = Math.max(firstByteTimelineMs, this.lastEmittedEndMs);

      const pendingChunks = this.buffer;
      this.buffer = [];
      this.bufferedBytes = 0;
      this.reconnecting = false;
      this.attachInner(nextSession);

      for (const chunk of pendingChunks) {
        if (this.innerSession !== nextSession || this.reconnecting || this.closedByCaller) {
          break;
        }
        nextSession.sendAudio(chunk);
      }

      if (this.innerSession === nextSession && !this.reconnecting && !this.closedByCaller) {
        this.reconnectAttempt = 0;
        this.emitter.emit("reconnected");
      }
    } catch (err) {
      if (isTerminalSttError(err)) {
        this.failTerminally(new SttAuthError(err instanceof Error ? err.message : undefined));
        return;
      }
      if (!this.closedByCaller && !this.gaveUp) {
        this.scheduleNextReconnect();
      }
    }
  }

  private failTerminally(err: Error, deadSession?: SttSession): void {
    this.gaveUp = true;
    this.reconnecting = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.buffer = [];
    this.bufferedBytes = 0;
    this.innerSession = null;
    if (deadSession) {
      void deadSession.close().catch(() => {});
    }
    this.emitter.emit("error", err);
    this.emitter.emit("close");
  }
}
