import crypto from "node:crypto";
import {
  type BotCapabilitiesResponse,
  type BotProvider,
  type BotStatus,
  mapSpokenLanguageToProviderParams,
  SPOKEN_LANGUAGE_META,
  SPOKEN_LANGUAGES,
  type SpokenLanguage,
} from "@vinxa/shared";
import { z } from "zod";
import type { AuthoritativeBotSegment, UpsertParticipantInput } from "../db/repository.js";

export interface NormalizedBotParticipant {
  platformParticipantId: string;
  displayName: string | null;
  isHost: boolean;
}

export interface NormalizedBotUtterance {
  participant: NormalizedBotParticipant;
  text: string;
  startMs: number;
  endMs: number;
  providerEventKey: string;
}

export interface RemoteBotSnapshot {
  botId: string;
  status: BotStatus;
  subCode: string | null;
  transcriptStatus: "pending" | "processing" | "done" | "failed" | null;
  transcriptDownloadUrl: string | null;
  startedAt: string | null;
  endedAt: string | null;
}

export interface CreateRemoteBotInput {
  meetingId: string;
  meetingUrl: string;
  botName: string;
  language: SpokenLanguage;
  realtimeWebhookUrl: string | null;
  waitingRoomTimeoutSec: number;
  nooneJoinedTimeoutSec: number;
  inactivityTimeoutSec: number;
}

export interface CreateRemoteBotOutput {
  botId: string;
  status: BotStatus;
}

export interface MeetingBotProvider {
  readonly name: BotProvider;
  createBot(input: CreateRemoteBotInput): Promise<CreateRemoteBotOutput>;
  getBot(botId: string): Promise<RemoteBotSnapshot>;
  fetchFinalTranscript(downloadUrl: string): Promise<{
    participants: UpsertParticipantInput[];
    segments: AuthoritativeBotSegment[];
  }>;
  leaveBot(botId: string): Promise<void>;
  deleteBotMedia(botId: string): Promise<void>;
}

export const RecallParticipantSchema = z
  .object({
    id: z.union([z.number(), z.string()]).nullable().optional(),
    name: z.string().nullable().optional(),
    is_host: z.boolean().nullable().optional(),
    platform: z.string().nullable().optional(),
  })
  .passthrough();

export const RecallWordSchema = z
  .object({
    text: z.string(),
    start_timestamp: z
      .object({
        relative: z.number().nullable().optional(),
      })
      .passthrough()
      .optional(),
    end_timestamp: z
      .object({
        relative: z.number().nullable().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const RecallTranscriptEntrySchema = z
  .object({
    participant: RecallParticipantSchema.nullable().optional(),
    language_code: z.string().nullable().optional(),
    words: z.array(RecallWordSchema).default([]),
  })
  .passthrough();

export const RecallTranscriptDownloadSchema = z.array(RecallTranscriptEntrySchema);

/**
 * Normalizes a participant object from Recall without storing sensitive emails or platform internals.
 */
export function normalizeRecallParticipant(
  raw: z.infer<typeof RecallParticipantSchema> | null | undefined,
): NormalizedBotParticipant {
  const rawId = raw?.id;
  const platformParticipantId =
    rawId !== undefined && rawId !== null && String(rawId).trim().length > 0
      ? String(rawId).trim()
      : "__unknown__";
  const rawName = typeof raw?.name === "string" ? raw.name.trim() : "";
  const displayName = rawName.length > 0 ? rawName : null;
  return {
    platformParticipantId,
    displayName,
    isHost: raw?.is_host === true,
  };
}

/**
 * Generates a deterministic key for idempotent/deduplicated bot transcript segment storage.
 */
export function buildBotSegmentEventKey(
  platformParticipantId: string,
  startMs: number,
  endMs: number,
  text: string,
): string {
  const digest = crypto.createHash("sha256").update(text.trim()).digest("hex").slice(0, 12);
  return `${platformParticipantId}:${Math.max(0, Math.round(startMs))}:${Math.max(0, Math.round(endMs))}:${digest}`;
}

const PAUSE_SPLIT_MS = 1_500;
const MAX_UTTERANCE_MS = 15_000;
const MAX_UTTERANCE_CHARS = 380;

function joinWordsCleanly(words: readonly string[]): string {
  let out = "";
  for (const raw of words) {
    const token = raw.trim();
    if (!token) {
      continue;
    }
    if (!out) {
      out = token;
      continue;
    }
    if (/^[.,!?;:)\]}]/.test(token)) {
      out += token;
    } else {
      out += ` ${token}`;
    }
  }
  return out.trim();
}

/**
 * Converts Recall word-level participant entries into speaker-pure utterances without merging
 * different participants or shifting overlapping timestamps.
 */
export function normalizeRecallEntriesToSegments(
  entries: ReadonlyArray<z.infer<typeof RecallTranscriptEntrySchema>>,
): {
  participants: UpsertParticipantInput[];
  segments: AuthoritativeBotSegment[];
} {
  const participantMap = new Map<string, UpsertParticipantInput>();
  const segments: AuthoritativeBotSegment[] = [];

  for (const entry of entries) {
    const participant = normalizeRecallParticipant(entry.participant);
    if (!participantMap.has(participant.platformParticipantId)) {
      participantMap.set(participant.platformParticipantId, {
        platformParticipantId: participant.platformParticipantId,
        displayName: participant.displayName,
        isHost: participant.isHost,
      });
    } else if (participant.displayName) {
      const prev = participantMap.get(participant.platformParticipantId)!;
      if (!prev.displayName) {
        prev.displayName = participant.displayName;
      }
      prev.isHost = prev.isHost || participant.isHost;
    }

    const words = entry.words ?? [];
    if (words.length === 0) {
      continue;
    }

    let bucketWords: string[] = [];
    let bucketStartMs = 0;
    let bucketEndMs = 0;
    let prevEndMs = 0;

    const flushBucket = () => {
      const text = joinWordsCleanly(bucketWords);
      if (text.length > 0) {
        const startMs = Math.max(0, Math.round(bucketStartMs));
        const endMs = Math.max(startMs, Math.round(bucketEndMs));
        segments.push({
          platformParticipantId: participant.platformParticipantId,
          displayName: participant.displayName,
          isHost: participant.isHost,
          text,
          startMs,
          endMs,
          providerEventKey: buildBotSegmentEventKey(
            participant.platformParticipantId,
            startMs,
            endMs,
            text,
          ),
        });
      }
      bucketWords = [];
    };

    for (const w of words) {
      const wText = w.text.trim();
      if (!wText) {
        continue;
      }
      const wStartMs = Math.max(0, Math.round((w.start_timestamp?.relative ?? 0) * 1000));
      const wEndMs = Math.max(
        wStartMs,
        Math.round((w.end_timestamp?.relative ?? w.start_timestamp?.relative ?? 0) * 1000),
      );

      if (bucketWords.length === 0) {
        bucketStartMs = wStartMs;
        bucketEndMs = wEndMs;
        bucketWords.push(wText);
        prevEndMs = wEndMs;
        continue;
      }

      const gapMs = wStartMs - prevEndMs;
      const spanMs = wEndMs - bucketStartMs;
      const estChars = bucketWords.join(" ").length + wText.length + 1;

      if (gapMs > PAUSE_SPLIT_MS || spanMs > MAX_UTTERANCE_MS || estChars > MAX_UTTERANCE_CHARS) {
        flushBucket();
        bucketStartMs = wStartMs;
      }

      bucketWords.push(wText);
      bucketEndMs = Math.max(bucketEndMs, wEndMs);
      prevEndMs = Math.max(prevEndMs, wEndMs);
    }

    flushBucket();
  }

  return {
    participants: Array.from(participantMap.values()),
    segments,
  };
}

/**
 * Returns language capabilities for Google Meet Bot mode without silently degrading to mixed-audio diarization.
 */
export function getBotLanguageCapabilities(options: {
  botProvider: BotProvider;
  recallTranscriptionProvider: "recallai_streaming" | "deepgram_streaming";
  realtimeWebhooksEnabled: boolean;
  activeRealBotsCount: number;
}): BotCapabilitiesResponse {
  const maxActiveRealBots = 1;
  const spokenLanguages = SPOKEN_LANGUAGES.map((code) => {
    const meta = SPOKEN_LANGUAGE_META[code];
    if (options.botProvider === "mock") {
      return {
        code,
        label: meta.label,
        enabled: true,
        note: "Simulated bot playback (mock provider).",
      };
    }

    if (options.recallTranscriptionProvider === "recallai_streaming") {
      if (code === "en") {
        return {
          code,
          label: meta.label,
          enabled: true,
          note: "Recall low-latency streaming with separate participant stream attribution.",
        };
      }
      return {
        code,
        label: meta.label,
        enabled: false,
        reason:
          "Recall native low-latency streaming supports English only. Set RECALL_TRANSCRIPTION_PROVIDER=deepgram_streaming (with Deepgram credentials in Recall) to enable live Hindi or mixed streaming.",
      };
    }

    // deepgram_streaming
    const dgParams = mapSpokenLanguageToProviderParams(code, "deepgram");
    return {
      code,
      label: meta.label,
      enabled: true,
      note:
        code === "en"
          ? `Deepgram (${dgParams.model}) in Recall with separate participant streams.`
          : `Deepgram (${dgParams.model}, language=${dgParams.language}) in Recall. Live latency and Hindi/mixed accuracy require real call verification.`,
    };
  });

  const modeLabel =
    options.botProvider === "mock"
      ? "Simulated Bot (Offline Mock)"
      : options.realtimeWebhooksEnabled
        ? "Real Google Meet Bot (Live Webhook Mode)"
        : "Real Google Meet Bot (Post-Meeting Retrieval Only — no public webhook URL)";

  return {
    botProvider: options.botProvider,
    transcriptionProvider:
      options.botProvider === "mock" ? "mock" : options.recallTranscriptionProvider,
    realtimeWebhooksEnabled: options.botProvider === "recall" && options.realtimeWebhooksEnabled,
    modeLabel,
    activeRealBotsCount: options.activeRealBotsCount,
    maxActiveRealBots,
    spokenLanguages,
  };
}
