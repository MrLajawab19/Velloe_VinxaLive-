import type { MeetingRepository } from "../db/repository.js";
import type { EmbeddingProvider } from "../providers/embedding.js";
import { chunkMeetingForRag } from "./chunker.js";

const DEFAULT_MAX_CONCURRENCY = 2;

export interface RagLogger {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
}

export interface RagIndexManagerOptions {
  repo: MeetingRepository;
  getEmbeddingProvider: () => EmbeddingProvider;
  isDbOpen: () => boolean;
  logger?: RagLogger;
  maxConcurrency?: number;
}

/**
 * Coordinates background and on-demand sqlite-vec embedding indexing for meetings.
 * Never logs transcript text or vectors; cancels cleanly on meeting delete or server shutdown.
 */
export class RagIndexManager {
  private readonly maxConcurrency: number;
  private readonly activeTokens = new Map<string, number>();
  private readonly activeJobs = new Map<string, Promise<void>>();
  private readonly activeAborts = new Map<string, AbortController>();
  private readonly pendingQueue: Array<{ meetingId: string; token: number }> = [];
  private nextToken = 1;
  private closing = false;

  constructor(private readonly options: RagIndexManagerOptions) {
    this.maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  }

  isRunning(meetingId: string): boolean {
    return (
      this.activeJobs.has(meetingId) || this.pendingQueue.some((q) => q.meetingId === meetingId)
    );
  }

  enqueue(meetingId: string): boolean {
    if (this.closing || !this.options.isDbOpen()) {
      return false;
    }

    const token = this.nextToken++;
    this.activeTokens.set(meetingId, token);
    this.activeAborts.get(meetingId)?.abort();

    if (!this.pendingQueue.some((q) => q.meetingId === meetingId)) {
      this.pendingQueue.push({ meetingId, token });
    } else {
      for (const q of this.pendingQueue) {
        if (q.meetingId === meetingId) {
          q.token = token;
        }
      }
    }

    this.drainQueue();
    return true;
  }

  cancel(meetingId: string): void {
    this.activeTokens.delete(meetingId);
    for (let i = this.pendingQueue.length - 1; i >= 0; i -= 1) {
      if (this.pendingQueue[i]!.meetingId === meetingId) {
        this.pendingQueue.splice(i, 1);
      }
    }
    this.activeAborts.get(meetingId)?.abort();
  }

  async shutdown(timeoutMs = 10_000): Promise<void> {
    this.closing = true;
    this.pendingQueue.length = 0;
    for (const controller of this.activeAborts.values()) {
      controller.abort();
    }
    const jobs = Array.from(this.activeJobs.values());
    if (jobs.length === 0) {
      return;
    }
    await Promise.race([
      Promise.allSettled(jobs),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  async indexMeetingNow(meetingId: string, signal?: AbortSignal): Promise<boolean> {
    if (this.closing || !this.options.isDbOpen()) {
      return false;
    }

    const meeting = this.options.repo.getMeeting(meetingId);
    if (!meeting || meeting.isDemo || meeting.status === "recording") {
      return false;
    }
    if (
      meeting.source === "google_meet_bot" &&
      meeting.botStatus !== "done" &&
      meeting.botStatus !== "failed"
    ) {
      return false;
    }
    if (meeting.segments.length === 0) {
      return false;
    }

    const chunks = chunkMeetingForRag(meeting);
    if (chunks.length === 0) {
      return false;
    }

    const embeddingProvider = this.options.getEmbeddingProvider();
    const vectors = await embeddingProvider.embed(
      chunks.map((c) => c.embeddingInput),
      signal,
    );
    if (vectors.length !== chunks.length || vectors.length === 0) {
      return false;
    }

    const dimensions = vectors[0]!.length;
    const saved = this.options.repo.upsertMeetingRagChunks(
      meetingId,
      {
        provider: embeddingProvider.name,
        model: embeddingProvider.model,
        dimensions,
      },
      chunks.map((chunk, idx) => ({
        chunkIndex: chunk.chunkIndex,
        startIdx: chunk.startIdx,
        endIdx: chunk.endIdx,
        startMs: chunk.startMs,
        speaker: chunk.speaker,
        content: chunk.content,
        embedding: vectors[idx]!,
      })),
    );

    if (saved) {
      this.options.logger?.info(
        {
          meetingId,
          provider: embeddingProvider.name,
          chunksIndexed: chunks.length,
          dimensions,
        },
        "RAG vector chunks indexed",
      );
    }

    return saved;
  }

  /**
   * Ensures all eligible non-demo meetings within the requested scope have up-to-date vector chunks.
   */
  async ensureScopeIndexed(
    scope?: { meetingId?: string; folderId?: string },
    signal?: AbortSignal,
  ): Promise<number> {
    if (this.closing || !this.options.isDbOpen()) {
      return 0;
    }
    const embeddingProvider = this.options.getEmbeddingProvider();
    const missingIds = this.options.repo.listMeetingsNeedingRagIndex(
      embeddingProvider.name,
      embeddingProvider.model,
      scope,
    );
    let indexedCount = 0;
    for (const id of missingIds) {
      if (signal?.aborted || this.closing || !this.options.isDbOpen()) {
        break;
      }
      const ok = await this.indexMeetingNow(id, signal);
      if (ok) {
        indexedCount += 1;
      }
    }
    return indexedCount;
  }

  private drainQueue(): void {
    if (this.closing || !this.options.isDbOpen()) {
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

  private async runJob(meetingId: string, token: number): Promise<void> {
    const isStale = () =>
      this.closing || !this.options.isDbOpen() || this.activeTokens.get(meetingId) !== token;

    if (isStale()) {
      return;
    }

    const controller = new AbortController();
    this.activeAborts.set(meetingId, controller);

    try {
      await this.indexMeetingNow(meetingId, controller.signal);
    } catch (err) {
      if (isStale() || controller.signal.aborted) {
        return;
      }
      const errorClass = err instanceof Error ? err.name : "Error";
      this.options.logger?.warn({ meetingId, errorClass }, "RAG vector indexing failed");
    }
  }
}
