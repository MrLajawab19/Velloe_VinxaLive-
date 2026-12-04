import { z } from "zod";
import { SpokenLanguageSchema } from "./meeting.js";

export const WsStartMessageSchema = z.object({
  type: z.literal("start"),
  language: SpokenLanguageSchema.default("en"),
});

export const WsHighlightMessageSchema = z.object({
  type: z.literal("highlight"),
  atMs: z.number().nonnegative(),
});

export const WsStopMessageSchema = z.object({
  type: z.literal("stop"),
});

export const ClientWsMessageSchema = z.discriminatedUnion("type", [
  WsStartMessageSchema,
  WsHighlightMessageSchema,
  WsStopMessageSchema,
]);

export type WsStartMessage = z.infer<typeof WsStartMessageSchema>;
export type WsHighlightMessage = z.infer<typeof WsHighlightMessageSchema>;
export type WsStopMessage = z.infer<typeof WsStopMessageSchema>;
export type ClientWsMessage = z.infer<typeof ClientWsMessageSchema>;

export const WsConnectionStateSchema = z.enum([
  "connecting",
  "live",
  "reconnecting",
  "finalizing",
  "done",
  "error",
]);

export type WsConnectionState = z.infer<typeof WsConnectionStateSchema>;

export const WsReadyMessageSchema = z.object({
  type: z.literal("ready"),
  provider: z.string().min(1).optional(),
});

export const WsTranscriptMessageSchema = z.object({
  type: z.enum(["partial", "final"]),
  id: z.string().min(1),
  speaker: z.string().min(1),
  text: z.string(),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
});

export const WsStatusMessageSchema = z.object({
  type: z.literal("status"),
  state: WsConnectionStateSchema,
  message: z.string().optional(),
});

export const WsNotesReadyMessageSchema = z.object({
  type: z.literal("notes_ready"),
  meetingId: z.string().min(1),
});

export const ServerWsMessageSchema = z.discriminatedUnion("type", [
  WsReadyMessageSchema,
  z.object({
    type: z.literal("partial"),
    id: z.string().min(1),
    speaker: z.string().min(1),
    text: z.string(),
    startMs: z.number().nonnegative(),
    endMs: z.number().nonnegative(),
  }),
  z.object({
    type: z.literal("final"),
    id: z.string().min(1),
    speaker: z.string().min(1),
    text: z.string(),
    startMs: z.number().nonnegative(),
    endMs: z.number().nonnegative(),
  }),
  WsStatusMessageSchema,
  WsNotesReadyMessageSchema,
]);

export type WsReadyMessage = z.infer<typeof WsReadyMessageSchema>;
export type WsTranscriptMessage = z.infer<typeof WsTranscriptMessageSchema>;
export type WsStatusMessage = z.infer<typeof WsStatusMessageSchema>;
export type WsNotesReadyMessage = z.infer<typeof WsNotesReadyMessageSchema>;
export type ServerWsMessage = z.infer<typeof ServerWsMessageSchema>;
