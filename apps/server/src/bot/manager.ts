import {
  type BotMediaDeletionStatus,
  type BotProvider,
  type BotStatus,
  type MeetingParticipant,
  type MeetingSegment,
  type NotesLanguage,
  parseSafeGoogleMeetUrl,
  type SpeakerNameMap,
  type SpokenLanguage,
} from "@vinxa/shared";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import type { MeetingRepository } from "../db/repository.js";
import type { NotesJobManager } from "../notes/pipeline.js";
import { MockBotProvider } from "./mock-bot.js";
import { RecallAmbiguousCreateError, RecallApiError } from "./recall-bot.js";
import {
  buildBotSegmentEventKey,
  type MeetingBotProvider,
  normalizeRecallEntriesToSegments,
  normalizeRecallParticipant,
  RecallParticipantSchema,
  RecallWordSchema,
} from "./types.js";

export const RecallWebhookEnvelopeSchema = z
  .object({
    event: z.string().min(1),
    data: z.record(z.string(), z.unknown()).default({}),
  })
  .passthrough();

export type RecallWebhookEnvelope = z.infer<typeof RecallWebhookEnvelopeSchema>;

const StatusSubPayloadSchema = z
  .object({
    data: z
      .object({
        code: z.string().optional(),
        sub_code: z.string().nullable().optional(),
        updated_at: z.string().optional(),
      })
      .passthrough()
      .optional(),
    status: z
      .object({
        code: z.string().optional(),
        sub_code: z.string().nullable().optional(),
      })
      .passthrough()
      .optional(),
    bot: z
      .object({
        id: z.string().min(1),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const TranscriptEventSubPayloadSchema = z
  .object({
    data: z
      .object({
        words: z.array(RecallWordSchema).default([]),
        participant: RecallParticipantSchema.nullable().optional(),
      })
      .passthrough()
      .optional(),
    bot: z
      .object({
        id: z.string().min(1),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const ParticipantEventSubPayloadSchema = z
  .object({
    data: z
      .object({
        participant: RecallParticipantSchema.nullable().optional(),
        timestamp: z
          .object({
            absolute: z.string().nullable().optional(),
            relative: z.number().nullable().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
    bot: z
      .object({
        id: z.string().min(1),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type BotLiveStreamEvent =
  | {
      type: "status";
      botStatus: BotStatus;
      botTranscriptStatus: string | null;
      botErrorCode: string | null;
      botMediaDeletionStatus: BotMediaDeletionStatus | null;
    }
  | {
      type: "participants";
      participants: MeetingParticipant[];
      speakerNames: SpeakerNameMap;
    }
  | {
      type: "partial";
      speakerKey: string;
      displayName: string;
      text: string;
      startMs: number;
    }
  | {
      type: "final";
      segment: MeetingSegment;
      speakerNames: SpeakerNameMap;
    };

export class BotLimitReachedError extends Error {
  constructor(message = "Maximum of 1 active real bot meeting allowed at a time") {
    super(message);
    this.name = "BotLimitReachedError";
  }
}

export class BotValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BotValidationError";
  }
}

export interface BotLifecycleManagerOptions {
  repo: MeetingRepository;
  notesManager: NotesJobManager;
  getRealBotProvider: () => MeetingBotProvider | null;
  mockBotProvider?: MockBotProvider;
  isDbOpen: () => boolean;
  logger?: Pick<FastifyBaseLogger, "info" | "warn" | "error">;
  botName?: string;
  realtimeWebhookUrl?: string | null;
  waitingRoomTimeoutSec?: number;
  nooneJoinedTimeoutSec?: number;
  inactivityTimeoutSec?: number;
  autoDeleteMedia?: boolean;
  maxRecordingMs?: number;
  pollIntervalMs?: number;
  mockStepDelayMs?: number;
  maxReconcileRetries?: number;
  reconcileRetryDelayMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Coordinates bot creation limits, live participant/transcript events, authoritative post-call
 * reconciliation, polling fallback, restart recovery, and Recall media cleanup.
 */
export class BotLifecycleManager {
  private readonly mockProvider: MockBotProvider;
  private readonly liveListeners = new Map<string, Set<(event: BotLiveStreamEvent) => void>>();
  private readonly cancelledMeetings = new Set<string>();
  private readonly reconcilingMeetings = new Set<string>();
  private readonly activeTasks = new Set<Promise<void>>();
  private readonly mockStopFlags = new Set<string>();
  private readonly maxRecordingMs: number;
  private readonly pollIntervalMs: number;
  private readonly mockStepDelayMs: number;
  private readonly maxReconcileRetries: number;
  private readonly reconcileRetryDelayMs: number;
  private pollTimer: NodeJS.Timeout | null = null;
  private pollInFlight = false;
  private closing = false;

  constructor(private readonly options: BotLifecycleManagerOptions) {
    this.mockProvider = options.mockBotProvider ?? new MockBotProvider();
    this.maxRecordingMs = options.maxRecordingMs ?? 120 * 60 * 1000;
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.mockStepDelayMs = options.mockStepDelayMs ?? 150;
    this.maxReconcileRetries = options.maxReconcileRetries ?? 3;
    this.reconcileRetryDelayMs = options.reconcileRetryDelayMs ?? 250;
  }

  startBackgroundPolling(): void {
    if (this.pollTimer || this.pollIntervalMs <= 0) {
      return;
    }
    this.pollTimer = setInterval(() => {
      if (this.closing || this.pollInFlight || !this.options.isDbOpen()) {
        return;
      }
      this.pollInFlight = true;
      void this.pollActiveBotsOnce().finally(() => {
        this.pollInFlight = false;
      });
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  subscribeLiveEvents(
    meetingId: string,
    listener: (event: BotLiveStreamEvent) => void,
  ): () => void {
    let set = this.liveListeners.get(meetingId);
    if (!set) {
      set = new Set();
      this.liveListeners.set(meetingId, set);
    }
    set.add(listener);
    return () => {
      const current = this.liveListeners.get(meetingId);
      if (!current) {
        return;
      }
      current.delete(listener);
      if (current.size === 0) {
        this.liveListeners.delete(meetingId);
      }
    };
  }

  private emitLiveEvent(meetingId: string, event: BotLiveStreamEvent): void {
    const listeners = this.liveListeners.get(meetingId);
    if (!listeners || listeners.size === 0) {
      return;
    }
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // Never allow listener errors to disrupt lifecycle processing.
      }
    }
  }

  private emitCurrentSnapshotStatus(meetingId: string): void {
    const info = this.options.repo.getInternalBotInfo(meetingId);
    if (!info || !info.botStatus) {
      return;
    }
    this.emitLiveEvent(meetingId, {
      type: "status",
      botStatus: info.botStatus,
      botTranscriptStatus: info.botTranscriptStatus,
      botErrorCode: null,
      botMediaDeletionStatus: info.botMediaDeletionStatus,
    });
  }

  private trackTask(task: Promise<void>): void {
    this.activeTasks.add(task);
    void task.finally(() => {
      this.activeTasks.delete(task);
    });
  }

  private resolveProviderForMeeting(
    botProvider: BotProvider | null,
    isDemo: boolean,
  ): MeetingBotProvider {
    if (isDemo || botProvider === "mock") {
      return this.mockProvider;
    }
    const real = this.options.getRealBotProvider();
    if (!real) {
      return this.mockProvider;
    }
    return real;
  }

  async startBotMeeting(input: {
    meetingUrl: string;
    language: SpokenLanguage;
    notesLanguage: NotesLanguage;
    folderId?: string | null;
    demo: boolean;
  }): Promise<{
    id: string;
    botStatus: BotStatus;
    botProvider: BotProvider;
    botRealtimeMode: boolean;
  }> {
    if (this.closing) {
      throw new BotValidationError("Server is shutting down");
    }

    const safeMeetUrl = parseSafeGoogleMeetUrl(input.meetingUrl);
    if (!safeMeetUrl) {
      throw new BotValidationError(
        "Enter a valid Google Meet link (https://meet.google.com/xxx-xxxx-xxx).",
      );
    }

    const realProvider = input.demo ? null : this.options.getRealBotProvider();
    const effectiveProvider: MeetingBotProvider = realProvider ?? this.mockProvider;
    const isMock = effectiveProvider.name === "mock" || input.demo;
    const realtimeMode = !isMock && Boolean(this.options.realtimeWebhookUrl);

    const reserved = this.options.repo.reserveBotMeeting({
      language: input.language,
      notesLanguage: input.notesLanguage,
      folderId: input.folderId ?? null,
      isDemo: input.demo,
      botProvider: effectiveProvider.name,
      botRealtimeMode: realtimeMode,
      maxActiveRealBots: 1,
    });

    if (reserved.outcome === "limit_reached") {
      throw new BotLimitReachedError(
        "An active Vinxa Bot meeting is already running. Wait for it to finish or remove it first.",
      );
    }

    const meetingId = reserved.meeting.id;

    let remote: { botId: string; status: BotStatus };
    try {
      remote = await effectiveProvider.createBot({
        meetingId,
        meetingUrl: safeMeetUrl,
        botName: this.options.botName ?? "Vinxa Bot",
        language: input.language,
        realtimeWebhookUrl: realtimeMode ? (this.options.realtimeWebhookUrl ?? null) : null,
        waitingRoomTimeoutSec: Math.max(30, this.options.waitingRoomTimeoutSec ?? 600),
        nooneJoinedTimeoutSec: Math.max(30, this.options.nooneJoinedTimeoutSec ?? 300),
        inactivityTimeoutSec: Math.max(10, this.options.inactivityTimeoutSec ?? 600),
      });
    } catch (err) {
      const errorCode =
        err instanceof RecallAmbiguousCreateError
          ? "create_ambiguous"
          : err instanceof RecallApiError && err.code
            ? err.code
            : "create_failed";
      this.options.repo.markBotCreateFailure(meetingId, errorCode);
      this.options.logger?.error(
        { meetingId, botProvider: effectiveProvider.name, errorCode },
        "Bot dispatch failed without retrying create",
      );
      throw err;
    }

    let attached = false;
    try {
      attached = this.options.repo.attachRemoteBotId(meetingId, remote.botId, remote.status);
    } catch {
      attached = false;
    }

    if (!attached || this.cancelledMeetings.has(meetingId)) {
      // Local persistence failed or meeting deleted mid-create: attempt safe remote cleanup.
      void effectiveProvider.leaveBot(remote.botId).catch(() => {});
      void effectiveProvider.deleteBotMedia(remote.botId).catch(() => {});
      throw new BotValidationError("Failed to bind meeting state after creating remote bot");
    }

    this.options.logger?.info(
      {
        meetingId,
        botProvider: effectiveProvider.name,
        realtimeMode,
        language: input.language,
      },
      "Meeting bot created",
    );

    if (effectiveProvider.name === "mock") {
      this.trackTask(this.runMockBotLifecycle(meetingId, remote.botId));
    }

    return {
      id: meetingId,
      botStatus: remote.status,
      botProvider: effectiveProvider.name,
      botRealtimeMode: realtimeMode,
    };
  }

  private async runMockBotLifecycle(meetingId: string, botId: string): Promise<void> {
    const isStopped = () =>
      this.closing ||
      !this.options.isDbOpen() ||
      this.cancelledMeetings.has(meetingId) ||
      this.mockStopFlags.has(meetingId);

    const script = this.mockProvider.getMockBotScript(botId);

    const waitStep = async () => {
      if (this.mockStepDelayMs > 0) {
        await sleep(this.mockStepDelayMs);
      }
    };

    try {
      await waitStep();
      if (isStopped()) {
        return;
      }

      this.options.repo.updateBotStatus(meetingId, { botStatus: "in_waiting_room" });
      this.emitLiveEvent(meetingId, {
        type: "status",
        botStatus: "in_waiting_room",
        botTranscriptStatus: "pending",
        botErrorCode: null,
        botMediaDeletionStatus: "not_applicable",
      });

      await waitStep();
      if (isStopped()) {
        return;
      }

      this.options.repo.updateBotStatus(meetingId, { botStatus: "recording" });
      this.emitLiveEvent(meetingId, {
        type: "status",
        botStatus: "recording",
        botTranscriptStatus: "pending",
        botErrorCode: null,
        botMediaDeletionStatus: "not_applicable",
      });

      for (const item of script) {
        await waitStep();
        if (this.closing || !this.options.isDbOpen() || this.cancelledMeetings.has(meetingId)) {
          return;
        }
        if (this.mockStopFlags.has(meetingId)) {
          break;
        }

        const participant = this.options.repo.upsertBotParticipant(meetingId, {
          platformParticipantId: item.platformParticipantId,
          displayName: item.displayName,
          isHost: item.isHost,
          joinedAt: new Date().toISOString(),
          clearLeftAt: true,
        });

        const detailAfterJoin = this.options.repo.getMeeting(meetingId);
        if (participant && detailAfterJoin) {
          this.emitLiveEvent(meetingId, {
            type: "participants",
            participants: detailAfterJoin.participants,
            speakerNames: detailAfterJoin.speakerNames,
          });
          this.emitLiveEvent(meetingId, {
            type: "partial",
            speakerKey: participant.speakerKey,
            displayName:
              detailAfterJoin.speakerNames[participant.speakerKey] ?? participant.speakerKey,
            text: item.text.split(" ").slice(0, 4).join(" "),
            startMs: item.startMs,
          });
        }

        await waitStep();
        if (this.closing || !this.options.isDbOpen() || this.cancelledMeetings.has(meetingId)) {
          return;
        }
        if (this.mockStopFlags.has(meetingId)) {
          break;
        }

        const seg = this.options.repo.appendBotTranscriptSegment({
          meetingId,
          platformParticipantId: item.platformParticipantId,
          displayName: item.displayName,
          isHost: item.isHost,
          text: item.text,
          startMs: item.startMs,
          endMs: item.endMs,
          providerEventKey: `mock:${item.platformParticipantId}:${item.startMs}:${item.endMs}`,
        });

        const detailAfterFinal = this.options.repo.getMeeting(meetingId);
        if (seg && detailAfterFinal) {
          this.emitLiveEvent(meetingId, {
            type: "final",
            segment: seg,
            speakerNames: detailAfterFinal.speakerNames,
          });
        }
      }

      if (this.closing || !this.options.isDbOpen() || this.cancelledMeetings.has(meetingId)) {
        return;
      }

      this.options.repo.updateBotStatus(meetingId, { botStatus: "call_ended" });
      this.emitCurrentSnapshotStatus(meetingId);
      await waitStep();
      if (this.closing || !this.options.isDbOpen() || this.cancelledMeetings.has(meetingId)) {
        return;
      }

      this.options.repo.updateBotStatus(meetingId, {
        botStatus: "transcript_processing",
        botTranscriptStatus: "processing",
      });
      this.emitCurrentSnapshotStatus(meetingId);
      await waitStep();
      if (this.closing || !this.options.isDbOpen() || this.cancelledMeetings.has(meetingId)) {
        return;
      }

      const transcript = await this.mockProvider.fetchFinalTranscript(`mock://transcript/${botId}`);
      const detailNow = this.options.repo.getMeeting(meetingId);
      const maxEnd = transcript.segments.reduce((acc, s) => Math.max(acc, s.endMs), 0);
      const result = this.options.repo.reconcileBotFinalTranscript({
        meetingId,
        participants: transcript.participants,
        authoritativeSegments: this.mockStopFlags.has(meetingId)
          ? transcript.segments.slice(0, detailNow?.segments.length ?? transcript.segments.length)
          : transcript.segments,
        durationMs: maxEnd,
        endedAt: new Date().toISOString(),
        incomplete: false,
      });

      this.emitCurrentSnapshotStatus(meetingId);
      if (result.outcome === "reconciled" && result.shouldEnqueueNotes) {
        this.options.notesManager.enqueue(meetingId);
      }
    } catch (err) {
      const errorClass = err instanceof Error ? err.name : "Error";
      this.options.logger?.error({ meetingId, errorClass }, "Mock bot lifecycle failed");
    }
  }

  /**
   * Queues a verified, parsed Recall webhook event for asynchronous processing outside
   * the HTTP webhook response path. Returns false if the eventId was already durably seen.
   */
  ingestVerifiedWebhook(eventId: string, envelope: RecallWebhookEnvelope): { duplicate: boolean } {
    const botId =
      typeof (envelope.data as { bot?: { id?: unknown } })?.bot?.id === "string"
        ? (envelope.data as { bot: { id: string } }).bot.id
        : null;

    const inserted = this.options.repo.recordWebhookEventIfNew(eventId, botId, envelope.event);
    if (!inserted) {
      return { duplicate: true };
    }

    this.trackTask(this.processWebhookEvent(envelope, botId));
    return { duplicate: false };
  }

  private async processWebhookEvent(
    envelope: RecallWebhookEnvelope,
    botId: string | null,
  ): Promise<void> {
    if (this.closing || !this.options.isDbOpen() || !botId) {
      return;
    }

    const meetingId = this.options.repo.getMeetingIdByBotId(botId);
    if (!meetingId || this.cancelledMeetings.has(meetingId)) {
      return;
    }

    const eventName = envelope.event;

    if (
      eventName === "bot.joining_call" ||
      eventName === "bot.in_waiting_room" ||
      eventName === "bot.in_call_not_recording" ||
      eventName === "bot.in_call_recording" ||
      eventName === "bot.call_ended" ||
      eventName === "bot.fatal" ||
      eventName === "bot.done" ||
      eventName === "bot.status_change"
    ) {
      const parsed = StatusSubPayloadSchema.safeParse(envelope.data);
      const subData = parsed.success ? (parsed.data.data ?? parsed.data.status) : undefined;
      const code = subData?.code ?? eventName.replace(/^bot\./, "");
      const subCode = subData?.sub_code ?? null;

      await this.handleBotStatusEvent(meetingId, code, subCode);
      return;
    }

    if (eventName === "transcript.processing") {
      this.options.repo.updateBotStatus(meetingId, {
        botStatus: "transcript_processing",
        botTranscriptStatus: "processing",
      });
      this.emitCurrentSnapshotStatus(meetingId);
      return;
    }

    if (eventName === "transcript.done") {
      await this.reconcileFromRemoteBot(meetingId);
      return;
    }

    if (eventName === "transcript.failed") {
      const parsed = StatusSubPayloadSchema.safeParse(envelope.data);
      const subCode = parsed.success
        ? (parsed.data.data?.sub_code ?? "transcript_failed")
        : "transcript_failed";
      await this.finalizeIncompleteBotTranscript(meetingId, subCode);
      return;
    }

    if (
      eventName === "participant_events.join" ||
      eventName === "participant_events.leave" ||
      eventName === "participant_events.update"
    ) {
      const parsed = ParticipantEventSubPayloadSchema.safeParse(envelope.data);
      if (!parsed.success || !parsed.data.data?.participant) {
        return;
      }
      const p = normalizeRecallParticipant(parsed.data.data.participant);
      const tsIso = parsed.data.data.timestamp?.absolute ?? new Date().toISOString();
      const updated = this.options.repo.upsertBotParticipant(meetingId, {
        platformParticipantId: p.platformParticipantId,
        displayName: p.displayName,
        isHost: p.isHost,
        ...(eventName === "participant_events.join"
          ? { joinedAt: tsIso, clearLeftAt: true }
          : eventName === "participant_events.leave"
            ? { leftAt: tsIso }
            : {}),
      });
      const detail = this.options.repo.getMeeting(meetingId);
      if (updated && detail) {
        this.emitLiveEvent(meetingId, {
          type: "participants",
          participants: detail.participants,
          speakerNames: detail.speakerNames,
        });
      }
      return;
    }

    if (eventName === "transcript.partial_data" || eventName === "transcript.data") {
      const parsed = TranscriptEventSubPayloadSchema.safeParse(envelope.data);
      if (!parsed.success || !parsed.data.data) {
        return;
      }
      const words = parsed.data.data.words ?? [];
      if (words.length === 0) {
        return;
      }

      if (eventName === "transcript.partial_data") {
        const p = normalizeRecallParticipant(parsed.data.data.participant);
        const partialText = words
          .map((w) => w.text.trim())
          .filter(Boolean)
          .join(" ")
          .trim();
        if (!partialText) {
          return;
        }
        const upserted = this.options.repo.upsertBotParticipant(meetingId, {
          platformParticipantId: p.platformParticipantId,
          displayName: p.displayName,
          isHost: p.isHost,
        });
        const detail = this.options.repo.getMeeting(meetingId);
        const firstStart = Math.max(
          0,
          Math.round((words[0]?.start_timestamp?.relative ?? 0) * 1000),
        );
        if (upserted) {
          const resolvedName =
            detail?.speakerNames[upserted.speakerKey] ??
            p.displayName ??
            `Unidentified (${upserted.speakerKey})`;
          this.emitLiveEvent(meetingId, {
            type: "partial",
            speakerKey: upserted.speakerKey,
            displayName: resolvedName,
            text: partialText,
            startMs: firstStart,
          });
        }
        return;
      }

      // transcript.data (final live utterance): split/normalize safely & persist idempotently.
      const normalized = normalizeRecallEntriesToSegments([
        {
          participant: parsed.data.data.participant ?? null,
          words,
        },
      ]);
      for (const segInput of normalized.segments) {
        const providerEventKey = buildBotSegmentEventKey(
          segInput.platformParticipantId ?? "__unknown__",
          segInput.startMs,
          segInput.endMs,
          segInput.text,
        );
        const saved = this.options.repo.appendBotTranscriptSegment({
          meetingId,
          platformParticipantId: segInput.platformParticipantId,
          displayName: segInput.displayName,
          isHost: segInput.isHost,
          text: segInput.text,
          startMs: segInput.startMs,
          endMs: segInput.endMs,
          providerEventKey,
        });
        const detail = this.options.repo.getMeeting(meetingId);
        if (saved && detail) {
          this.emitLiveEvent(meetingId, {
            type: "final",
            segment: saved,
            speakerNames: detail.speakerNames,
          });
        }
      }
    }
  }

  private async handleBotStatusEvent(
    meetingId: string,
    code: string,
    subCode: string | null,
  ): Promise<void> {
    if (this.cancelledMeetings.has(meetingId) || !this.options.isDbOpen()) {
      return;
    }

    switch (code) {
      case "joining_call":
      case "joining":
        this.options.repo.updateBotStatus(meetingId, { botStatus: "joining" });
        this.emitCurrentSnapshotStatus(meetingId);
        return;
      case "in_waiting_room":
        this.options.repo.updateBotStatus(meetingId, { botStatus: "in_waiting_room" });
        this.emitCurrentSnapshotStatus(meetingId);
        return;
      case "in_call_not_recording":
        this.options.repo.updateBotStatus(meetingId, { botStatus: "in_call_not_recording" });
        this.emitCurrentSnapshotStatus(meetingId);
        return;
      case "in_call_recording":
      case "recording":
        this.options.repo.updateBotStatus(meetingId, { botStatus: "recording" });
        this.emitCurrentSnapshotStatus(meetingId);
        return;
      case "call_ended":
        // Explicit rule: NEVER enqueue notes immediately on call_ended; wait for transcript completion.
        this.options.repo.updateBotStatus(meetingId, {
          botStatus: "call_ended",
          botErrorCode: subCode,
          endedAt: new Date().toISOString(),
        });
        this.emitCurrentSnapshotStatus(meetingId);
        return;
      case "recording_done":
      case "transcript_processing":
        this.options.repo.updateBotStatus(meetingId, {
          botStatus: "transcript_processing",
          botTranscriptStatus: "processing",
        });
        this.emitCurrentSnapshotStatus(meetingId);
        return;
      case "done":
        await this.reconcileFromRemoteBot(meetingId);
        return;
      case "fatal":
      case "failed": {
        const info = this.options.repo.getInternalBotInfo(meetingId);
        const detail = this.options.repo.getMeeting(meetingId);
        if (detail && detail.segments.length > 0) {
          await this.finalizeIncompleteBotTranscript(meetingId, subCode ?? "bot_fatal");
        } else {
          this.options.repo.markBotCreateFailure(meetingId, subCode ?? "bot_fatal");
          if (
            info?.botId &&
            info.botProvider === "recall" &&
            (this.options.autoDeleteMedia ?? true)
          ) {
            await this.attemptMediaDeletion(
              meetingId,
              info.botId,
              this.resolveProviderForMeeting(info.botProvider, info.isDemo),
            );
          }
          this.emitLiveEvent(meetingId, {
            type: "status",
            botStatus: "failed",
            botTranscriptStatus: "failed",
            botErrorCode: subCode ?? "bot_fatal",
            botMediaDeletionStatus: info?.botMediaDeletionStatus ?? null,
          });
        }
        return;
      }
    }
  }

  /**
   * Reconciles authoritative final transcript from provider with bounded retries and single-flight guard.
   */
  async reconcileFromRemoteBot(meetingId: string): Promise<void> {
    if (
      this.reconcilingMeetings.has(meetingId) ||
      this.cancelledMeetings.has(meetingId) ||
      !this.options.isDbOpen()
    ) {
      return;
    }

    const info = this.options.repo.getInternalBotInfo(meetingId);
    if (!info || !info.botId || info.botStatus === "done" || info.botStatus === "failed") {
      return;
    }

    const provider = this.resolveProviderForMeeting(info.botProvider, info.isDemo);
    this.reconcilingMeetings.add(meetingId);

    try {
      this.options.repo.updateBotStatus(meetingId, {
        botStatus: "transcript_processing",
        botTranscriptStatus: "processing",
      });
      this.emitCurrentSnapshotStatus(meetingId);

      let downloadUrl: string | null = null;
      let transcriptFailedSubCode: string | null = null;
      let lastTranscriptStatus: "pending" | "processing" | "done" | "failed" | null = null;
      let lastRemoteStatus: BotStatus | null = null;
      let remoteEndedAt: string | null = null;
      let remoteStartedAt: string | null = null;

      for (let attempt = 1; attempt <= this.maxReconcileRetries; attempt += 1) {
        if (this.cancelledMeetings.has(meetingId) || !this.options.isDbOpen() || this.closing) {
          return;
        }
        try {
          const snapshot = await provider.getBot(info.botId);
          remoteStartedAt = snapshot.startedAt;
          remoteEndedAt = snapshot.endedAt;
          lastRemoteStatus = snapshot.status;
          lastTranscriptStatus = snapshot.transcriptStatus;

          if (snapshot.status === "failed") {
            transcriptFailedSubCode = snapshot.subCode ?? "bot_fatal";
            break;
          }
          if (snapshot.transcriptStatus === "failed") {
            transcriptFailedSubCode = snapshot.subCode ?? "transcript_failed";
            break;
          }
          if (snapshot.transcriptStatus === "done" && snapshot.transcriptDownloadUrl) {
            downloadUrl = snapshot.transcriptDownloadUrl;
            break;
          }
          // Artifact still processing on Recall
        } catch {
          // Transient getBot error; retry within bounded attempts.
        }
        if (attempt < this.maxReconcileRetries && this.reconcileRetryDelayMs > 0) {
          await sleep(this.reconcileRetryDelayMs);
        }
      }

      if (this.cancelledMeetings.has(meetingId) || !this.options.isDbOpen() || this.closing) {
        return;
      }

      if (!downloadUrl) {
        if (transcriptFailedSubCode) {
          await this.finalizeIncompleteBotTranscript(meetingId, transcriptFailedSubCode);
        } else if (lastTranscriptStatus === "processing") {
          // Still processing on provider; keep transcript_processing for transcript.done or next poll.
          return;
        } else if (lastRemoteStatus === "done" && lastTranscriptStatus === null) {
          const existingDetail = this.options.repo.getMeeting(meetingId);
          await this.finalizeIncompleteBotTranscript(
            meetingId,
            existingDetail && existingDetail.segments.length > 0
              ? "transcript_unavailable"
              : "no_speech_recorded",
          );
        } else {
          const current = this.options.repo.getInternalBotInfo(meetingId);
          if (
            current &&
            (current.botStatus === "call_ended" || current.botStatus === "transcript_processing")
          ) {
            return;
          }
          await this.finalizeIncompleteBotTranscript(meetingId, "transcript_unavailable");
        }
        return;
      }

      let downloaded: {
        participants: Awaited<
          ReturnType<MeetingBotProvider["fetchFinalTranscript"]>
        >["participants"];
        segments: Awaited<ReturnType<MeetingBotProvider["fetchFinalTranscript"]>>["segments"];
      } | null = null;
      for (let attempt = 1; attempt <= this.maxReconcileRetries; attempt += 1) {
        if (this.cancelledMeetings.has(meetingId) || !this.options.isDbOpen() || this.closing) {
          return;
        }
        try {
          downloaded = await provider.fetchFinalTranscript(downloadUrl);
          break;
        } catch {
          if (attempt < this.maxReconcileRetries && this.reconcileRetryDelayMs > 0) {
            await sleep(this.reconcileRetryDelayMs);
          }
        }
      }

      if (!downloaded) {
        await this.finalizeIncompleteBotTranscript(meetingId, "transcript_download_failed");
        return;
      }

      const maxSegEndMs = downloaded.segments.reduce((acc, s) => Math.max(acc, s.endMs), 0);
      const startMs = Date.parse(remoteStartedAt ?? info.startedAt);
      const endMs = remoteEndedAt ? Date.parse(remoteEndedAt) : Date.now();
      const durationMs =
        maxSegEndMs > 0
          ? maxSegEndMs
          : Number.isFinite(startMs) && Number.isFinite(endMs)
            ? Math.max(0, endMs - startMs)
            : 0;

      const reconciled = this.options.repo.reconcileBotFinalTranscript({
        meetingId,
        participants: downloaded.participants,
        authoritativeSegments: downloaded.segments,
        durationMs,
        endedAt: remoteEndedAt ?? new Date().toISOString(),
        incomplete: false,
      });

      this.emitCurrentSnapshotStatus(meetingId);
      if (reconciled.outcome === "reconciled" && reconciled.shouldEnqueueNotes) {
        this.options.notesManager.enqueue(meetingId);
      }

      if (this.options.autoDeleteMedia ?? true) {
        await this.attemptMediaDeletion(meetingId, info.botId, provider);
      }
    } finally {
      this.reconcilingMeetings.delete(meetingId);
    }
  }

  private async finalizeIncompleteBotTranscript(
    meetingId: string,
    errorCode: string,
  ): Promise<void> {
    if (this.cancelledMeetings.has(meetingId) || !this.options.isDbOpen()) {
      return;
    }
    const detail = this.options.repo.getMeeting(meetingId);
    if (!detail || detail.botStatus === "done" || detail.botStatus === "failed") {
      return;
    }

    const maxSegEndMs = detail.segments.reduce((acc, s) => Math.max(acc, s.endMs), 0);
    const result = this.options.repo.reconcileBotFinalTranscript({
      meetingId,
      durationMs: maxSegEndMs,
      endedAt: detail.endedAt ?? new Date().toISOString(),
      incomplete: true,
      errorCode,
    });

    this.emitCurrentSnapshotStatus(meetingId);
    if (result.outcome === "reconciled" && result.shouldEnqueueNotes) {
      this.options.notesManager.enqueue(meetingId);
    }

    const info = this.options.repo.getInternalBotInfo(meetingId);
    if (info?.botId && info.botProvider === "recall" && (this.options.autoDeleteMedia ?? true)) {
      await this.attemptMediaDeletion(
        meetingId,
        info.botId,
        this.resolveProviderForMeeting(info.botProvider, info.isDemo),
      );
    }
  }

  async attemptMediaDeletion(
    meetingId: string,
    botId: string,
    provider: MeetingBotProvider,
  ): Promise<boolean> {
    try {
      await provider.deleteBotMedia(botId);
      if (this.options.isDbOpen() && !this.cancelledMeetings.has(meetingId)) {
        this.options.repo.setBotMediaDeletionStatus(meetingId, "deleted");
        this.emitCurrentSnapshotStatus(meetingId);
      }
      return true;
    } catch (err) {
      const errorClass = err instanceof Error ? err.name : "Error";
      this.options.logger?.warn({ meetingId, errorClass }, "Failed to delete provider bot media");
      if (this.options.isDbOpen() && !this.cancelledMeetings.has(meetingId)) {
        this.options.repo.setBotMediaDeletionStatus(meetingId, "failed");
        this.emitCurrentSnapshotStatus(meetingId);
      }
      return false;
    }
  }

  async leaveBotMeeting(meetingId: string): Promise<{
    found: boolean;
    botStatus: BotStatus | null;
  }> {
    const info = this.options.repo.getInternalBotInfo(meetingId);
    if (!info) {
      return { found: false, botStatus: null };
    }
    if (info.botStatus === "done" || info.botStatus === "failed") {
      return { found: true, botStatus: info.botStatus };
    }

    if (info.botProvider === "mock" || info.isDemo) {
      this.mockStopFlags.add(meetingId);
      if (info.botId) {
        await this.mockProvider.leaveBot(info.botId);
      }
      return { found: true, botStatus: info.botStatus ?? "call_ended" };
    }

    if (info.botId) {
      const provider = this.resolveProviderForMeeting(info.botProvider, info.isDemo);
      await provider.leaveBot(info.botId);
      this.options.repo.updateBotStatus(meetingId, {
        botStatus: "call_ended",
        endedAt: new Date().toISOString(),
      });
      this.emitCurrentSnapshotStatus(meetingId);
    }
    return { found: true, botStatus: "call_ended" };
  }

  async retryMediaDeletion(meetingId: string): Promise<{
    found: boolean;
    status: BotMediaDeletionStatus | null;
  }> {
    const info = this.options.repo.getInternalBotInfo(meetingId);
    if (!info) {
      return { found: false, status: null };
    }
    if (!info.botId || info.botProvider !== "recall") {
      return { found: true, status: info.botMediaDeletionStatus };
    }
    const provider = this.resolveProviderForMeeting(info.botProvider, info.isDemo);
    const ok = await this.attemptMediaDeletion(meetingId, info.botId, provider);
    return { found: true, status: ok ? "deleted" : "failed" };
  }

  async cancelAndCleanupForDelete(meetingId: string): Promise<void> {
    this.cancelledMeetings.add(meetingId);
    this.mockStopFlags.add(meetingId);
    const info = this.options.repo.getInternalBotInfo(meetingId);
    if (!info?.botId || info.botProvider === "mock" || info.isDemo) {
      return;
    }
    const provider = this.resolveProviderForMeeting(info.botProvider, info.isDemo);
    try {
      await provider.leaveBot(info.botId);
    } catch {
      // Best-effort remote leave before deleting local row.
    }
    try {
      await provider.deleteBotMedia(info.botId);
    } catch (err) {
      const errorClass = err instanceof Error ? err.name : "Error";
      this.options.logger?.warn(
        { meetingId, errorClass },
        "Best-effort Recall media deletion on meeting hard-delete failed",
      );
    }
  }

  async reconcileOnStartup(meetingIds: readonly string[]): Promise<void> {
    for (const meetingId of meetingIds) {
      await this.pollSingleBotMeeting(meetingId);
    }
  }

  async pollActiveBotsOnce(): Promise<void> {
    if (!this.options.isDbOpen() || this.closing) {
      return;
    }

    // Retry prior pending/failed media cleanups before polling new completions so a failure
    // wait at least one poll interval before retrying.
    if (this.options.autoDeleteMedia ?? true) {
      const pendingDelete = this.options.repo.listPendingMediaDeletionMeetings();
      for (const info of pendingDelete) {
        if (this.closing || !this.options.isDbOpen() || !info.botId) {
          return;
        }
        const provider = this.resolveProviderForMeeting(info.botProvider, info.isDemo);
        await this.attemptMediaDeletion(info.id, info.botId, provider);
      }
    }

    const active = this.options.repo.listActiveBotMeetings();
    for (const info of active) {
      if (this.closing || !this.options.isDbOpen()) {
        return;
      }
      if (info.botProvider === "recall" && info.botId) {
        await this.pollSingleBotMeeting(info.id);
      }
    }
  }

  private async pollSingleBotMeeting(meetingId: string): Promise<void> {
    if (this.cancelledMeetings.has(meetingId) || !this.options.isDbOpen() || this.closing) {
      return;
    }
    const info = this.options.repo.getInternalBotInfo(meetingId);
    if (!info || !info.botId || info.botProvider !== "recall") {
      return;
    }
    if (info.botStatus === "done" || info.botStatus === "failed") {
      return;
    }

    const startedAtMs = Date.parse(info.startedAt);
    if (
      (info.botStatus === "recording" || info.botStatus === "in_call_not_recording") &&
      Number.isFinite(startedAtMs) &&
      Date.now() - startedAtMs > this.maxRecordingMs
    ) {
      await this.leaveBotMeeting(meetingId).catch(() => {});
      return;
    }

    const provider = this.resolveProviderForMeeting(info.botProvider, info.isDemo);
    let snapshot;
    try {
      snapshot = await provider.getBot(info.botId);
    } catch {
      return;
    }

    if (snapshot.status === "done" || snapshot.transcriptStatus === "done") {
      await this.reconcileFromRemoteBot(meetingId);
      return;
    }

    if (snapshot.status === "failed" || snapshot.transcriptStatus === "failed") {
      await this.handleBotStatusEvent(
        meetingId,
        snapshot.status === "failed" ? "fatal" : "call_ended",
        snapshot.subCode,
      );
      if (snapshot.transcriptStatus === "failed") {
        await this.finalizeIncompleteBotTranscript(
          meetingId,
          snapshot.subCode ?? "transcript_failed",
        );
      }
      return;
    }

    if (snapshot.status !== info.botStatus) {
      this.options.repo.updateBotStatus(meetingId, {
        botStatus: snapshot.status,
        botErrorCode: snapshot.subCode,
      });
      this.emitCurrentSnapshotStatus(meetingId);
    }
  }

  async shutdown(timeoutMs = 5_000): Promise<void> {
    this.closing = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.activeTasks.size > 0) {
      await Promise.race([Promise.allSettled(Array.from(this.activeTasks)), sleep(timeoutMs)]);
    }
  }
}
