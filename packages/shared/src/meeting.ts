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

export const MeetingStatusSchema = z.enum(["recording", "finalizing", "done", "notes_failed"]);
export type MeetingStatus = z.infer<typeof MeetingStatusSchema>;

export const ActionItemSchema = z.object({
  text: z.string().trim().min(1).max(300),
  owner: z.string().trim().max(100).optional(),
});
export type ActionItem = z.infer<typeof ActionItemSchema>;

export const NotesOutputSchema = z.object({
  title: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(1).max(1500),
  decisions: z.array(z.string().trim().max(300)).max(20),
  actionItems: z.array(ActionItemSchema).max(30),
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

export const DecisionRecordSchema = z.object({
  id: z.string().min(1),
  meetingId: z.string().min(1),
  text: z.string(),
});
export type DecisionRecord = z.infer<typeof DecisionRecordSchema>;

export const ActionItemRecordSchema = z.object({
  id: z.string().min(1),
  meetingId: z.string().min(1),
  text: z.string(),
  owner: z.string().nullable(),
  due: z.string().nullable(),
});
export type ActionItemRecord = z.infer<typeof ActionItemRecordSchema>;

export const MeetingHighlightSchema = z.object({
  id: z.string().min(1),
  meetingId: z.string().min(1),
  atMs: z.number().nonnegative(),
  label: z.string(),
});
export type MeetingHighlight = z.infer<typeof MeetingHighlightSchema>;

export const SpeakerNameMapSchema = z.record(z.string(), z.string());
export type SpeakerNameMap = z.infer<typeof SpeakerNameMapSchema>;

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
  lastNotesError: z.string().nullable().default(null),
  shareToken: z.string().nullable(),
  audioPath: z.string().nullable(),
  createdAt: z.string().min(1),
});
export type Meeting = z.infer<typeof MeetingSchema>;

export const MeetingDetailSchema = MeetingSchema.extend({
  segments: z.array(MeetingSegmentSchema),
  decisions: z.array(DecisionRecordSchema),
  actionItems: z.array(ActionItemRecordSchema),
  speakerNames: SpeakerNameMapSchema,
});
export type MeetingDetail = z.infer<typeof MeetingDetailSchema>;

export const CreateMeetingBodySchema = z
  .object({
    consent: z.literal(true),
    source: MeetingSourceSchema,
    language: z.string().trim().min(1).default("en"),
  })
  .strict();
export type CreateMeetingBody = z.infer<typeof CreateMeetingBodySchema>;

export const CreateMeetingResponseSchema = z.object({
  id: z.string().min(1),
});
export type CreateMeetingResponse = z.infer<typeof CreateMeetingResponseSchema>;

export const ListMeetingsResponseSchema = z.object({
  meetings: z.array(MeetingSchema),
});
export type ListMeetingsResponse = z.infer<typeof ListMeetingsResponseSchema>;

export const MeetingIdParamsSchema = z.object({
  id: z.string().min(1),
});
export type MeetingIdParams = z.infer<typeof MeetingIdParamsSchema>;

export const ShareTokenParamsSchema = z.object({
  token: z.string().min(1),
});
export type ShareTokenParams = z.infer<typeof ShareTokenParamsSchema>;

export const UpdateMeetingBodySchema = z
  .object({
    title: z.string().trim().min(1).optional(),
    speakerNames: z.record(z.string().trim().min(1), z.string().trim().min(1)).optional(),
  })
  .strict()
  .refine((val) => val.title !== undefined || val.speakerNames !== undefined, {
    message: "At least one of title or speakerNames must be provided",
  });
export type UpdateMeetingBody = z.infer<typeof UpdateMeetingBodySchema>;

export const ShareMeetingResponseSchema = z.object({
  url: z.string().url(),
});
export type ShareMeetingResponse = z.infer<typeof ShareMeetingResponseSchema>;

export const RegenerateMeetingResponseSchema = z.object({
  id: z.string().min(1),
  status: z.literal("finalizing"),
});
export type RegenerateMeetingResponse = z.infer<typeof RegenerateMeetingResponseSchema>;

export const SearchQuerySchema = z.object({
  q: z
    .string()
    .trim()
    .min(2, "Search query must be at least 2 characters")
    .max(200, "Search query must be at most 200 characters"),
  limit: z.preprocess(
    (val) => (val === "" || val === undefined ? undefined : val),
    z.coerce.number().int().min(1).max(50).default(20),
  ),
});
export type SearchQuery = z.infer<typeof SearchQuerySchema>;

export const SearchSnippetPartSchema = z.object({
  text: z.string(),
  match: z.boolean(),
});
export type SearchSnippetPart = z.infer<typeof SearchSnippetPartSchema>;

export const SearchResultItemSchema = z.object({
  meetingId: z.string().min(1),
  title: z.string().min(1),
  createdAt: z.string().min(1),
  status: MeetingStatusSchema,
  snippet: z.array(SearchSnippetPartSchema),
});
export type SearchResultItem = z.infer<typeof SearchResultItemSchema>;

export const SearchResponseSchema = z.object({
  results: z.array(SearchResultItemSchema),
});
export type SearchResponse = z.infer<typeof SearchResponseSchema>;

export const SharedMeetingViewSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  status: MeetingStatusSchema,
  source: MeetingSourceSchema,
  language: z.string().min(1),
  startedAt: z.string().min(1),
  endedAt: z.string().nullable(),
  durationMs: z.number().nonnegative().nullable(),
  summary: z.string().nullable(),
  createdAt: z.string().min(1),
  segments: z.array(MeetingSegmentSchema),
  decisions: z.array(DecisionRecordSchema),
  actionItems: z.array(ActionItemRecordSchema),
  speakerNames: SpeakerNameMapSchema,
});
export type SharedMeetingView = z.infer<typeof SharedMeetingViewSchema>;

export const HealthResponseSchema = z.object({
  status: z.literal("ok"),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const ApiErrorSchema = z.object({
  error: z.string(),
  message: z.string(),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;
