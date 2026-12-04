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

export const SPEAKER_KEY_REGEX = /^Speaker \d+$/;

function isDevanagariCodePoint(cp: number): boolean {
  return cp >= 0x0900 && cp <= 0x097f;
}

/**
 * Strips C0/DEL control chars, Unicode Bidi overrides/isolates, BOM/ZWSP,
 * and stray ZWNJ/ZWJ outside Devanagari words, then collapses whitespace and trims.
 */
export function sanitizeSingleLineInput(raw: string): string {
  // Replace whitespace-like control chars (\t, \n, \r, \v, \f) with spaces first
  // so words separated by newlines don't concatenate.
  const pre = raw.replace(/[\t\n\r\v\f]/g, " ");
  const chars = Array.from(pre);
  const kept: string[] = [];

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const cp = ch.codePointAt(0)!;

    // Strip C0 (0x0000..0x001F) and DEL (0x007F) and C1 (0x0080..0x009F)
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) {
      continue;
    }

    // Strip Bidi overrides/isolates/marks and BOM/ZWSP
    if (
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2066 && cp <= 0x2069) ||
      cp === 0x200e ||
      cp === 0x200f ||
      cp === 0x061c ||
      cp === 0xfeff ||
      cp === 0x200b
    ) {
      continue;
    }

    // Keep ZWNJ (0x200C) and ZWJ (0x200D) only when strictly inside Devanagari words.
    if (cp === 0x200c || cp === 0x200d) {
      const prevCp = i > 0 ? chars[i - 1]!.codePointAt(0)! : -1;
      const nextCp = i + 1 < chars.length ? chars[i + 1]!.codePointAt(0)! : -1;
      if (isDevanagariCodePoint(prevCp) && isDevanagariCodePoint(nextCp)) {
        kept.push(ch);
      }
      continue;
    }

    kept.push(ch);
  }

  return kept.join("").replace(/\s+/g, " ").trim();
}

export const SpeakerRefinementStatusSchema = z.enum(["pending", "done", "skipped", "failed"]);
export type SpeakerRefinementStatus = z.infer<typeof SpeakerRefinementStatusSchema>;

export const MeetingSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  status: MeetingStatusSchema,
  source: MeetingSourceSchema,
  isDemo: z.boolean().default(false),
  language: z.string().min(1),
  consentAt: z.string().min(1),
  startedAt: z.string().min(1),
  endedAt: z.string().nullable(),
  durationMs: z.number().nonnegative().nullable(),
  summary: z.string().nullable(),
  lastNotesError: z.string().nullable().default(null),
  speakerRefinement: SpeakerRefinementStatusSchema.nullable().default(null),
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
    demo: z.boolean().default(false),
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

export const SpeakerDisplayNameInputSchema = z
  .string()
  .transform(sanitizeSingleLineInput)
  .pipe(
    z
      .string()
      .min(1, "Speaker name must be 1 to 50 characters")
      .max(50, "Speaker name must be 1 to 50 characters"),
  );

export const UpdateMeetingBodySchema = z
  .object({
    title: z
      .string()
      .transform(sanitizeSingleLineInput)
      .pipe(
        z
          .string()
          .min(1, "Title must be 1 to 120 characters")
          .max(120, "Title must be 1 to 120 characters"),
      )
      .optional(),
    speakerNames: z
      .record(
        z.string().regex(SPEAKER_KEY_REGEX, "Speaker key must match 'Speaker N'"),
        z.union([SpeakerDisplayNameInputSchema, z.null()]),
      )
      .superRefine((val, ctx) => {
        const keys = Object.getOwnPropertyNames(val);
        const seenNames = new Map<string, string>();
        for (const key of keys) {
          if (!SPEAKER_KEY_REGEX.test(key)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [key],
              message: "Speaker key must match 'Speaker N'",
            });
            continue;
          }
          const display = val[key];
          if (typeof display === "string") {
            const normalized = display.toLowerCase();
            const prevKey = seenNames.get(normalized);
            if (prevKey && prevKey !== key) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: [key],
                message: `Duplicate speaker name "${display}"`,
              });
            } else {
              seenNames.set(normalized, key);
            }
          }
        }
      })
      .optional(),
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
  isDemo: z.boolean().default(false),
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

export const HealthProvidersSchema = z.object({
  stt: z.string().min(1),
  llm: z.string().min(1),
});
export type HealthProviders = z.infer<typeof HealthProvidersSchema>;

export const HealthResponseSchema = z.object({
  status: z.literal("ok"),
  providers: HealthProvidersSchema,
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const ApiErrorSchema = z.object({
  error: z.string(),
  message: z.string(),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;

export const ASK_NOT_FOUND_MESSAGE = "I couldn't find that in your saved meetings.";
export const ASK_MOCK_PASSAGES_MESSAGE =
  "Mock mode: showing matching passages only (no AI answer).";

export const AskRequestBodySchema = z
  .object({
    question: z
      .string()
      .transform(sanitizeSingleLineInput)
      .pipe(
        z
          .string()
          .min(3, "Question must be 3 to 500 characters")
          .max(500, "Question must be 3 to 500 characters"),
      ),
    meetingId: z.string().trim().min(1, "meetingId cannot be empty").optional(),
    save: z.boolean().optional().default(false),
  })
  .strict();
export type AskRequestBody = z.infer<typeof AskRequestBodySchema>;

export const AskSourceSchema = z.object({
  sourceId: z.string().min(1),
  meetingId: z.string().min(1),
  meetingTitle: z.string().min(1),
  idx: z.number().int().nonnegative(),
  startMs: z.number().nonnegative(),
  speaker: z.string().min(1),
  text: z.string(),
});
export type AskSource = z.infer<typeof AskSourceSchema>;

export const AskModeSchema = z.enum(["ai", "passages_only"]);
export type AskMode = z.infer<typeof AskModeSchema>;

export const AskResponseSchema = z.object({
  found: z.boolean(),
  answer: z.string().nullable(),
  mode: AskModeSchema,
  sources: z.array(AskSourceSchema),
});
export type AskResponse = z.infer<typeof AskResponseSchema>;

export const LlmAskOutputSchema = z.object({
  found: z.boolean(),
  answer: z.string().max(1200),
  citedSourceIds: z.array(z.string().min(1)).max(8),
});
export type LlmAskOutput = z.infer<typeof LlmAskOutputSchema>;

export const ChatRoleSchema = z.enum(["user", "assistant"]);
export type ChatRole = z.infer<typeof ChatRoleSchema>;

export const ChatQuerySchema = z.object({
  meetingId: z.string().trim().min(1, "meetingId cannot be empty").optional(),
});
export type ChatQuery = z.infer<typeof ChatQuerySchema>;

export const ChatMessageSchema = z.object({
  id: z.string().min(1),
  pairId: z.string().min(1),
  meetingId: z.string().nullable(),
  role: ChatRoleSchema,
  content: z.string(),
  mode: AskModeSchema.nullable(),
  found: z.boolean().nullable(),
  createdAt: z.string().min(1),
  sources: z.array(AskSourceSchema),
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const ChatHistoryResponseSchema = z.object({
  messages: z.array(ChatMessageSchema),
});
export type ChatHistoryResponse = z.infer<typeof ChatHistoryResponseSchema>;
