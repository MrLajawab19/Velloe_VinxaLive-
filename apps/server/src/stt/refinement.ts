import type { MeetingDetail, MeetingSegment } from "@vinxa/shared";
import type { FastifyBaseLogger } from "fastify";
import type { MeetingRepository } from "../db/repository.js";
import type { NotesJobManager } from "../notes/pipeline.js";
import { SttAuthError } from "../providers/deepgram-stt.js";
import {
  type DiarizeWavResult,
  type RefinementWord,
  type SpeakerRefinementClient,
  SttRefinementTransientError,
} from "../providers/deepgram-refinement.js";

export const REFINEMENT_SAMPLE_RATE = 16_000;
export const REFINEMENT_CHANNELS = 1;
export const REFINEMENT_BYTES_PER_SECOND = REFINEMENT_SAMPLE_RATE * REFINEMENT_CHANNELS * 2; // 32,000 B/s (~1.92 MB/min)
export const REFINEMENT_MAX_DURATION_DELTA_MS = 3_000;
export const REFINEMENT_ATTEMPT_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_CONCURRENCY = 2;

export function pcmByteLengthToDurationMs(pcmBytes: number): number {
  if (!Number.isFinite(pcmBytes) || pcmBytes <= 0) {
    return 0;
  }
  return Math.round((pcmBytes / REFINEMENT_BYTES_PER_SECOND) * 1000);
}

/**
 * Wraps raw 16 kHz mono PCM16LE chunks in a 44-byte RIFF/WAVE header strictly in memory.
 */
export function createWavBufferFromPcm16(
  chunks: readonly Buffer[],
  sampleRate = REFINEMENT_SAMPLE_RATE,
  channels = REFINEMENT_CHANNELS,
): Buffer {
  const totalPcmBytes = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const wav = Buffer.allocUnsafe(44 + totalPcmBytes);
  const byteRate = sampleRate * channels * 2;
  const blockAlign = channels * 2;

  wav.write("RIFF", 0, "ascii");
  wav.writeUInt32LE(36 + totalPcmBytes, 4);
  wav.write("WAVE", 8, "ascii");
  wav.write("fmt ", 12, "ascii");
  wav.writeUInt32LE(16, 16); // PCM fmt chunk length
  wav.writeUInt16LE(1, 20); // PCM format = 1
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(byteRate, 28);
  wav.writeUInt16LE(blockAlign, 32);
  wav.writeUInt16LE(16, 34); // bits per sample
  wav.write("data", 36, "ascii");
  wav.writeUInt32LE(totalPcmBytes, 40);

  let offset = 44;
  for (const chunk of chunks) {
    chunk.copy(wav, offset);
    offset += chunk.byteLength;
  }
  return wav;
}

export interface OwnedAudioChunks {
  readonly totalBytes: number;
  readonly chunks: Buffer[];
  release(): void;
}

/**
 * Tracks total in-memory PCM16 refinement audio buffered across all active sessions and pending jobs.
 */
export class GlobalRefinementBufferTracker {
  private _globalBytes = 0;

  constructor(
    private readonly maxSessionBytes: number,
    private readonly maxTotalBytes: number,
  ) {}

  get totalAllocatedBytes(): number {
    return this._globalBytes;
  }

  createSessionBuffer(): SessionAudioBuffer {
    return new SessionAudioBuffer(this, this.maxSessionBytes);
  }

  /** @internal */
  tryReserve(currentSessionBytes: number, addBytes: number): boolean {
    if (currentSessionBytes + addBytes > this.maxSessionBytes) {
      return false;
    }
    if (this._globalBytes + addBytes > this.maxTotalBytes) {
      return false;
    }
    this._globalBytes += addBytes;
    return true;
  }

  /** @internal */
  releaseBytes(bytes: number): void {
    this._globalBytes = Math.max(0, this._globalBytes - bytes);
  }
}

/**
 * Per-recording session buffer storing incoming binary frames as Buffer slices and enforcing caps.
 */
export class SessionAudioBuffer {
  private chunks: Buffer[] = [];
  private sessionBytes = 0;
  private _exceeded = false;
  private _released = false;

  constructor(
    private readonly tracker: GlobalRefinementBufferTracker,
    readonly maxSessionBytes: number,
  ) {}

  get exceeded(): boolean {
    return this._exceeded;
  }

  get totalBytes(): number {
    return this.sessionBytes;
  }

  get chunkCount(): number {
    return this.chunks.length;
  }

  /**
   * Appends a PCM16 chunk while within per-session and global RAM caps; frees memory immediately if exceeded.
   */
  push(chunk: Buffer): boolean {
    if (this._released || this._exceeded || chunk.byteLength === 0) {
      return false;
    }
    if (!this.tracker.tryReserve(this.sessionBytes, chunk.byteLength)) {
      this._exceeded = true;
      this.release();
      return false;
    }
    this.chunks.push(Buffer.from(chunk));
    this.sessionBytes += chunk.byteLength;
    return true;
  }

  /**
   * Transfers chunk array ownership to a refinement job; clears local references immediately.
   */
  takeOwnership(): OwnedAudioChunks | null {
    if (this._released || this._exceeded || this.chunks.length === 0) {
      this.release();
      return null;
    }
    const transferredChunks = this.chunks;
    const totalBytes = this.sessionBytes;
    const tracker = this.tracker;
    let releasedOwned = false;

    this.chunks = [];
    this.sessionBytes = 0;
    this._released = true;

    return {
      totalBytes,
      chunks: transferredChunks,
      release() {
        if (releasedOwned) {
          return;
        }
        releasedOwned = true;
        transferredChunks.length = 0;
        tracker.releaseBytes(totalBytes);
      },
    };
  }

  /**
   * Releases all buffered frames and returns reserved byte count cleanly.
   */
  release(): void {
    if (this._released) {
      return;
    }
    this._released = true;
    this.chunks.length = 0;
    const held = this.sessionBytes;
    this.sessionBytes = 0;
    if (held > 0) {
      this.tracker.releaseBytes(held);
    }
  }
}

export type RelabelComputationResult =
  | {
      outcome: "ok";
      updates: Array<{ id: string; speaker: string }>;
      speakersBefore: number;
      speakersAfter: number;
    }
  | {
      outcome: "skipped";
      reason: "no_segments" | "duration_mismatch" | "insufficient_coverage";
    };

/**
 * Pure relabeling algorithm mapping offline diarized words to stored segments by largest time overlap.
 * Keeps existing text, idx, startMs, and endMs untouched; renormalizes final labels by first appearance.
 */
export function relabelSegmentsFromWords(options: {
  segments: readonly Pick<MeetingSegment, "id" | "speaker" | "startMs" | "endMs">[];
  words: readonly RefinementWord[];
  audioDurationMs: number;
}): RelabelComputationResult {
  const { segments, words, audioDurationMs } = options;
  if (segments.length === 0) {
    return { outcome: "skipped", reason: "no_segments" };
  }

  const lastSegEndMs = segments[segments.length - 1]!.endMs;
  if (Math.abs(audioDurationMs - lastSegEndMs) > REFINEMENT_MAX_DURATION_DELTA_MS) {
    return { outcome: "skipped", reason: "duration_mismatch" };
  }

  const matchedOfflineSpeaker: Array<string | null> = new Array(segments.length).fill(null);
  let matchedCount = 0;
  const distinctOfflineSpeakers = new Set<string>();

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const overlapBySpeaker = new Map<string, number>();

    for (const w of words) {
      const overlap = Math.min(seg.endMs, w.endMs) - Math.max(seg.startMs, w.startMs);
      if (overlap > 0) {
        overlapBySpeaker.set(w.speaker, (overlapBySpeaker.get(w.speaker) ?? 0) + overlap);
      }
    }

    if (overlapBySpeaker.size === 0) {
      continue;
    }

    let bestSpeaker: string | null = null;
    let bestOverlap = -1;
    for (const [spk, total] of overlapBySpeaker.entries()) {
      if (total > bestOverlap) {
        bestOverlap = total;
        bestSpeaker = spk;
      }
    }

    if (bestSpeaker !== null) {
      matchedOfflineSpeaker[i] = bestSpeaker;
      matchedCount += 1;
      distinctOfflineSpeakers.add(bestSpeaker);
    }
  }

  // Require at least 1 offline speaker and >= 50% of stored segments covered by overlapping words.
  if (distinctOfflineSpeakers.size < 1 || matchedCount * 2 < segments.length) {
    return { outcome: "skipped", reason: "insufficient_coverage" };
  }

  // Inherit previous refined speaker (or first later matched speaker for leading segments).
  let prevSpeaker: string | null = null;
  for (let i = 0; i < segments.length; i += 1) {
    const current = matchedOfflineSpeaker[i] ?? null;
    if (current !== null) {
      prevSpeaker = current;
    } else if (prevSpeaker !== null) {
      matchedOfflineSpeaker[i] = prevSpeaker;
    }
  }

  let nextMatchedSpeaker: string | null = null;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const current = matchedOfflineSpeaker[i] ?? null;
    if (current !== null) {
      nextMatchedSpeaker = current;
    } else if (nextMatchedSpeaker !== null) {
      matchedOfflineSpeaker[i] = nextMatchedSpeaker;
    }
  }

  // Renormalize offline IDs to "Speaker N" strictly in order of first appearance across the final timeline.
  const speakerMap = new Map<string, string>();
  let nextIdx = 1;
  const updates = segments.map((seg, i) => {
    const rawOffline = matchedOfflineSpeaker[i]!;
    let label = speakerMap.get(rawOffline);
    if (!label) {
      label = `Speaker ${nextIdx++}`;
      speakerMap.set(rawOffline, label);
    }
    return { id: seg.id, speaker: label };
  });

  const speakersBefore = new Set(segments.map((s) => s.speaker)).size;
  const speakersAfter = new Set(updates.map((u) => u.speaker)).size;

  return {
    outcome: "ok",
    updates,
    speakersBefore,
    speakersAfter,
  };
}

export interface SpeakerRefinementManagerOptions {
  repo: MeetingRepository;
  getRefinementClient: (meeting: Pick<MeetingDetail, "isDemo">) => SpeakerRefinementClient | null;
  notesManager: NotesJobManager;
  isDbOpen: () => boolean;
  logger?: FastifyBaseLogger;
  attemptTimeoutMs?: number;
  maxConcurrency?: number;
}

interface QueuedRefinementJob {
  meetingId: string;
  token: number;
}

/**
 * Runs post-recording speaker refinement jobs in the background (reusing NotesJobManager's job token,
 * single-flight, cancellation, shutdown, and bounded-concurrency guarantees) and always releases audio buffers.
 */
export class SpeakerRefinementManager {
  private readonly maxConcurrency: number;
  private readonly attemptTimeoutMs: number;
  private readonly pendingQueue: QueuedRefinementJob[] = [];
  private readonly activeJobs = new Map<string, Promise<void>>();
  private readonly activeTokens = new Map<string, number>();
  private readonly activeAborts = new Map<string, AbortController>();
  private readonly ownedBuffers = new Map<string, OwnedAudioChunks>();
  private closing = false;
  private nextToken = 1;

  constructor(private readonly options: SpeakerRefinementManagerOptions) {
    this.maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
    this.attemptTimeoutMs = options.attemptTimeoutMs ?? REFINEMENT_ATTEMPT_TIMEOUT_MS;
  }

  enqueue(meetingId: string, ownedAudio: OwnedAudioChunks): void {
    if (this.closing || !this.options.isDbOpen()) {
      ownedAudio.release();
      return;
    }

    // Single-flight per meeting: if already queued or running, reject duplicate without touching buffer in flight.
    if (this.isRunning(meetingId)) {
      ownedAudio.release();
      return;
    }

    const token = this.nextToken++;
    this.activeTokens.set(meetingId, token);
    this.ownedBuffers.set(meetingId, ownedAudio);
    this.pendingQueue.push({ meetingId, token });
    this.drainQueue();
  }

  isRunning(meetingId: string): boolean {
    return (
      this.activeJobs.has(meetingId) ||
      this.pendingQueue.some((item) => item.meetingId === meetingId)
    );
  }

  cancel(meetingId: string): void {
    this.activeTokens.delete(meetingId);
    for (let i = this.pendingQueue.length - 1; i >= 0; i -= 1) {
      if (this.pendingQueue[i]?.meetingId === meetingId) {
        this.pendingQueue.splice(i, 1);
      }
    }
    this.activeAborts.get(meetingId)?.abort();
    const held = this.ownedBuffers.get(meetingId);
    if (held) {
      held.release();
      this.ownedBuffers.delete(meetingId);
    }
  }

  async shutdown(timeoutMs = 10_000): Promise<void> {
    this.closing = true;
    this.pendingQueue.length = 0;

    for (const [id, held] of this.ownedBuffers.entries()) {
      held.release();
      this.ownedBuffers.delete(id);
    }

    for (const controller of this.activeAborts.values()) {
      controller.abort();
    }

    if (this.activeJobs.size === 0) {
      return;
    }

    await Promise.race([
      Promise.allSettled(Array.from(this.activeJobs.values())),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  private drainQueue(): void {
    if (this.closing) {
      return;
    }
    while (this.activeJobs.size < this.maxConcurrency && this.pendingQueue.length > 0) {
      const next = this.pendingQueue.shift()!;
      if (this.activeTokens.get(next.meetingId) !== next.token) {
        continue;
      }
      const promise = this.runJob(next.meetingId, next.token).finally(() => {
        this.activeJobs.delete(next.meetingId);
        this.activeAborts.delete(next.meetingId);
        this.drainQueue();
      });
      this.activeJobs.set(next.meetingId, promise);
    }
  }

  private async callWithTransientRetry(
    client: SpeakerRefinementClient,
    wavBuffer: Buffer,
    language: string,
    isStale: () => boolean,
    meetingId: string,
  ): Promise<{ result: DiarizeWavResult; attempts: number }> {
    let attempts = 0;
    let lastError: unknown;

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (isStale()) {
        throw new Error("Speaker refinement cancelled");
      }
      attempts = attempt;
      const controller = new AbortController();
      this.activeAborts.set(meetingId, controller);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.attemptTimeoutMs);
      if (typeof timer.unref === "function") {
        timer.unref();
      }

      try {
        const result = await client.diarizeWav({
          wavBuffer,
          language,
          signal: controller.signal,
        });
        return { result, attempts };
      } catch (err) {
        if (timedOut) {
          lastError = new SttRefinementTransientError(
            `Speaker refinement timed out after ${this.attemptTimeoutMs} ms`,
          );
          if (attempt < 2 && !isStale()) {
            continue;
          }
          throw lastError;
        }
        if (err instanceof SttAuthError || !(err instanceof SttRefinementTransientError)) {
          throw err;
        }
        lastError = err;
        if (attempt < 2 && !isStale()) {
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastError;
  }

  private async runJob(meetingId: string, token: number): Promise<void> {
    const isStale = () =>
      this.closing || !this.options.isDbOpen() || this.activeTokens.get(meetingId) !== token;

    const owned = this.ownedBuffers.get(meetingId);
    const startedAt = Date.now();
    let attempts = 0;

    try {
      if (isStale() || !owned) {
        return;
      }

      const detail = this.options.repo.getMeeting(meetingId);
      if (
        !detail ||
        isStale() ||
        detail.status !== "finalizing" ||
        detail.speakerRefinement !== "pending"
      ) {
        return;
      }

      if (
        detail.isDemo ||
        detail.segments.length === 0 ||
        Object.keys(detail.speakerNames).length > 0
      ) {
        this.options.repo.completeSpeakerRefinement(meetingId, "skipped");
        return;
      }

      const client = this.options.getRefinementClient(detail);
      if (!client || !client.supportsRefinement) {
        this.options.repo.completeSpeakerRefinement(meetingId, "skipped");
        return;
      }

      const audioDurationMs = pcmByteLengthToDurationMs(owned.totalBytes);
      const lastSegEndMs = detail.segments[detail.segments.length - 1]!.endMs;
      if (Math.abs(audioDurationMs - lastSegEndMs) > REFINEMENT_MAX_DURATION_DELTA_MS) {
        this.options.repo.completeSpeakerRefinement(meetingId, "skipped");
        this.options.logger?.info(
          {
            meetingId,
            outcome: "skipped",
            reason: "duration_mismatch",
            durationMs: Date.now() - startedAt,
            attempts: 0,
          },
          "Speaker refinement skipped",
        );
        return;
      }

      const wavBuffer = createWavBufferFromPcm16(owned.chunks);
      // Free buffered chunk array immediately once WAV buffer is built.
      owned.release();
      this.ownedBuffers.delete(meetingId);

      const { result, attempts: usedAttempts } = await this.callWithTransientRetry(
        client,
        wavBuffer,
        detail.language,
        isStale,
        meetingId,
      );
      attempts = usedAttempts;

      if (isStale()) {
        return;
      }

      const computed = relabelSegmentsFromWords({
        segments: detail.segments,
        words: result.words,
        audioDurationMs,
      });

      if (computed.outcome === "skipped") {
        this.options.repo.completeSpeakerRefinement(meetingId, "skipped");
        this.options.logger?.info(
          {
            meetingId,
            outcome: "skipped",
            reason: computed.reason,
            durationMs: Date.now() - startedAt,
            attempts,
            diarizeModeUsed: result.diarizeModeUsed,
          },
          "Speaker refinement skipped",
        );
        return;
      }

      const applyRes = this.options.repo.applyRefinedSpeakers(meetingId, computed.updates);
      this.options.logger?.info(
        {
          meetingId,
          outcome: applyRes.outcome,
          segmentsRelabeled: applyRes.outcome === "done" ? computed.updates.length : 0,
          speakersBefore: computed.speakersBefore,
          speakersAfter: computed.speakersAfter,
          durationMs: Date.now() - startedAt,
          attempts,
          diarizeModeUsed: result.diarizeModeUsed,
        },
        "Speaker refinement finished",
      );
    } catch (err) {
      if (isStale()) {
        return;
      }
      const errorClass = err instanceof Error ? err.name : "Error";
      this.options.repo.completeSpeakerRefinement(meetingId, "failed");
      this.options.logger?.error(
        {
          meetingId,
          durationMs: Date.now() - startedAt,
          attempts,
          errorClass,
        },
        "Speaker refinement failed",
      );
    } finally {
      owned?.release();
      this.ownedBuffers.delete(meetingId);
      if (!isStale()) {
        this.options.notesManager.enqueue(meetingId);
      }
    }
  }
}
