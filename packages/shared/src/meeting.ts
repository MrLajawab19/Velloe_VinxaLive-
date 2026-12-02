import { z } from "zod";

export const SttResultSchema = z.object({
  text: z.string(),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  speaker: z.string().min(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
});

export type SttResult = z.infer<typeof SttResultSchema>;

export const MeetingSourceSchema = z.enum(["mic", "tab", "both"]);
export type MeetingSource = z.infer<typeof MeetingSourceSchema>;

export const MeetingStatusSchema = z.enum(["recording", "finalizing", "ready", "notes_failed"]);
export type MeetingStatus = z.infer<typeof MeetingStatusSchema>;

export const ActionItemSchema = z.object({
  text: z.string().min(1),
  owner: z.string().min(1).optional(),
});
export type ActionItem = z.infer<typeof ActionItemSchema>;

export const NotesOutputSchema = z.object({
  title: z.string().min(1),
  summary: z.string().min(1),
  decisions: z.array(z.string()),
  actionItems: z.array(ActionItemSchema),
});
export type NotesOutput = z.infer<typeof NotesOutputSchema>;

export const MeetingSegmentSchema = z.object({
  id: z.string().min(1),
  meetingId: z.string().min(1),
  idx: z.number().int().nonnegative(),
  speaker: z.string().min(1),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  text: z.string(),
});
export type MeetingSegment = z.infer<typeof MeetingSegmentSchema>;

export const MeetingSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  status: MeetingStatusSchema,
  source: MeetingSourceSchema,
  language: z.string().min(1),
  consentAt: z.string().min(1),
  startedAt: z.string().min(1),
  endedAt: z.string().nullable(),
  durationMs: z.number().nonnegative().nullable(),
  summary: z.string().nullable(),
  shareToken: z.string().nullable(),
  audioPath: z.string().nullable(),
  createdAt: z.string().min(1),
});
export type Meeting = z.infer<typeof MeetingSchema>;

export const HealthResponseSchema = z.object({
  status: z.literal("ok"),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const ApiErrorSchema = z.object({
  error: z.string(),
  message: z.string(),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;
