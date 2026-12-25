import {
  formatTranscriptLine,
  type Meeting,
  type MeetingSegment,
  type NotesLanguage,
  type NotesOutput,
  NotesOutputSchema,
  type SpeakerNameMap,
} from "@vinxa/shared";
import type { MeetingRepository } from "../db/repository.js";
import type { LlmProvider } from "../providers/llm.js";
import type { RagIndexManager } from "../rag/indexer.js";
import type { TranslationJobManager } from "../translation/pipeline.js";
import {
  buildChunkPrompts,
  buildMergePrompts,
  buildTranscriptPrompts,
  CHUNK_TARGET_CHARS,
  CHUNK_THRESHOLD_CHARS,
  HIERARCHICAL_MERGE_GROUP_SIZE,
  MERGE_MAX_ACTION_ITEMS,
  MERGE_MAX_DECISIONS,
} from "./prompts.js";

const DEFAULT_ATTEMPT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_CONCURRENCY = 2;

export class NotesTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`LLM notes generation timed out after ${timeoutMs} ms`);
    this.name = "NotesTimeoutError";
  }
}

export class NotesCancelledError extends Error {
  constructor(message = "Notes generation job was cancelled or superseded") {
    super(message);
    this.name = "NotesCancelledError";
  }
}

/**
 * Formats meeting segments into `[mm:ss] Speaker N: text` lines.
 */
export function formatTranscriptLines(
  segments: readonly Pick<MeetingSegment, "startMs" | "speaker" | "text">[],
  speakerNames?: SpeakerNameMap,
): string {
  return segments
    .map((seg) =>
      formatTranscriptLine({
        startMs: seg.startMs,
        speaker: seg.speaker,
        speakerNames,
        text: seg.text,
      }),
    )
    .join("\n");
}

/**
 * Splits segments at segment boundaries into chunks up to targetChars.
 * A single segment longer than targetChars becomes its own standalone chunk.
 */
export function chunkTranscriptSegments(
  segments: readonly Pick<MeetingSegment, "startMs" | "speaker" | "text">[],
  targetChars = CHUNK_TARGET_CHARS,
  speakerNames?: SpeakerNameMap,
): string[] {
  const chunks: string[] = [];
  let currentLines: string[] = [];
  let currentLength = 0;

  for (const seg of segments) {
    const line = formatTranscriptLine({
      startMs: seg.startMs,
      speaker: seg.speaker,
      speakerNames,
      text: seg.text,
    });
    const addedLength = currentLines.length === 0 ? line.length : line.length + 1;

    if (currentLines.length > 0 && currentLength + addedLength > targetChars) {
      chunks.push(currentLines.join("\n"));
      currentLines = [line];
      currentLength = line.length;
    } else {
      currentLines.push(line);
      currentLength += addedLength;
    }
  }

  if (currentLines.length > 0) {
    chunks.push(currentLines.join("\n"));
  }

  return chunks;
}

function trimOuterPunctuation(value: string): string {
  return value.trim().replace(/^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu, "");
}

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Checks whether an owner name appears in the transcript with Unicode-safe whole-word boundaries.
 */
export function ownerAppearsInTranscript(owner: string, transcriptText: string): boolean {
  const cleaned = trimOuterPunctuation(owner);
  if (!cleaned) {
    return false;
  }
  const escaped = escapeRegex(cleaned);
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "iu");
  return pattern.test(transcriptText);
}

export interface SanitizedNotesResult {
  notes: NotesOutput;
  droppedOwnersCount: number;
}

/**
 * Trims, deduplicates (case-insensitive), and drops hallucinated owners absent from transcript.
 */
export function sanitizeNotesOutput(
  raw: NotesOutput,
  fullTranscriptText: string,
): SanitizedNotesResult {
  const title = raw.title.trim();
  const summary = raw.summary.trim();

  const seenDecisions = new Set<string>();
  const decisions: string[] = [];
  for (const item of raw.decisions) {
    const trimmed = item.trim();
    if (!trimmed) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (seenDecisions.has(key)) {
      continue;
    }
    seenDecisions.add(key);
    decisions.push(trimmed);
    if (decisions.length >= 20) {
      break;
    }
  }

  let droppedOwnersCount = 0;
  const seenActions = new Set<string>();
  const actionItems: NotesOutput["actionItems"] = [];

  for (const item of raw.actionItems) {
    const text = item.text.trim();
    if (!text) {
      continue;
    }

    let owner: string | undefined;
    if (item.owner !== undefined) {
      const cleanedOwner = trimOuterPunctuation(item.owner);
      if (!cleanedOwner) {
        droppedOwnersCount += 1;
      } else if (ownerAppearsInTranscript(cleanedOwner, fullTranscriptText)) {
        owner = cleanedOwner;
      } else {
        droppedOwnersCount += 1;
      }
    }

    const dedupeKey = `${text.toLowerCase()}::${(owner ?? "").toLowerCase()}`;
    if (seenActions.has(dedupeKey)) {
      continue;
    }
    seenActions.add(dedupeKey);
    actionItems.push(owner ? { text, owner } : { text });
    if (actionItems.length >= 30) {
      break;
    }
  }

  return {
    notes: {
      title,
      summary,
      decisions,
      actionItems,
    },
    droppedOwnersCount,
  };
}

export interface NotesAttemptLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface GenerateNotesOptions {
  meetingId: string;
  segments: readonly MeetingSegment[];
  speakerNames?: SpeakerNameMap;
  llm: LlmProvider;
  notesLanguage?: NotesLanguage;
  attemptTimeoutMs?: number;
  chunkThresholdChars?: number;
  chunkTargetChars?: number;
  mergeMaxDecisions?: number;
  mergeMaxActionItems?: number;
  isCancelled?: () => boolean;
  registerAbort?: (controller: AbortController) => void;
  logger?: NotesAttemptLogger;
}

/**
 * Calls LlmProvider.generateJson with 1 retry and a per-attempt Promise.race + AbortController timeout.
 * Note: LlmProvider implementations that ignore AbortSignal may complete in the background after timeout,
 * in which case stale results are discarded by the caller's job token check.
 */
async function generateJsonWithRetry(args: {
  meetingId: string;
  stage: string;
  system: string;
  user: string;
  llm: LlmProvider;
  attemptTimeoutMs: number;
  isCancelled?: () => boolean;
  registerAbort?: (controller: AbortController) => void;
  logger?: NotesAttemptLogger;
}): Promise<NotesOutput> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (args.isCancelled?.()) {
      throw new NotesCancelledError();
    }

    const controller = new AbortController();
    args.registerAbort?.(controller);
    const startedAt = Date.now();

    let timer: NodeJS.Timeout | undefined;
    try {
      const llmPromise = args.llm
        .generateJson({
          system: args.system,
          user: args.user,
          schema: NotesOutputSchema,
          signal: controller.signal,
        })
        .then((res) => NotesOutputSchema.parse(res));

      // Prevent unhandled rejections if a timed-out provider call rejects later.
      void llmPromise.catch(() => {});

      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new NotesTimeoutError(args.attemptTimeoutMs));
        }, args.attemptTimeoutMs);
      });

      const result = await Promise.race([llmPromise, timeoutPromise]);
      if (args.isCancelled?.()) {
        throw new NotesCancelledError();
      }
      return result;
    } catch (err) {
      lastError = err;
      const errorClass = err instanceof Error ? err.name : "Error";
      args.logger?.warn(
        {
          meetingId: args.meetingId,
          stage: args.stage,
          attempt,
          durationMs: Date.now() - startedAt,
          errorClass,
        },
        "LLM notes generation attempt failed",
      );
      if (args.isCancelled?.()) {
        throw new NotesCancelledError();
      }
      if (err instanceof Error && (err as { terminal?: boolean }).terminal === true) {
        throw err;
      }
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error("LLM notes generation failed");
}

function countTotals(partials: readonly NotesOutput[]): { decisions: number; actionItems: number } {
  let decisions = 0;
  let actionItems = 0;
  for (const p of partials) {
    decisions += p.decisions.length;
    actionItems += p.actionItems.length;
  }
  return { decisions, actionItems };
}

/**
 * Generates validated, sanitized notes for a meeting's segments (single-shot or chunked + hierarchical merge).
 */
export async function generateMeetingNotes(
  options: GenerateNotesOptions,
): Promise<SanitizedNotesResult> {
  const attemptTimeoutMs = options.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
  const chunkThresholdChars = options.chunkThresholdChars ?? CHUNK_THRESHOLD_CHARS;
  const chunkTargetChars = options.chunkTargetChars ?? CHUNK_TARGET_CHARS;
  const mergeMaxDecisions = options.mergeMaxDecisions ?? MERGE_MAX_DECISIONS;
  const mergeMaxActionItems = options.mergeMaxActionItems ?? MERGE_MAX_ACTION_ITEMS;

  const fullTranscript = formatTranscriptLines(options.segments, options.speakerNames);
  const notesLanguage = options.notesLanguage ?? "en";

  let rawNotes: NotesOutput;

  if (fullTranscript.length <= chunkThresholdChars) {
    const prompt = buildTranscriptPrompts(fullTranscript, notesLanguage);
    rawNotes = await generateJsonWithRetry({
      meetingId: options.meetingId,
      stage: "single",
      system: prompt.system,
      user: prompt.user,
      llm: options.llm,
      attemptTimeoutMs,
      isCancelled: options.isCancelled,
      registerAbort: options.registerAbort,
      logger: options.logger,
    });
  } else {
    const chunks = chunkTranscriptSegments(
      options.segments,
      chunkTargetChars,
      options.speakerNames,
    );
    let partials: NotesOutput[] = [];

    for (let i = 0; i < chunks.length; i += 1) {
      const chunkPrompt = buildChunkPrompts(chunks[i]!, i, chunks.length, notesLanguage);
      const partial = await generateJsonWithRetry({
        meetingId: options.meetingId,
        stage: `chunk_${i + 1}`,
        system: chunkPrompt.system,
        user: chunkPrompt.user,
        llm: options.llm,
        attemptTimeoutMs,
        isCancelled: options.isCancelled,
        registerAbort: options.registerAbort,
        logger: options.logger,
      });
      partials.push(partial);
    }

    // Run hierarchical group merges if combined partials exceed the merge caps.
    let round = 0;
    while (partials.length > 1) {
      const totals = countTotals(partials);
      if (totals.decisions <= mergeMaxDecisions && totals.actionItems <= mergeMaxActionItems) {
        break;
      }

      round += 1;
      const nextPartials: NotesOutput[] = [];
      for (let i = 0; i < partials.length; i += HIERARCHICAL_MERGE_GROUP_SIZE) {
        const group = partials.slice(i, i + HIERARCHICAL_MERGE_GROUP_SIZE);
        if (group.length === 1) {
          nextPartials.push(group[0]!);
          continue;
        }
        const groupPrompt = buildMergePrompts(group, notesLanguage);
        const mergedGroup = await generateJsonWithRetry({
          meetingId: options.meetingId,
          stage: `hierarchical_merge_${round}_${i}`,
          system: groupPrompt.system,
          user: groupPrompt.user,
          llm: options.llm,
          attemptTimeoutMs,
          isCancelled: options.isCancelled,
          registerAbort: options.registerAbort,
          logger: options.logger,
        });
        nextPartials.push(mergedGroup);
      }
      partials = nextPartials;
    }

    if (partials.length === 1) {
      rawNotes = partials[0]!;
    } else {
      const mergePrompt = buildMergePrompts(partials, notesLanguage);
      rawNotes = await generateJsonWithRetry({
        meetingId: options.meetingId,
        stage: "final_merge",
        system: mergePrompt.system,
        user: mergePrompt.user,
        llm: options.llm,
        attemptTimeoutMs,
        isCancelled: options.isCancelled,
        registerAbort: options.registerAbort,
        logger: options.logger,
      });
    }
  }

  return sanitizeNotesOutput(rawNotes, fullTranscript);
}

export interface NotesJobManagerOptions {
  repo: MeetingRepository;
  getLlmProvider: (meeting: Pick<Meeting, "isDemo">) => LlmProvider;
  translationManager?: TranslationJobManager;
  ragIndexManager?: RagIndexManager;
  isDbOpen: () => boolean;
  logger?: NotesAttemptLogger;
  maxConcurrency?: number;
  attemptTimeoutMs?: number;
  chunkThresholdChars?: number;
  chunkTargetChars?: number;
  mergeMaxDecisions?: number;
  mergeMaxActionItems?: number;
}

/**
 * Bounded-concurrency background notes runner with per-meeting single-flight,
 * job-token staleness guards, and graceful shutdown.
 */
export class NotesJobManager {
  private readonly maxConcurrency: number;
  private readonly pendingQueue: Array<{
    meetingId: string;
    token: number;
    notesLanguage?: NotesLanguage;
  }> = [];
  private readonly activeJobs = new Map<string, Promise<void>>();
  private readonly activeTokens = new Map<string, number>();
  private readonly activeAborts = new Map<string, AbortController>();
  private nextToken = 1;
  private closing = false;

  constructor(private readonly options: NotesJobManagerOptions) {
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

  /**
   * Enqueues background notes generation for a meeting (at most one active/queued per meeting).
   */
  enqueue(meetingId: string, opts: { notesLanguage?: NotesLanguage } = {}): boolean {
    if (this.closing || !this.options.isDbOpen() || this.isRunning(meetingId)) {
      return false;
    }
    const token = this.nextToken++;
    this.activeTokens.set(meetingId, token);
    this.pendingQueue.push({ meetingId, token, notesLanguage: opts.notesLanguage });
    this.drainQueue();
    return true;
  }

  /**
   * Cancels any pending or active notes generation job for a meeting and invalidates its token
   * so in-flight work can never write after a meeting is deleted.
   */
  cancel(meetingId: string): void {
    this.activeTokens.delete(meetingId);
    for (let i = this.pendingQueue.length - 1; i >= 0; i -= 1) {
      if (this.pendingQueue[i]?.meetingId === meetingId) {
        this.pendingQueue.splice(i, 1);
      }
    }
    this.activeAborts.get(meetingId)?.abort();
  }

  /**
   * Stops accepting new jobs, aborts active LLM calls, and waits up to timeoutMs for completion.
   */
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
      const promise = this.runJob(next.meetingId, next.token, next.notesLanguage).finally(() => {
        this.activeJobs.delete(next.meetingId);
        this.activeAborts.delete(next.meetingId);
        this.drainQueue();
      });
      this.activeJobs.set(next.meetingId, promise);
    }
  }

  private async runJob(
    meetingId: string,
    token: number,
    requestedNotesLanguage?: NotesLanguage,
  ): Promise<void> {
    const isStale = () =>
      this.closing || !this.options.isDbOpen() || this.activeTokens.get(meetingId) !== token;

    if (isStale()) {
      return;
    }

    const startedAt = Date.now();

    try {
      const detail = this.options.repo.getMeeting(meetingId);
      if (!detail || isStale()) {
        return;
      }

      if (detail.segments.length === 0) {
        this.options.repo.setStatus(meetingId, "done");
        return;
      }

      const shouldAutoEnqueueTranslation =
        requestedNotesLanguage === undefined || detail.summary === null;

      const targetNotesLanguage = requestedNotesLanguage ?? detail.notesLanguage;
      const llm = this.options.getLlmProvider(detail);
      const result = await generateMeetingNotes({
        meetingId,
        segments: detail.segments,
        speakerNames: detail.speakerNames,
        llm,
        notesLanguage: targetNotesLanguage,
        attemptTimeoutMs: this.options.attemptTimeoutMs,
        chunkThresholdChars: this.options.chunkThresholdChars,
        chunkTargetChars: this.options.chunkTargetChars,
        mergeMaxDecisions: this.options.mergeMaxDecisions,
        mergeMaxActionItems: this.options.mergeMaxActionItems,
        isCancelled: isStale,
        registerAbort: (controller) => {
          this.activeAborts.set(meetingId, controller);
        },
        logger: this.options.logger,
      });

      if (isStale()) {
        return;
      }

      this.options.repo.setNotes(meetingId, {
        title: result.notes.title,
        summary: result.notes.summary,
        decisions: result.notes.decisions,
        actionItems: result.notes.actionItems,
        status: "done",
        notesLanguage: targetNotesLanguage,
      });

      this.options.ragIndexManager?.enqueue(meetingId);

      const afterNotes = this.options.repo.getMeeting(meetingId);
      if (afterNotes && !isStale() && this.options.translationManager) {
        if (
          afterNotes.language === "en" ||
          afterNotes.isDemo ||
          llm.name === "mock" ||
          afterNotes.segments.length === 0
        ) {
          if (afterNotes.translationStatus === null) {
            this.options.repo.setTranslationStatus(meetingId, "skipped");
          }
        } else if (afterNotes.translationStatus === null && shouldAutoEnqueueTranslation) {
          if (this.options.repo.setTranslationStatus(meetingId, "pending")) {
            this.options.translationManager.enqueue(meetingId);
          }
        }
      }

      this.options.logger?.info(
        {
          meetingId,
          provider: llm.name,
          durationMs: Date.now() - startedAt,
          decisionsCount: result.notes.decisions.length,
          actionItemsCount: result.notes.actionItems.length,
          droppedOwnersCount: result.droppedOwnersCount,
        },
        "Meeting notes generated",
      );
    } catch (err) {
      if (isStale() || err instanceof NotesCancelledError) {
        return;
      }

      const errorClass = err instanceof Error ? err.name : "Error";
      this.options.logger?.error(
        {
          meetingId,
          durationMs: Date.now() - startedAt,
          errorClass,
        },
        "Meeting notes generation failed",
      );

      if (!isStale()) {
        this.options.repo.recordNotesFailure(meetingId, errorClass);
      }
    }
  }
}
