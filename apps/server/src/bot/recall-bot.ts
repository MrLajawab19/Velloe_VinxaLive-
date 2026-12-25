import { mapSpokenLanguageToProviderParams, type BotStatus } from "@vinxa/shared";
import { z } from "zod";
import type { FetchLike } from "../providers/llm-http.js";
import {
  type CreateRemoteBotInput,
  type CreateRemoteBotOutput,
  type MeetingBotProvider,
  normalizeRecallEntriesToSegments,
  RecallTranscriptDownloadSchema,
  type RemoteBotSnapshot,
} from "./types.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024; // 25 MiB cap on final transcript download

export class RecallApiError extends Error {
  constructor(
    message: string,
    readonly httpStatus?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "RecallApiError";
  }
}

export class RecallAmbiguousCreateError extends RecallApiError {
  constructor(message: string, httpStatus?: number) {
    super(message, httpStatus, "create_ambiguous");
    this.name = "RecallAmbiguousCreateError";
  }
}

export function scrubRecallSecrets(raw: string, apiKey?: string): string {
  let out = raw;
  if (apiKey && apiKey.length > 0) {
    out = out.split(apiKey).join("[REDACTED]");
  }
  return out.replace(/(Token|Bearer)\s+[A-Za-z0-9._-]{8,}/gi, "$1 [REDACTED]");
}

function isDisallowedIpOrHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !lower ||
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal")
  ) {
    return true;
  }

  // IPv4 literal check
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map((n) => Number.parseInt(n, 10));
    if (octets.some((o) => o < 0 || o > 255)) {
      return true;
    }
    const [a, b] = octets as [number, number, number, number];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
    return false;
  }

  // IPv6 literal check (block loopback, link-local, unique-local, mapped v4)
  if (lower.includes(":")) {
    if (
      lower === "::" ||
      lower === "::1" ||
      lower.startsWith("fe80:") ||
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("::ffff:")
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Validates that a provider-supplied presigned URL uses strict HTTPS against a public host.
 */
export function validateSafePresignedDownloadUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new RecallApiError("Invalid presigned download URL format");
  }
  if (parsed.protocol !== "https:") {
    throw new RecallApiError("Presigned download URL must use https:");
  }
  if (parsed.username || parsed.password) {
    throw new RecallApiError("Presigned download URL must not include credentials");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new RecallApiError("Presigned download URL must use standard HTTPS port");
  }
  if (isDisallowedIpOrHost(parsed.hostname)) {
    throw new RecallApiError("Refusing presigned download URL targeting internal/private network");
  }
  return parsed;
}

const RecallBotStatusChangeSchema = z
  .object({
    code: z.string(),
    sub_code: z.string().nullable().optional(),
  })
  .passthrough();

const RecallBotResponseSchema = z
  .object({
    id: z.string().min(1),
    status_changes: z.array(RecallBotStatusChangeSchema).default([]),
    recordings: z
      .array(
        z
          .object({
            started_at: z.string().nullable().optional(),
            completed_at: z.string().nullable().optional(),
            media_shortcuts: z
              .object({
                transcript: z
                  .object({
                    status: z
                      .object({
                        code: z.string().optional(),
                        sub_code: z.string().nullable().optional(),
                      })
                      .passthrough()
                      .optional(),
                    data: z
                      .object({
                        download_url: z.string().nullable().optional(),
                      })
                      .passthrough()
                      .nullable()
                      .optional(),
                  })
                  .passthrough()
                  .nullable()
                  .optional(),
              })
              .passthrough()
              .optional(),
          })
          .passthrough(),
      )
      .default([]),
  })
  .passthrough();

export function mapRecallStatusCodeToBotStatus(code: string | undefined): BotStatus {
  switch (code) {
    case "joining_call":
    case "ready":
      return "joining";
    case "in_waiting_room":
      return "in_waiting_room";
    case "in_call_not_recording":
      return "in_call_not_recording";
    case "in_call_recording":
      return "recording";
    case "call_ended":
      return "call_ended";
    case "recording_done":
    case "analysis_done":
      return "transcript_processing";
    case "done":
      return "done";
    case "fatal":
      return "failed";
    default:
      return "joining";
  }
}

export interface RecallBotProviderConfig {
  apiKey: string;
  region: "us-west-2" | "us-east-1" | "eu-central-1" | "ap-northeast-1";
  transcriptionProvider: "recallai_streaming" | "deepgram_streaming";
  fetchFn?: FetchLike;
  requestTimeoutMs?: number;
}

/**
 * MeetingBotProvider backed by Recall.ai REST API v1 with Perfect Diarization
 * (`use_separate_streams_when_available: true`), disabled video capture, and safe media deletion.
 */
export class RecallBotProvider implements MeetingBotProvider {
  readonly name = "recall" as const;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;
  private readonly baseUrl: string;

  constructor(private readonly config: RecallBotProviderConfig) {
    if (!config.apiKey.trim()) {
      throw new Error("RECALL_API_KEY is required for RecallBotProvider");
    }
    this.fetchFn = config.fetchFn ?? fetch;
    this.timeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.baseUrl = `https://${config.region}.recall.ai`;
  }

  async createBot(input: CreateRemoteBotInput): Promise<CreateRemoteBotOutput> {
    let transcriptProviderBlock: Record<string, unknown>;
    if (this.config.transcriptionProvider === "recallai_streaming") {
      if (input.language !== "en") {
        throw new RecallApiError(
          `Spoken language "${input.language}" is not supported with recallai_streaming low-latency mode`,
          400,
          "unsupported_language",
        );
      }
      transcriptProviderBlock = {
        recallai_streaming: {
          mode: "prioritize_low_latency",
          language_code: "en",
        },
      };
    } else {
      const dg = mapSpokenLanguageToProviderParams(input.language, "deepgram");
      transcriptProviderBlock = {
        deepgram_streaming: {
          model: dg.model,
          language: dg.language,
        },
      };
    }

    const body: Record<string, unknown> = {
      meeting_url: input.meetingUrl,
      bot_name: input.botName,
      automatic_leave: {
        waiting_room_timeout: Math.max(30, input.waitingRoomTimeoutSec),
        noone_joined_timeout: Math.max(30, input.nooneJoinedTimeoutSec),
        everyone_left_timeout: { timeout: 2 },
        silence_detection: {
          timeout: Math.max(10, input.inactivityTimeoutSec),
          activate_after: Math.min(120, Math.max(1, input.inactivityTimeoutSec)),
        },
      },
      recording_config: {
        video_mixed_mp4: null,
        transcript: {
          provider: transcriptProviderBlock,
          diarization: {
            use_separate_streams_when_available: true,
          },
        },
        ...(input.realtimeWebhookUrl
          ? {
              realtime_endpoints: [
                {
                  type: "webhook",
                  url: input.realtimeWebhookUrl,
                  events: [
                    "transcript.data",
                    "transcript.partial_data",
                    "participant_events.join",
                    "participant_events.leave",
                    "participant_events.update",
                  ],
                },
              ],
            }
          : {}),
      },
      metadata: {
        vinxa_meeting_id: input.meetingId,
      },
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}/api/v1/bot/`, {
        method: "POST",
        headers: {
          Authorization: `Token ${this.config.apiKey}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: controller.signal,
      });
    } catch (err) {
      // Network/timeout on POST create is ambiguous: remote bot may have been created.
      const msg = scrubRecallSecrets(
        err instanceof Error ? err.message : String(err),
        this.config.apiKey,
      );
      throw new RecallAmbiguousCreateError(`Recall Create Bot request failed ambiguously: ${msg}`);
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 500) {
      throw new RecallAmbiguousCreateError(
        `Recall Create Bot returned HTTP ${response.status}`,
        response.status,
      );
    }
    if (!response.ok) {
      throw new RecallApiError(
        `Recall Create Bot rejected with HTTP ${response.status}`,
        response.status,
        `http_${response.status}`,
      );
    }

    const parsed = RecallBotResponseSchema.parse(await response.json());
    const lastChange = parsed.status_changes.at(-1);
    return {
      botId: parsed.id,
      status: mapRecallStatusCodeToBotStatus(lastChange?.code),
    };
  }

  async getBot(botId: string): Promise<RemoteBotSnapshot> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}/api/v1/bot/${encodeURIComponent(botId)}/`, {
        method: "GET",
        headers: {
          Authorization: `Token ${this.config.apiKey}`,
          Accept: "application/json",
        },
        redirect: "error",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new RecallApiError(
        `Recall Retrieve Bot failed with HTTP ${response.status}`,
        response.status,
      );
    }

    const parsed = RecallBotResponseSchema.parse(await response.json());
    const lastChange = parsed.status_changes.at(-1);
    const recording = parsed.recordings[0];
    const trShortcut = recording?.media_shortcuts?.transcript;
    const trCode = trShortcut?.status?.code;
    const mappedTranscriptStatus =
      trCode === "done"
        ? "done"
        : trCode === "failed"
          ? "failed"
          : trCode === "processing"
            ? "processing"
            : null;

    return {
      botId: parsed.id,
      status: mapRecallStatusCodeToBotStatus(lastChange?.code),
      subCode: lastChange?.sub_code ?? trShortcut?.status?.sub_code ?? null,
      transcriptStatus: mappedTranscriptStatus,
      transcriptDownloadUrl: trShortcut?.data?.download_url ?? null,
      startedAt: recording?.started_at ?? null,
      endedAt: recording?.completed_at ?? null,
    };
  }

  async fetchFinalTranscript(downloadUrl: string) {
    const safeUrl = validateSafePresignedDownloadUrl(downloadUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      // Presigned URL already encodes authorization; NEVER send Recall Authorization header here.
      response = await this.fetchFn(safeUrl.toString(), {
        method: "GET",
        headers: { Accept: "application/json" },
        redirect: "error",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new RecallApiError(
        `Presigned transcript download returned HTTP ${response.status}`,
        response.status,
      );
    }

    const contentLen = response.headers.get("content-length");
    if (contentLen && Number.parseInt(contentLen, 10) > MAX_DOWNLOAD_BYTES) {
      throw new RecallApiError("Presigned transcript download exceeded max allowed size");
    }

    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > MAX_DOWNLOAD_BYTES) {
      throw new RecallApiError("Presigned transcript payload exceeded max allowed size");
    }

    const json = JSON.parse(buf.toString("utf8")) as unknown;
    const entries = RecallTranscriptDownloadSchema.parse(json);
    return normalizeRecallEntriesToSegments(entries);
  }

  async leaveBot(botId: string): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchFn(
        `${this.baseUrl}/api/v1/bot/${encodeURIComponent(botId)}/leave_call/`,
        {
          method: "POST",
          headers: {
            Authorization: `Token ${this.config.apiKey}`,
            Accept: "application/json",
          },
          redirect: "error",
          signal: controller.signal,
        },
      );
      if (
        !response.ok &&
        response.status !== 400 &&
        response.status !== 404 &&
        response.status !== 409
      ) {
        throw new RecallApiError(
          `Recall leave_call returned HTTP ${response.status}`,
          response.status,
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async deleteBotMedia(botId: string): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchFn(
        `${this.baseUrl}/api/v1/bot/${encodeURIComponent(botId)}/delete_media/`,
        {
          method: "POST",
          headers: {
            Authorization: `Token ${this.config.apiKey}`,
            Accept: "application/json",
          },
          redirect: "error",
          signal: controller.signal,
        },
      );
      if (!response.ok && response.status !== 404) {
        throw new RecallApiError(
          `Recall delete_media returned HTTP ${response.status}`,
          response.status,
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
