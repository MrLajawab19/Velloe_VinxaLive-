import {
  type ApiError,
  buildMeetingMarkdown,
  CreateMeetingBodySchema,
  MeetingIdParamsSchema,
  sanitizeExportFilename,
  SearchQuerySchema,
  ShareTokenParamsSchema,
  UpdateMeetingBodySchema,
} from "@vinxa/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ZodError } from "zod";
import { type MeetingRepository, MeetingValidationError } from "../db/repository.js";
import { generateMeetingPdfBuffer } from "../export/pdf.js";
import type { NotesJobManager } from "../notes/pipeline.js";
import type { SpeakerRefinementManager } from "../stt/refinement.js";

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
    notesManager: NotesJobManager;
    refinementManager?: SpeakerRefinementManager;
    isStreamActive?: (meetingId: string) => boolean;
  },
): void {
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

    const meeting = repo.createMeeting({
      source: parsed.data.source,
      language: parsed.data.language,
      isDemo: parsed.data.demo,
    });
    return reply.code(201).send({ id: meeting.id });
  });

  app.get("/api/meetings", async () => {
    const meetings = repo.listMeetings();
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

      return updated;
    } catch (err) {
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

    const meetingId = params.data.id;
    const meeting = repo.getMeeting(meetingId);
    if (!meeting) {
      return sendApiError(reply, 404, "not_found", "Meeting not found");
    }

    if (
      meeting.status === "recording" ||
      meeting.status === "finalizing" ||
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
    const queued = options.notesManager.enqueue(meetingId);
    if (!queued) {
      return sendApiError(reply, 409, "conflict", "Notes generation is already running");
    }

    return reply.code(202).send({ id: meetingId, status: "finalizing" });
  });

  app.post("/api/meetings/:id/share", async (request, reply) => {
    const params = MeetingIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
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
    if (!view) {
      return sendApiError(reply, 404, "not_found", "Shared meeting not found");
    }

    return view;
  });

  app.get("/api/meetings/:id/export.md", async (request, reply) => {
    const params = MeetingIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendApiError(reply, 400, "validation_error", formatZodError(params.error));
    }

    const meeting = repo.getMeeting(params.data.id);
    if (!meeting) {
      return sendApiError(reply, 404, "not_found", "Meeting not found");
    }

    if (meeting.status === "recording") {
      return sendApiError(
        reply,
        409,
        "invalid_state",
        "Stop recording before exporting this meeting.",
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

    const { contentDisposition } = sanitizeExportFilename(meeting.title, "md");
    const markdown = buildMeetingMarkdown(meeting);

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

    const meeting = repo.getMeeting(params.data.id);
    if (!meeting) {
      return sendApiError(reply, 404, "not_found", "Meeting not found");
    }

    if (meeting.status === "recording") {
      return sendApiError(
        reply,
        409,
        "invalid_state",
        "Stop recording before exporting this meeting.",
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

    try {
      const pdfBuffer = await generateMeetingPdfBuffer(meeting, { logger: app.log });
      const { contentDisposition } = sanitizeExportFilename(meeting.title, "pdf");

      reply.header("Content-Type", "application/pdf");
      reply.header("Content-Disposition", contentDisposition);
      reply.header("Cache-Control", "no-store");
      reply.header("X-Content-Type-Options", "nosniff");
      return reply.send(pdfBuffer);
    } catch (err) {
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

    const deleted = await repo.hardDeleteMeeting(meetingId);
    if (!deleted) {
      return sendApiError(reply, 404, "not_found", "Meeting not found");
    }

    return reply.code(204).send();
  });
}
