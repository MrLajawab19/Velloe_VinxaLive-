import { AskRequestBodySchema, ChatQuerySchema, isBotMeetingUnfinished } from "@vinxa/shared";
import type { FastifyInstance } from "fastify";
import type { ZodError } from "zod";
import {
  answerAskQuestion,
  ASK_ATTEMPT_TIMEOUT_MS,
  ASK_RATE_LIMIT_MAX_REQUESTS,
  ASK_RATE_LIMIT_WINDOW_MS,
  AskRateLimiter,
  resolveSavedAssistantContent,
} from "../ask/ask.js";
import type { MeetingRepository } from "../db/repository.js";
import type { EmbeddingProvider } from "../providers/embedding.js";
import type { LlmProvider } from "../providers/llm.js";
import { LlmAuthError, LlmModelNotFoundError, LlmTransientError } from "../providers/llm-http.js";
import type { RagIndexManager } from "../rag/indexer.js";
import { sendApiError } from "./meetings.js";

function formatZodError(err: ZodError): string {
  return err.issues
    .map((issue) => {
      const loc = issue.path.length > 0 ? issue.path.join(".") : "body";
      return `${loc}: ${issue.message}`;
    })
    .join("; ");
}

export interface RegisterAskRoutesOptions {
  getLlmProvider: () => LlmProvider;
  getEmbeddingProvider?: () => EmbeddingProvider;
  ragIndexManager?: RagIndexManager;
  now?: () => number;
  maxRequestsPerMinute?: number;
  rateLimitWindowMs?: number;
  attemptTimeoutMs?: number;
}

/**
 * Registers POST /api/ask for keyword-grounded Q&A across saved meetings or a single meeting.
 */
export function registerAskRoutes(
  app: FastifyInstance,
  repo: MeetingRepository,
  options: RegisterAskRoutesOptions,
): void {
  const rateLimiter = new AskRateLimiter({
    maxRequests: options.maxRequestsPerMinute ?? ASK_RATE_LIMIT_MAX_REQUESTS,
    windowMs: options.rateLimitWindowMs ?? ASK_RATE_LIMIT_WINDOW_MS,
    now: options.now,
  });

  app.post("/api/ask", async (request, reply) => {
    const parsed = AskRequestBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(parsed.error));
    }

    const { question, meetingId, folderId, save } = parsed.data;
    const scope: "single" | "folder" | "all" = meetingId ? "single" : folderId ? "folder" : "all";

    if (meetingId !== undefined) {
      const meeting = repo.getMeeting(meetingId);
      if (!meeting) {
        return sendApiError(reply, 404, "not_found", "Meeting not found");
      }
      if (meeting.isDemo) {
        return sendApiError(
          reply,
          400,
          "demo_not_supported",
          "Ask is not available for demo meetings",
        );
      }
      if (meeting.status === "recording" || isBotMeetingUnfinished(meeting)) {
        return sendApiError(
          reply,
          409,
          "meeting_recording",
          "Wait until recording and final transcript processing finish before asking questions about this meeting",
        );
      }
    } else if (folderId !== undefined) {
      const folder = repo.getFolder(folderId);
      if (!folder) {
        return sendApiError(reply, 404, "not_found", "Folder not found");
      }
    }

    const limitResult = rateLimiter.consume();
    if (!limitResult.allowed) {
      reply.header("Retry-After", String(limitResult.retryAfterSeconds));
      return sendApiError(
        reply,
        429,
        "rate_limited",
        "Too many questions right now. Please try again shortly.",
      );
    }

    const startedMs = Date.now();
    try {
      const result = await answerAskQuestion({
        repo,
        getLlmProvider: options.getLlmProvider,
        getEmbeddingProvider: options.getEmbeddingProvider,
        ragIndexManager: options.ragIndexManager,
        question,
        meetingId,
        folderId,
        attemptTimeoutMs: options.attemptTimeoutMs ?? ASK_ATTEMPT_TIMEOUT_MS,
      });

      if (save) {
        repo.saveChatPair({
          meetingId: meetingId ?? null,
          folderId: meetingId ? null : (folderId ?? null),
          question,
          assistantContent: resolveSavedAssistantContent(result.response),
          mode: result.response.mode,
          found: result.response.found,
          sources: result.response.sources.map((s) => ({
            meetingId: s.meetingId,
            sourceId: s.sourceId,
            idx: s.idx,
          })),
        });
      }

      if (result.retrievalMode) {
        reply.header("X-Vinxa-Retrieval-Mode", result.retrievalMode);
      }

      request.log.info(
        {
          scope,
          mode: result.response.mode,
          retrievalMode: result.retrievalMode ?? "keyword_fts",
          meetingsCount: result.meetingsCount,
          passagesCount: result.passagesCount,
          durationMs: Date.now() - startedMs,
          attempts: result.attempts,
        },
        "ask request completed",
      );

      return result.response;
    } catch (err) {
      const errorClass = err instanceof Error ? err.name : "UnknownError";
      request.log.warn(
        {
          scope,
          durationMs: Date.now() - startedMs,
          errorClass,
        },
        "ask request failed",
      );

      if (err instanceof LlmTransientError) {
        return sendApiError(
          reply,
          503,
          "llm_busy",
          "The AI service is busy. Please try again in a moment.",
        );
      }
      if (err instanceof LlmAuthError) {
        return sendApiError(reply, 502, "llm_auth_failed", "The AI service rejected the API key.");
      }
      if (err instanceof LlmModelNotFoundError) {
        return sendApiError(
          reply,
          502,
          "llm_model_not_found",
          "The configured AI model was not found.",
        );
      }
      return sendApiError(reply, 500, "ask_failed", "Could not generate an answer.");
    }
  });

  app.get("/api/chat", async (request, reply) => {
    const parsed = ChatQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(parsed.error));
    }

    const messages = repo.listChatHistory({
      meetingId: parsed.data.meetingId,
      folderId: parsed.data.folderId,
    });
    if (messages === null) {
      return sendApiError(
        reply,
        404,
        "not_found",
        parsed.data.folderId ? "Folder not found" : "Meeting not found",
      );
    }

    return { messages };
  });

  app.delete("/api/chat", async (request, reply) => {
    const parsed = ChatQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(parsed.error));
    }

    const cleared = repo.clearChatHistory({
      meetingId: parsed.data.meetingId,
      folderId: parsed.data.folderId,
    });
    if (cleared === null) {
      return sendApiError(
        reply,
        404,
        "not_found",
        parsed.data.folderId ? "Folder not found" : "Meeting not found",
      );
    }

    return reply.code(204).send();
  });
}
