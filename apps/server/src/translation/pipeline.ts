import {
  type Meeting,
  type MeetingDetail,
  type MeetingSegment,
  type TranslationBatchOutput,
  TranslationBatchOutputSchema,
} from "@vinxa/shared";
import { ZodError } from "zod";
import type { MeetingRepository } from "../db/repository.js";
import type { LlmProvider } from "../providers/llm.js";
import {
  LlmAuthError,
  LlmBlockedError,
  LlmModelNotFoundError,
  LlmResponseError,
} from "../providers/llm-http.js";
import type { RagIndexManager } from "../rag/indexer.js";
import {
  buildTranslationPrompts,
  TRANSLATION_BATCH_MAX_CHARS,
  TRANSLATION_SINGLE_SLICE_MAX_CHARS,
  type TranslationPromptItem,
} from "./prompts.js";

const DEFAULT_ATTEMPT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_CONCURRENCY = 2;

export class TranslationTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`LLM transcript translation timed out after ${timeoutMs} ms`);
    this.name = "TranslationTimeoutError";
  }
}

export class TranslationCancelledError extends Error {
  constructor(message = "Transcript translation job was cancelled or superseded") {
    super(message);
    this.name = "TranslationCancelledError";
  }
}

export class TranslationValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranslationValidationError";
  }
}

/**
 * Splits segments sequentially into bounded batches (~6,000 chars each) preserving order.
 * If one segment alone exceeds maxBatchChars, it is placed into its own batch (and sliced at call time).
 */
export function batchSegmentsForTranslation(
  segments: readonly Pick<MeetingSegment, "idx" | "speaker" | "text">[],
  maxBatchChars = TRANSLATION_BATCH_MAX_CHARS,
): TranslationPromptItem[][] {
  if (segments.length === 0) {
    return [];
  }

  const batches: TranslationPromptItem[][] = [];
  let current: TranslationPromptItem[] = [];
  let currentChars = 0;

  for (const seg of segments) {
    const item: TranslationPromptItem = {
      idx: seg.idx,
      speaker: seg.speaker,
      text: seg.text,
    };
    const itemCost = seg.text.length + 24;

    if (current.length > 0 && currentChars + itemCost > maxBatchChars) {
      batches.push(current);
      current = [item];
      currentChars = itemCost;
    } else {
      current.push(item);
      currentChars += itemCost;
    }
  }

  if (current.length > 0) {
    batches.push(current);
  }

  return batches;
}

/**
 * Splits a single oversized segment strictly along whitespace/char bounds so LLM calls stay capped.
 */
export function splitOversizedSegmentText(
  text: string,
  maxSliceChars = TRANSLATION_SINGLE_SLICE_MAX_CHARS,
): string[] {
  if (text.length <= maxSliceChars) {
    return [text];
  }
  const slices: string[] = [];
  let remaining = text;
  while (remaining.length > maxSliceChars) {
    let cut = remaining.lastIndexOf(" ", maxSliceChars);
    if (cut < Math.floor(maxSliceChars / 2)) {
      cut = maxSliceChars;
    }
    const piece = remaining.slice(0, cut).trimEnd();
    if (piece) {
      slices.push(piece);
    }
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) {
    slices.push(remaining);
  }
  return slices;
}

/**
 * Strictly validates that an LLM translation batch maps 1-to-1 to expected segment indices
 * and contains non-empty English translations for every non-empty source segment.
 */
export function validateTranslationBatchOutput(
  expected: readonly TranslationPromptItem[],
  output: TranslationBatchOutput,
): Array<{ idx: number; textEn: string }> {
  if (output.translations.length !== expected.length) {
    throw new TranslationValidationError(
      `Expected ${expected.length} translated segments, got ${output.translations.length}`,
    );
  }

  const expectedByIdx = new Map<number, TranslationPromptItem>();
  for (const item of expected) {
    expectedByIdx.set(item.idx, item);
  }

  const seenIdx = new Set<number>();
  const resolvedByIdx = new Map<number, string>();

  for (const entry of output.translations) {
    if (!expectedByIdx.has(entry.idx)) {
      throw new TranslationValidationError(`Unexpected translated segment index ${entry.idx}`);
    }
    if (seenIdx.has(entry.idx)) {
      throw new TranslationValidationError(`Duplicate translated segment index ${entry.idx}`);
    }
    seenIdx.add(entry.idx);

    const source = expectedByIdx.get(entry.idx)!;
    const trimmed = entry.textEn.trim();
    if (source.text.trim().length > 0 && trimmed.length === 0) {
      throw new TranslationValidationError(
        `Empty translation returned for non-empty segment index ${entry.idx}`,
      );
    }
    resolvedByIdx.set(entry.idx, source.text.trim().length === 0 ? "" : trimmed);
  }

  return expected.map((item) => {
    const textEn = resolvedByIdx.get(item.idx);
    if (textEn === undefined) {
      throw new TranslationValidationError(`Missing translated segment index ${item.idx}`);
    }
    return { idx: item.idx, textEn };
  });
}

function isRetryableTranslationError(err: unknown): boolean {
  if (err instanceof LlmAuthError || err instanceof TranslationCancelledError) {
    return false;
  }
  if (
    err instanceof LlmResponseError &&
    !(err instanceof LlmModelNotFoundError) &&
    !(err instanceof LlmBlockedError)
  ) {
    return true;
  }
  if (
    err instanceof SyntaxError ||
    err instanceof ZodError ||
    err instanceof TranslationValidationError ||
    err instanceof TranslationTimeoutError
  ) {
    return true;
  }
  if (err instanceof Error && err.name !== "AbortError") {
    return true;
  }
  return false;
}

export interface TranslationLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

async function translateBatchWithRetry(args: {
  meetingId: string;
  batchIndex: number;
  items: readonly TranslationPromptItem[];
  llm: LlmProvider;
  attemptTimeoutMs: number;
  isCancelled?: () => boolean;
  registerAbort?: (controller: AbortController) => void;
  logger?: TranslationLogger;
}): Promise<Array<{ idx: number; textEn: string }>> {
  const prompt = buildTranslationPrompts(args.items);
  let lastError: unknown;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (args.isCancelled?.()) {
      throw new TranslationCancelledError();
    }

    const controller = new AbortController();
    args.registerAbort?.(controller);
    const startedAt = Date.now();
    let timer: NodeJS.Timeout | undefined;

    try {
      const llmPromise = args.llm
        .generateJson({
          system: prompt.system,
          user: prompt.user,
          schema: TranslationBatchOutputSchema,
          signal: controller.signal,
        })
        .then((res) =>
          validateTranslationBatchOutput(args.items, TranslationBatchOutputSchema.parse(res)),
        );

      void llmPromise.catch(() => {});

      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new TranslationTimeoutError(args.attemptTimeoutMs));
        }, args.attemptTimeoutMs);
      });

      const result = await Promise.race([llmPromise, timeoutPromise]);
      if (args.isCancelled?.()) {
        throw new TranslationCancelledError();
      }
      return result;
    } catch (err) {
      lastError = err;
      if (args.isCancelled?.() || err instanceof TranslationCancelledError) {
        throw new TranslationCancelledError();
      }
      const errorClass = err instanceof Error ? err.name : "Error";
      args.logger?.warn(
        {
          meetingId: args.meetingId,
          batchIndex: args.batchIndex,
          attempt,
          durationMs: Date.now() - startedAt,
          errorClass,
        },
        "Transcript translation batch attempt failed",
      );

      if (attempt < 2 && isRetryableTranslationError(err)) {
        continue;
      }
      throw err;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  throw lastError;
}

export interface TranslateMeetingSegmentsOptions {
  meetingId: string;
  segments: readonly MeetingSegment[];
  llm: LlmProvider;
  attemptTimeoutMs?: number;
  maxBatchChars?: number;
  isCancelled?: () => boolean;
  registerAbort?: (controller: AbortController) => void;
  logger?: TranslationLogger;
}

export async function translateMeetingSegments(
  options: TranslateMeetingSegmentsOptions,
): Promise<{ updates: Array<{ idx: number; textEn: string }>; batchesCount: number }> {
  const attemptTimeoutMs = options.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
  const maxBatchChars = options.maxBatchChars ?? TRANSLATION_BATCH_MAX_CHARS;
  const batches = batchSegmentsForTranslation(options.segments, maxBatchChars);
  const allUpdates: Array<{ idx: number; textEn: string }> = [];
  let batchesCount = 0;

  for (let b = 0; b < batches.length; b += 1) {
    const batch = batches[b]!;
    if (options.isCancelled?.()) {
      throw new TranslationCancelledError();
    }

    if (batch.length === 1 && batch[0]!.text.length > TRANSLATION_SINGLE_SLICE_MAX_CHARS) {
      const seg = batch[0]!;
      const slices = splitOversizedSegmentText(seg.text, TRANSLATION_SINGLE_SLICE_MAX_CHARS);
      const translatedParts: string[] = [];
      for (const slice of slices) {
        batchesCount += 1;
        const singleRes = await translateBatchWithRetry({
          meetingId: options.meetingId,
          batchIndex: batchesCount,
          items: [{ idx: seg.idx, speaker: seg.speaker, text: slice }],
          llm: options.llm,
          attemptTimeoutMs,
          isCancelled: options.isCancelled,
          registerAbort: options.registerAbort,
          logger: options.logger,
        });
        translatedParts.push(singleRes[0]!.textEn);
      }
      allUpdates.push({ idx: seg.idx, textEn: translatedParts.join(" ").trim() });
    } else {
      batchesCount += 1;
      const batchRes = await translateBatchWithRetry({
        meetingId: options.meetingId,
        batchIndex: batchesCount,
        items: batch,
        llm: options.llm,
        attemptTimeoutMs,
        isCancelled: options.isCancelled,
        registerAbort: options.registerAbort,
        logger: options.logger,
      });
      allUpdates.push(...batchRes);
    }
  }

  return { updates: allUpdates, batchesCount };
}

export interface TranslationJobManagerOptions {
  repo: MeetingRepository;
  getLlmProvider: (meeting: Pick<Meeting, "isDemo">) => LlmProvider;
  ragIndexManager?: RagIndexManager;
  isDbOpen: () => boolean;
  logger?: TranslationLogger;
  maxConcurrency?: number;
  attemptTimeoutMs?: number;
  maxBatchChars?: number;
}

/**
 * Bounded-concurrency background transcript translation runner mirroring NotesJobManager
 * (single-flight per meeting, job-token cancellation, timeout, graceful shutdown).
 */
export class TranslationJobManager {
  private readonly maxConcurrency: number;
  private readonly pendingQueue: Array<{ meetingId: string; token: number }> = [];
  private readonly activeJobs = new Map<string, Promise<void>>();
  private readonly activeTokens = new Map<string, number>();
  private readonly activeAborts = new Map<string, AbortController>();
  private nextToken = 1;
  private closing = false;

  constructor(private readonly options: TranslationJobManagerOptions) {
    this.maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  }

  isRunning(meetingId: string): boolean {
    return (
      this.activeJobs.has(meetingId) ||
      this.pendingQueue.some((item) => item.meetingId === meetingId)
    );
  }

  isClosing(): boolean {
    return this.closing;
  }

  enqueue(meetingId: string): boolean {
    if (this.closing || !this.options.isDbOpen() || this.isRunning(meetingId)) {
      return false;
    }
    const token = this.nextToken++;
    this.activeTokens.set(meetingId, token);
    this.pendingQueue.push({ meetingId, token });
    this.drainQueue();
    return true;
  }

  cancel(meetingId: string): void {
    this.activeTokens.delete(meetingId);
    for (let i = this.pendingQueue.length - 1; i >= 0; i -= 1) {
      if (this.pendingQueue[i]?.meetingId === meetingId) {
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

  private async runJob(meetingId: string, token: number): Promise<void> {
    const isStale = () =>
      this.closing || !this.options.isDbOpen() || this.activeTokens.get(meetingId) !== token;

    if (isStale()) {
      return;
    }

    const startedAt = Date.now();

    try {
      const detail: MeetingDetail | null = this.options.repo.getMeeting(meetingId);
      if (!detail || isStale()) {
        return;
      }

      if (detail.language === "en" || detail.isDemo || detail.segments.length === 0) {
        this.options.repo.setTranslationStatus(meetingId, "skipped");
        return;
      }

      const llm = this.options.getLlmProvider(detail);
      if (llm.name === "mock") {
        this.options.repo.setTranslationStatus(meetingId, "skipped");
        return;
      }

      const result = await translateMeetingSegments({
        meetingId,
        segments: detail.segments,
        llm,
        attemptTimeoutMs: this.options.attemptTimeoutMs,
        maxBatchChars: this.options.maxBatchChars,
        isCancelled: isStale,
        registerAbort: (controller) => {
          this.activeAborts.set(meetingId, controller);
        },
        logger: this.options.logger,
      });

      if (isStale()) {
        return;
      }

      const applyRes = this.options.repo.applyTranslatedSegments(meetingId, result.updates);
      if (applyRes.outcome === "done") {
        this.options.ragIndexManager?.enqueue(meetingId);
      }
      this.options.logger?.info(
        {
          meetingId,
          outcome: applyRes.outcome,
          segmentsTranslated: applyRes.outcome === "done" ? result.updates.length : 0,
          batchesCount: result.batchesCount,
          durationMs: Date.now() - startedAt,
        },
        "Transcript translation finished",
      );
    } catch (err) {
      if (isStale() || err instanceof TranslationCancelledError) {
        return;
      }
      const errorClass = err instanceof Error ? err.name : "Error";
      this.options.logger?.error(
        {
          meetingId,
          durationMs: Date.now() - startedAt,
          errorClass,
        },
        "Transcript translation failed",
      );
      if (!isStale()) {
        this.options.repo.recordTranslationFailure(meetingId);
      }
    }
  }
}
