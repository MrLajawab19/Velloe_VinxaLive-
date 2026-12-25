import {
  type ApiError,
  type BotCapabilitiesResponse,
  buildMeetingMarkdown,
  CreateBotMeetingBodySchema,
  CreateFolderBodySchema,
  CreateMeetingBodySchema,
  ExportTranscriptQuerySchema,
  FolderIdParamsSchema,
  formatNotesLanguageLabel,
  hasCompleteEnglishTranslation,
  isBotMeetingUnfinished,
  isPdfNotesLanguageSupported,
  type LanguagesResponse,
  MeetingIdParamsSchema,
  NOTES_LANGUAGE_META,
  NOTES_LANGUAGES,
  type NotesLanguage,
  RegenerateMeetingBodySchema,
  sanitizeExportFilename,
  SearchQuerySchema,
  ShareTokenParamsSchema,
  SPOKEN_LANGUAGE_META,
  SPOKEN_LANGUAGES,
  type SpokenLanguage,
  type TranscriptExportMode,
  UpdateFolderBodySchema,
  UpdateMeetingBodySchema,
} from "@vinxa/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ZodError } from "zod";
import { AskRateLimiter } from "../ask/ask.js";
import {
  type BotLifecycleManager,
  BotLimitReachedError,
  BotValidationError,
} from "../bot/manager.js";
import { RecallApiError, scrubRecallSecrets } from "../bot/recall-bot.js";
import {
  FolderConflictError,
  FolderNotFoundError,
  type MeetingRepository,
  MeetingValidationError,
} from "../db/repository.js";
import { generateMeetingPdfBuffer, PdfUnsupportedLanguageError } from "../export/pdf.js";
import type { NotesJobManager } from "../notes/pipeline.js";
import type { LlmProvider } from "../providers/llm.js";
import type { RagIndexManager } from "../rag/indexer.js";
import type { SpeakerRefinementManager } from "../stt/refinement.js";
import type { TranslationJobManager } from "../translation/pipeline.js";

function formatZodError(err: ZodError): string {
  return err.issues
    .map((issue) => {
      const loc = issue.path.length > 0 ? issue.path.join(".") : "body";
      return `${loc}: ${issue.message}`;
    })
    .join("; ");
}

export function sendApiError(
  reply: FastifyReply,
  statusCode: number,
  error: string,
  message: string,
) {
  const payload: ApiError = { error, message };
  return reply.code(statusCode).send(payload);
}

/**
 * Registers Phase 1 meetings, share, and hard-delete REST endpoints.
 */
export function registerMeetingRoutes(
  app: FastifyInstance,
  repo: MeetingRepository,
  options: {
    publicBaseUrl: string;
    webOrigin?: string;
    notesManager: NotesJobManager;
    refinementManager?: SpeakerRefinementManager;
    translationManager?: TranslationJobManager;
    ragIndexManager?: RagIndexManager;
    botManager?: BotLifecycleManager;
    getBotCapabilities?: () => BotCapabilitiesResponse;
    botNow?: () => number;
    botRateLimitMax?: number;
    getLlmProvider?: (meeting: { isDemo: boolean }) => LlmProvider;
    translateNow?: () => number;
    translateRateLimitMax?: number;
    isStreamActive?: (meetingId: string) => boolean;
    disabledSpokenLanguages?: Partial<Record<SpokenLanguage, string>>;
  },
): void {
  const translateLimiter = new AskRateLimiter({
    maxRequests: options.translateRateLimitMax,
    now: options.translateNow,
  });
  const botLimiter = new AskRateLimiter({
    maxRequests: options.botRateLimitMax ?? 5,
    now: options.botNow,
  });

  app.get("/api/bot/capabilities", async () => {
    if (options.getBotCapabilities) {
      return options.getBotCapabilities();
    }
    return {
      botProvider: "mock",
      transcriptionProvider: "mock",
      realtimeWebhooksEnabled: false,
      modeLabel: "Simulated Bot (Offline Mock)",
      activeRealBotsCount: 0,
      maxActiveRealBots: 1,
      spokenLanguages: SPOKEN_LANGUAGES.map((code) => ({
        code,
        label: SPOKEN_LANGUAGE_META[code].label,
        enabled: true,
        note: "Simulated bot playback (mock provider).",
      })),
    } satisfies BotCapabilitiesResponse;
  });
  app.get("/api/languages", async (): Promise<LanguagesResponse> => {
    const spokenLanguages = SPOKEN_LANGUAGES.map((code) => {
      const meta = SPOKEN_LANGUAGE_META[code];
      const disabledReason = options.disabledSpokenLanguages?.[code];
      return {
        code,
        label: meta.label,
        enabled: !disabledReason,
        ...(meta.note ? { note: meta.note } : {}),
        ...(disabledReason ? { reason: disabledReason } : {}),
      };
    });
    const notesLanguages = NOTES_LANGUAGES.map((code) => {
      const meta = NOTES_LANGUAGE_META[code];
      return {
        code,
        label: meta.label,
        pdfSupported: meta.pdfSupported,
      };
    });
    return { spokenLanguages, notesLanguages };
  });

  app.get("/api/search", async (request, reply) => {
    const parsed = SearchQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(parsed.error));
    }

    const results = repo.searchMeetings(parsed.data.q, parsed.data.limit);
    return { results };
  });
  app.post("/api/meetings", async (request, reply) => {
    const parsed = CreateMeetingBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(parsed.error));
    }

    const disabledReason = options.disabledSpokenLanguages?.[parsed.data.language];
    if (disabledReason) {
      return sendApiError(
        reply,
        400,
        "unsupported_language",
        `Spoken language "${parsed.data.language}" is disabled: ${disabledReason}`,
      );
    }

    try {
      const meeting = repo.createMeeting({
        source: parsed.data.source,
        language: parsed.data.language,
        notesLanguage: parsed.data.notesLanguage,
        folderId: parsed.data.folderId ?? null,
        isDemo: parsed.data.demo,
      });
      return reply.code(201).send({ id: meeting.id });
    } catch (err) {
      if (err instanceof FolderNotFoundError) {
        return sendApiError(reply, 404, "not_found", err.message);
      }
      throw err;
    }
  });

  app.get("/api/folders", async () => {
    return { folders: repo.listFolders() };
  });

  app.post("/api/folders", async (request, reply) => {
    const parsed = CreateFolderBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(parsed.error));
    }

    try {
      const folder = repo.createFolder(parsed.data.name);
      return reply.code(201).send(folder);
    } catch (err) {
      if (err instanceof FolderConflictError) {
        return sendApiError(reply, 409, "folder_conflict", err.message);
      }
      throw err;
    }
  });

  app.patch("/api/folders/:id", async (request, reply) => {
    const params = FolderIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
    }
    const parsed = UpdateFolderBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(parsed.error));
    }

    try {
      const updated = repo.updateFolder(params.data.id, parsed.data.name);
      if (!updated) {
        return sendApiError(reply, 404, "not_found", "Folder not found");
      }
      return updated;
    } catch (err) {
      if (err instanceof FolderConflictError) {
        return sendApiError(reply, 409, "folder_conflict", err.message);
      }
      throw err;
    }
  });

  app.delete("/api/folders/:id", async (request, reply) => {
    const params = FolderIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
    }

    const deleted = repo.deleteFolder(params.data.id);
    if (!deleted) {
      return sendApiError(reply, 404, "not_found", "Folder not found");
    }

    return reply.code(204).send();
  });

  app.post("/api/rag/reindex", async (request, reply) => {
    if (!options.ragIndexManager) {
      return sendApiError(reply, 503, "rag_unavailable", "RAG indexer is not configured");
    }
    const body = (request.body ?? {}) as { meetingId?: string; folderId?: string };
    const indexedCount = await options.ragIndexManager.ensureScopeIndexed({
      meetingId: typeof body.meetingId === "string" ? body.meetingId : undefined,
      folderId: typeof body.folderId === "string" ? body.folderId : undefined,
    });
    return { indexedCount };
  });

  app.post("/api/meetings/bot", async (request, reply) => {
    const parsed = CreateBotMeetingBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(parsed.error));
    }

    const rate = botLimiter.consume();
    if (!rate.allowed) {
      reply.header("Retry-After", String(rate.retryAfterSeconds));
      return sendApiError(
        reply,
        429,
        "rate_limited",
        `Too many bot requests right now. Retry in ${rate.retryAfterSeconds} seconds.`,
      );
    }

    if (!options.botManager) {
      return sendApiError(reply, 503, "bot_unavailable", "Meeting bot manager is not configured");
    }

    const caps = options.getBotCapabilities?.();
    if (!parsed.data.demo && caps && caps.botProvider === "recall") {
      const langCap = caps.spokenLanguages.find((l) => l.code === parsed.data.language);
      if (langCap && !langCap.enabled) {
        return sendApiError(
          reply,
          400,
          "unsupported_language",
          langCap.reason ??
            `Spoken language "${parsed.data.language}" is disabled for Google Meet Bot`,
        );
      }
    }

    try {
      const result = await options.botManager.startBotMeeting({
        meetingUrl: parsed.data.meetingUrl,
        language: parsed.data.language,
        notesLanguage: parsed.data.notesLanguage,
        folderId: parsed.data.folderId ?? null,
        demo: parsed.data.demo,
      });
      return reply.code(201).send(result);
    } catch (err) {
      if (err instanceof FolderNotFoundError) {
        return sendApiError(reply, 404, "not_found", err.message);
      }
      if (err instanceof BotLimitReachedError) {
        return sendApiError(reply, 409, "bot_limit_reached", err.message);
      }
      if (err instanceof BotValidationError) {
        return sendApiError(reply, 400, "validation_error", err.message);
      }
      if (err instanceof RecallApiError) {
        const status = err.httpStatus && err.httpStatus >= 400 && err.httpStatus < 500 ? 400 : 502;
        return sendApiError(reply, status, "bot_provider_error", scrubRecallSecrets(err.message));
      }
      throw err;
    }
  });

  app.get("/api/meetings/:id/bot", async (request, reply) => {
    const params = MeetingIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
    }

    const meeting = repo.getMeeting(params.data.id);
    if (!meeting) {
      return sendApiError(reply, 404, "not_found", "Meeting not found");
    }
    if (meeting.source !== "google_meet_bot") {
      return sendApiError(reply, 400, "invalid_source", "Meeting is not a meeting-bot session");
    }

    return {
      id: meeting.id,
      status: meeting.status,
      botProvider: meeting.botProvider,
      botStatus: meeting.botStatus,
      botErrorCode: meeting.botErrorCode,
      botTranscriptStatus: meeting.botTranscriptStatus,
      botMediaDeletionStatus: meeting.botMediaDeletionStatus,
      botRealtimeMode: meeting.botRealtimeMode,
      participants: meeting.participants,
    };
  });

  app.post("/api/meetings/:id/bot/leave", async (request, reply) => {
    const params = MeetingIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
    }

    const meeting = repo.getMeeting(params.data.id);
    if (!meeting) {
      return sendApiError(reply, 404, "not_found", "Meeting not found");
    }
    if (meeting.source !== "google_meet_bot") {
      return sendApiError(reply, 400, "invalid_source", "Meeting is not a meeting-bot session");
    }
    if (!options.botManager) {
      return sendApiError(reply, 503, "bot_unavailable", "Meeting bot manager is not configured");
    }

    const res = await options.botManager.leaveBotMeeting(params.data.id);
    return { id: params.data.id, botStatus: res.botStatus };
  });

  app.post("/api/meetings/:id/bot/retry-media-delete", async (request, reply) => {
    const params = MeetingIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
    }

    const meeting = repo.getMeeting(params.data.id);
    if (!meeting) {
      return sendApiError(reply, 404, "not_found", "Meeting not found");
    }
    if (meeting.source !== "google_meet_bot") {
      return sendApiError(reply, 400, "invalid_source", "Meeting is not a meeting-bot session");
    }
    if (!options.botManager) {
      return sendApiError(reply, 503, "bot_unavailable", "Meeting bot manager is not configured");
    }

    const res = await options.botManager.retryMediaDeletion(params.data.id);
    return { id: params.data.id, botMediaDeletionStatus: res.status };
  });

  app.get("/api/meetings/:id/bot/events", async (request, reply) => {
    const params = MeetingIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
    }

    const meeting = repo.getMeeting(params.data.id);
    if (!meeting) {
      return sendApiError(reply, 404, "not_found", "Meeting not found");
    }
    if (meeting.source !== "google_meet_bot" || !options.botManager) {
      return sendApiError(reply, 400, "invalid_source", "Meeting does not have a live bot stream");
    }

    reply.hijack();
    const res = reply.raw;
    const allowOrigin = options.webOrigin ?? "*";
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Access-Control-Allow-Origin": allowOrigin,
    });

    const writeEvent = (eventName: string, data: unknown) => {
      if (!res.writableEnded) {
        res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    writeEvent("snapshot", {
      botStatus: meeting.botStatus,
      botTranscriptStatus: meeting.botTranscriptStatus,
      botErrorCode: meeting.botErrorCode,
      botMediaDeletionStatus: meeting.botMediaDeletionStatus,
      participants: meeting.participants,
      speakerNames: meeting.speakerNames,
      segments: meeting.segments,
    });

    const unsubscribe = options.botManager.subscribeLiveEvents(meeting.id, (ev) => {
      writeEvent(ev.type, ev);
    });

    const keepalive = setInterval(() => {
      if (!res.writableEnded) {
        res.write(": keepalive\n\n");
      }
    }, 15_000);
    keepalive.unref?.();

    request.raw.on("close", () => {
      clearInterval(keepalive);
      unsubscribe();
      if (!res.writableEnded) {
        res.end();
      }
    });
  });

  app.get("/api/meetings", async (request, reply) => {
    const query = request.query as { folderId?: unknown } | undefined;
    const rawFolderId =
      typeof query?.folderId === "string" && query.folderId.trim().length > 0
        ? query.folderId.trim()
        : undefined;
    if (rawFolderId !== undefined && rawFolderId !== "unfiled" && !repo.getFolder(rawFolderId)) {
      return sendApiError(reply, 404, "not_found", "Folder not found");
    }
    const meetings = repo.listMeetings(rawFolderId);
    return { meetings };
  });

  app.get("/api/meetings/:id", async (request, reply) => {
    const params = MeetingIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
    }

    const meeting = repo.getMeeting(params.data.id);
    if (!meeting) {
      return sendApiError(reply, 404, "not_found", "Meeting not found");
    }

    return meeting;
  });

  app.patch("/api/meetings/:id", async (request, reply) => {
    const params = MeetingIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
    }

    const body = UpdateMeetingBodySchema.safeParse(request.body);
    if (!body.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(body.error));
    }

    try {
      const updated = repo.updateMeeting(params.data.id, body.data);
      if (!updated) {
        return sendApiError(reply, 404, "not_found", "Meeting not found");
      }

      if (body.data.title !== undefined || body.data.speakerNames !== undefined) {
        options.ragIndexManager?.enqueue(params.data.id);
      }

      return updated;
    } catch (err) {
      if (err instanceof FolderNotFoundError) {
        return sendApiError(reply, 404, "not_found", err.message);
      }
      if (err instanceof MeetingValidationError) {
        return sendApiError(reply, 400, "validation_error", err.message);
      }
      throw err;
    }
  });

  app.post("/api/meetings/:id/regenerate", async (request, reply) => {
    const params = MeetingIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
    }

    let requestedNotesLanguage: NotesLanguage | undefined;
    if (request.body !== undefined) {
      const body = RegenerateMeetingBodySchema.safeParse(request.body);
      if (!body.success) {
        return sendApiError(reply, 400, "validation_error", formatZodError(body.error));
      }
      requestedNotesLanguage = body.data.notesLanguage;
    }

    const meetingId = params.data.id;
    const meeting = repo.getMeeting(meetingId);
    if (!meeting) {
      return sendApiError(reply, 404, "not_found", "Meeting not found");
    }

    if (
      meeting.status === "recording" ||
      meeting.status === "finalizing" ||
      meeting.speakerRefinement === "pending" ||
      isBotMeetingUnfinished(meeting) ||
      options.refinementManager?.isRunning(meetingId) ||
      options.notesManager.isRunning(meetingId)
    ) {
      return sendApiError(
        reply,
        409,
        "invalid_state",
        `Cannot regenerate notes while meeting is "${meeting.status}" or already processing`,
      );
    }

    if (meeting.segments.length === 0) {
      return sendApiError(
        reply,
        400,
        "validation_error",
        "Cannot generate notes for a meeting with no transcript segments",
      );
    }

    if (options.notesManager.isClosing()) {
      return sendApiError(reply, 409, "server_closing", "Server is shutting down");
    }

    repo.setStatus(meetingId, "finalizing");
    const queued = options.notesManager.enqueue(meetingId, {
      notesLanguage: requestedNotesLanguage,
    });
    if (!queued) {
      repo.setStatus(meetingId, meeting.status);
      return sendApiError(reply, 409, "conflict", "Notes generation is already running");
    }

    return reply.code(202).send({ id: meetingId, status: "finalizing" });
  });

  app.post("/api/meetings/:id/translate", async (request, reply) => {
    const params = MeetingIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
    }

    const rate = translateLimiter.consume();
    if (!rate.allowed) {
      reply.header("Retry-After", String(rate.retryAfterSeconds));
      return sendApiError(
        reply,
        429,
        "rate_limited",
        `Too many translation requests. Retry in ${rate.retryAfterSeconds} seconds.`,
      );
    }

    const meetingId = params.data.id;
    const meeting = repo.getMeeting(meetingId);
    if (!meeting) {
      return sendApiError(reply, 404, "not_found", "Meeting not found");
    }

    if (meeting.isDemo) {
      return sendApiError(
        reply,
        400,
        "validation_error",
        "Transcript translation is not available for demo meetings",
      );
    }

    if (meeting.language === "en") {
      return sendApiError(
        reply,
        400,
        "validation_error",
        "Meeting transcript is already in English",
      );
    }

    if (meeting.segments.length === 0) {
      return sendApiError(
        reply,
        400,
        "validation_error",
        "Cannot translate a meeting with no transcript segments",
      );
    }

    if (
      meeting.status === "recording" ||
      meeting.status === "finalizing" ||
      meeting.speakerRefinement === "pending" ||
      isBotMeetingUnfinished(meeting) ||
      options.notesManager.isRunning(meetingId) ||
      options.refinementManager?.isRunning(meetingId) ||
      meeting.translationStatus === "pending" ||
      options.translationManager?.isRunning(meetingId)
    ) {
      return sendApiError(
        reply,
        409,
        "invalid_state",
        `Cannot translate transcript while meeting is "${meeting.status}" or already processing`,
      );
    }

    if (!options.translationManager || options.translationManager.isClosing()) {
      return sendApiError(reply, 409, "server_closing", "Server is shutting down");
    }

    const llm = options.getLlmProvider?.(meeting);
    if (llm?.name === "mock") {
      return sendApiError(
        reply,
        400,
        "mock_provider_unsupported",
        "Transcript translation requires a live cloud LLM provider.",
      );
    }

    repo.setTranslationStatus(meetingId, "pending");
    const queued = options.translationManager.enqueue(meetingId);
    if (!queued) {
      repo.setTranslationStatus(meetingId, meeting.translationStatus ?? "failed");
      return sendApiError(reply, 409, "conflict", "Transcript translation is already running");
    }

    return reply.code(202).send({ id: meetingId, translationStatus: "pending" });
  });

  app.post("/api/meetings/:id/share", async (request, reply) => {
    const params = MeetingIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
    }

    const meeting = repo.getMeeting(params.data.id);
    if (!meeting) {
      return sendApiError(reply, 404, "not_found", "Meeting not found");
    }
    if (isBotMeetingUnfinished(meeting)) {
      return sendApiError(
        reply,
        409,
        "invalid_state",
        "Wait until final bot transcript reconciliation finishes before sharing.",
      );
    }

    const token = repo.createShareToken(params.data.id);
    if (!token) {
      return sendApiError(reply, 404, "not_found", "Meeting not found");
    }

    const url = new URL(`/shared/${token}`, options.publicBaseUrl).toString();
    return { url };
  });

  app.delete("/api/meetings/:id/share", async (request, reply) => {
    const params = MeetingIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
    }

    const revoked = repo.revokeShareToken(params.data.id);
    if (!revoked) {
      return sendApiError(reply, 404, "not_found", "Meeting not found");
    }

    return reply.code(204).send();
  });

  app.get("/api/shared/:token", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    reply.header("Referrer-Policy", "no-referrer");

    const params = ShareTokenParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
    }

    const view = repo.getMeetingByShareToken(params.data.token);
    if (
      !view ||
      (view.source === "google_meet_bot" &&
        (view.status === "recording" ||
          view.botTranscriptStatus === "pending" ||
          view.botTranscriptStatus === "processing"))
    ) {
      return sendApiError(reply, 404, "not_found", "Shared meeting not found");
    }

    return view;
  });

  app.get("/api/meetings/:id/export.md", async (request, reply) => {
    const params = MeetingIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
    }

    const query = ExportTranscriptQuerySchema.safeParse(request.query);
    if (!query.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(query.error));
    }

    const meeting = repo.getMeeting(params.data.id);
    if (!meeting) {
      return sendApiError(reply, 404, "not_found", "Meeting not found");
    }

    if (meeting.status === "recording" || isBotMeetingUnfinished(meeting)) {
      return sendApiError(
        reply,
        409,
        "invalid_state",
        "Stop recording and finish transcript processing before exporting this meeting.",
      );
    }

    if (meeting.status === "finalizing") {
      return sendApiError(
        reply,
        409,
        "invalid_state",
        "Notes are still being generated. Please try exporting once complete.",
      );
    }

    const hasFullTranslation = hasCompleteEnglishTranslation(meeting);
    if (query.data.transcript === "en" && !hasFullTranslation) {
      return sendApiError(
        reply,
        400,
        "translation_unavailable",
        "English transcript translation is not available for this meeting.",
      );
    }
    const transcriptMode: TranscriptExportMode =
      query.data.transcript ?? (hasFullTranslation ? "en" : "original");

    const { contentDisposition } = sanitizeExportFilename(meeting.title, "md");
    const markdown = buildMeetingMarkdown(meeting, { transcriptMode });

    reply.header("Content-Type", "text/markdown; charset=utf-8");
    reply.header("Content-Disposition", contentDisposition);
    reply.header("Cache-Control", "no-store");
    reply.header("X-Content-Type-Options", "nosniff");
    return reply.send(markdown);
  });

  app.get("/api/meetings/:id/export.pdf", async (request, reply) => {
    const params = MeetingIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
    }

    const query = ExportTranscriptQuerySchema.safeParse(request.query);
    if (!query.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(query.error));
    }

    const meeting = repo.getMeeting(params.data.id);
    if (!meeting) {
      return sendApiError(reply, 404, "not_found", "Meeting not found");
    }

    if (meeting.status === "recording" || isBotMeetingUnfinished(meeting)) {
      return sendApiError(
        reply,
        409,
        "invalid_state",
        "Stop recording and finish transcript processing before exporting this meeting.",
      );
    }

    if (meeting.status === "finalizing") {
      return sendApiError(
        reply,
        409,
        "invalid_state",
        "Notes are still being generated. Please try exporting once complete.",
      );
    }

    const hasFullTranslation = hasCompleteEnglishTranslation(meeting);
    if (query.data.transcript === "en" && !hasFullTranslation) {
      return sendApiError(
        reply,
        400,
        "translation_unavailable",
        "English transcript translation is not available for this meeting.",
      );
    }
    const transcriptMode: TranscriptExportMode =
      query.data.transcript ?? (hasFullTranslation ? "en" : "original");

    if (!isPdfNotesLanguageSupported(meeting.notesLanguage)) {
      const label = formatNotesLanguageLabel(meeting.notesLanguage);
      return sendApiError(
        reply,
        400,
        "pdf_language_unsupported",
        `PDF export is not available for ${label} notes because the bundled fonts only cover Latin and Devanagari scripts. Use Markdown export or copy from the web page instead.`,
      );
    }

    try {
      const pdfBuffer = await generateMeetingPdfBuffer(meeting, {
        logger: app.log,
        transcriptMode,
      });
      const { contentDisposition } = sanitizeExportFilename(meeting.title, "pdf");

      reply.header("Content-Type", "application/pdf");
      reply.header("Content-Disposition", contentDisposition);
      reply.header("Cache-Control", "no-store");
      reply.header("X-Content-Type-Options", "nosniff");
      return reply.send(pdfBuffer);
    } catch (err) {
      if (err instanceof PdfUnsupportedLanguageError) {
        return sendApiError(reply, 400, "pdf_language_unsupported", err.message);
      }
      const errorClass = err instanceof Error ? err.name : "Error";
      app.log.error({ meetingId: meeting.id, errorClass }, "Failed to generate PDF export");
      return sendApiError(reply, 500, "export_failed", "Could not generate PDF export.");
    }
  });

  app.delete("/api/meetings/:id", async (request, reply) => {
    const params = MeetingIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
    }

    const meetingId = params.data.id;
    if (options.isStreamActive?.(meetingId)) {
      return sendApiError(
        reply,
        409,
        "active_stream",
        "Recording is active for this meeting. Stop recording first before deleting.",
      );
    }

    options.refinementManager?.cancel(meetingId);
    options.notesManager.cancel(meetingId);
    options.translationManager?.cancel(meetingId);
    options.ragIndexManager?.cancel(meetingId);
    await options.botManager?.cancelAndCleanupForDelete(meetingId);

    const deleted = await repo.hardDeleteMeeting(meetingId);
    if (!deleted) {
      return sendApiError(reply, 404, "not_found", "Meeting not found");
    }

    return reply.code(204).send();
  });
}
