import { z } from "zod";

export const SttResultSchema = z.object({
  text: z.string(),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  speaker: z.string().min(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
});

export type SttResult = z.infer<typeof SttResultSchema>;

export const MeetingSourceSchema = z.enum(["mic", "tab", "both", "google_meet_bot"]);
export type MeetingSource = z.infer<typeof MeetingSourceSchema>;

export const BotProviderSchema = z.enum(["mock", "recall"]);
export type BotProvider = z.infer<typeof BotProviderSchema>;

export const BotStatusSchema = z.enum([
  "queued",
  "joining",
  "in_waiting_room",
  "in_call_not_recording",
  "recording",
  "call_ended",
  "transcript_processing",
  "done",
  "failed",
]);
export type BotStatus = z.infer<typeof BotStatusSchema>;

export const BotTranscriptStatusSchema = z.enum([
  "pending",
  "processing",
  "done",
  "incomplete",
  "failed",
]);
export type BotTranscriptStatus = z.infer<typeof BotTranscriptStatusSchema>;

export const BotMediaDeletionStatusSchema = z.enum([
  "pending",
  "deleted",
  "failed",
  "not_applicable",
]);
export type BotMediaDeletionStatus = z.infer<typeof BotMediaDeletionStatusSchema>;

export const MeetingParticipantSchema = z.object({
  id: z.string().min(1),
  meetingId: z.string().min(1),
  platformParticipantId: z.string().min(1),
  speakerKey: z.string().min(1),
  displayName: z.string().nullable().default(null),
  isHost: z.boolean().default(false),
  joinedAt: z.string().nullable().default(null),
  leftAt: z.string().nullable().default(null),
});
export type MeetingParticipant = z.infer<typeof MeetingParticipantSchema>;

const GOOGLE_MEET_CODE_REGEX = /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/i;
const GOOGLE_MEET_LOOKUP_REGEX = /^\/lookup\/[A-Za-z0-9_-]{4,64}$/;

/**
 * Validates and canonicalizes a Google Meet URL to https://meet.google.com/<code>
 * without query parameters, fragments, or userinfo, returning null if invalid.
 */
export function parseSafeGoogleMeetUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") {
    return null;
  }
  if (url.username || url.password || url.port) {
    return null;
  }
  if (url.hostname.toLowerCase() !== "meet.google.com") {
    return null;
  }
  const normalizedPath = url.pathname.replace(/\/+$/, "");
  if (
    !GOOGLE_MEET_CODE_REGEX.test(normalizedPath) &&
    !GOOGLE_MEET_LOOKUP_REGEX.test(normalizedPath)
  ) {
    return null;
  }
  return `https://meet.google.com${normalizedPath}`;
}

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
  participantId: z.string().nullable().default(null),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  text: z.string(),
  textEn: z.string().nullable().default(null),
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

export const TranslationStatusSchema = z.enum(["pending", "done", "skipped", "failed"]);
export type TranslationStatus = z.infer<typeof TranslationStatusSchema>;

export const TranscriptExportModeSchema = z.enum(["en", "original"]);
export type TranscriptExportMode = z.infer<typeof TranscriptExportModeSchema>;

export const ExportTranscriptQuerySchema = z.object({
  transcript: TranscriptExportModeSchema.optional(),
});
export type ExportTranscriptQuery = z.infer<typeof ExportTranscriptQuerySchema>;

export const TranslationBatchItemSchema = z.object({
  idx: z.number().int().nonnegative(),
  textEn: z.string().trim(),
});
export type TranslationBatchItem = z.infer<typeof TranslationBatchItemSchema>;

export const TranslationBatchOutputSchema = z.object({
  translations: z.array(TranslationBatchItemSchema),
});
export type TranslationBatchOutput = z.infer<typeof TranslationBatchOutputSchema>;

export const TranslateMeetingResponseSchema = z.object({
  id: z.string().min(1),
  translationStatus: z.literal("pending"),
});
export type TranslateMeetingResponse = z.infer<typeof TranslateMeetingResponseSchema>;

export function hasCompleteEnglishTranslation(meeting: {
  translationStatus?: TranslationStatus | null;
  segments: readonly Pick<MeetingSegment, "text" | "textEn">[];
}): boolean {
  if (meeting.translationStatus !== "done" || meeting.segments.length === 0) {
    return false;
  }
  return meeting.segments.every(
    (seg) => !seg.text.trim() || (seg.textEn !== null && seg.textEn.trim().length > 0),
  );
}

export const SPOKEN_LANGUAGES = ["en", "hi", "multi"] as const;
export const SpokenLanguageSchema = z.enum(SPOKEN_LANGUAGES);
export type SpokenLanguage = z.infer<typeof SpokenLanguageSchema>;

export interface SpokenLanguageMeta {
  readonly code: SpokenLanguage;
  readonly label: string;
  readonly note?: string;
  readonly deepgramLanguage: "en" | "hi" | "multi";
}

export const SPOKEN_LANGUAGE_META: Record<SpokenLanguage, SpokenLanguageMeta> = {
  en: {
    code: "en",
    label: "English",
    deepgramLanguage: "en",
  },
  hi: {
    code: "hi",
    label: "Hindi",
    note: "Hindi words may appear in Devanagari script; lag can be higher than English-only.",
    deepgramLanguage: "hi",
  },
  multi: {
    code: "multi",
    label: "Hindi + English (mixed)",
    note: "Hindi words may appear in Devanagari script; lag can be higher than English-only.",
    deepgramLanguage: "multi",
  },
};

export interface MappedSpokenLanguageParams {
  model: string;
  language: string;
}

/**
 * Pure single source of truth mapping a spoken-language mode to STT provider parameters
 * for both streaming (/v1/listen WebSocket) and pre-recorded batch refinement.
 */
export function mapSpokenLanguageToProviderParams(
  mode: SpokenLanguage,
  provider: string,
): MappedSpokenLanguageParams {
  const parsedMode = SpokenLanguageSchema.parse(mode);
  if (provider === "mock") {
    return { model: "mock", language: parsedMode };
  }
  if (provider === "deepgram") {
    return {
      model: "nova-3",
      language: SPOKEN_LANGUAGE_META[parsedMode].deepgramLanguage,
    };
  }
  throw new Error(`Unsupported STT provider "${provider}" for spoken language mapping`);
}

export function formatSpokenLanguageLabel(code: string): string {
  if (Object.prototype.hasOwnProperty.call(SPOKEN_LANGUAGE_META, code)) {
    return SPOKEN_LANGUAGE_META[code as SpokenLanguage].label;
  }
  return code;
}

export const NOTES_LANGUAGES = [
  "en",
  "hi",
  "hi-latn",
  "es",
  "fr",
  "de",
  "pt",
  "ja",
  "ko",
  "ar",
  "bn",
  "ta",
  "te",
] as const;
export const NotesLanguageSchema = z.enum(NOTES_LANGUAGES);
export type NotesLanguage = z.infer<typeof NotesLanguageSchema>;

export interface NotesLanguageMeta {
  readonly code: NotesLanguage;
  readonly label: string;
  readonly promptDescription: string;
  readonly pdfSupported: boolean;
}

export const NOTES_LANGUAGE_META: Record<NotesLanguage, NotesLanguageMeta> = {
  en: {
    code: "en",
    label: "English",
    promptDescription: "English",
    pdfSupported: true,
  },
  hi: {
    code: "hi",
    label: "Hindi",
    promptDescription: "Hindi (Devanagari script)",
    pdfSupported: true,
  },
  "hi-latn": {
    code: "hi-latn",
    label: "Hinglish (Roman script)",
    promptDescription: "Hindi written in Latin letters mixed naturally with English words",
    pdfSupported: true,
  },
  es: {
    code: "es",
    label: "Spanish",
    promptDescription: "Spanish",
    pdfSupported: true,
  },
  fr: {
    code: "fr",
    label: "French",
    promptDescription: "French",
    pdfSupported: true,
  },
  de: {
    code: "de",
    label: "German",
    promptDescription: "German",
    pdfSupported: true,
  },
  pt: {
    code: "pt",
    label: "Portuguese",
    promptDescription: "Portuguese",
    pdfSupported: true,
  },
  ja: {
    code: "ja",
    label: "Japanese",
    promptDescription: "Japanese",
    pdfSupported: false,
  },
  ko: {
    code: "ko",
    label: "Korean",
    promptDescription: "Korean",
    pdfSupported: false,
  },
  ar: {
    code: "ar",
    label: "Arabic",
    promptDescription: "Arabic",
    pdfSupported: false,
  },
  bn: {
    code: "bn",
    label: "Bengali",
    promptDescription: "Bengali",
    pdfSupported: false,
  },
  ta: {
    code: "ta",
    label: "Tamil",
    promptDescription: "Tamil",
    pdfSupported: false,
  },
  te: {
    code: "te",
    label: "Telugu",
    promptDescription: "Telugu",
    pdfSupported: false,
  },
};

export function formatNotesLanguageLabel(code: string): string {
  if (Object.prototype.hasOwnProperty.call(NOTES_LANGUAGE_META, code)) {
    return NOTES_LANGUAGE_META[code as NotesLanguage].label;
  }
  return code;
}

export function isPdfNotesLanguageSupported(code: string): boolean {
  if (Object.prototype.hasOwnProperty.call(NOTES_LANGUAGE_META, code)) {
    return NOTES_LANGUAGE_META[code as NotesLanguage].pdfSupported;
  }
  return true;
}

export const FolderNameInputSchema = z
  .string()
  .transform(sanitizeSingleLineInput)
  .pipe(
    z
      .string()
      .min(1, "Folder name must be 1 to 80 characters")
      .max(80, "Folder name must be 1 to 80 characters"),
  );

export const FolderSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  createdAt: z.string().min(1),
  meetingCount: z.number().int().nonnegative().default(0),
});
export type Folder = z.infer<typeof FolderSchema>;

export const CreateFolderBodySchema = z
  .object({
    name: FolderNameInputSchema,
  })
  .strict();
export type CreateFolderBody = z.infer<typeof CreateFolderBodySchema>;

export const UpdateFolderBodySchema = z
  .object({
    name: FolderNameInputSchema,
  })
  .strict();
export type UpdateFolderBody = z.infer<typeof UpdateFolderBodySchema>;

export const ListFoldersResponseSchema = z.object({
  folders: z.array(FolderSchema),
});
export type ListFoldersResponse = z.infer<typeof ListFoldersResponseSchema>;

export const FolderIdParamsSchema = z.object({
  id: z.string().min(1),
});

export const MeetingSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  status: MeetingStatusSchema,
  source: MeetingSourceSchema,
  isDemo: z.boolean().default(false),
  language: z.string().min(1),
  notesLanguage: NotesLanguageSchema.default("en"),
  folderId: z.string().nullable().default(null),
  folderName: z.string().nullable().default(null),
  consentAt: z.string().min(1),
  startedAt: z.string().min(1),
  endedAt: z.string().nullable(),
  durationMs: z.number().nonnegative().nullable(),
  summary: z.string().nullable(),
  lastNotesError: z.string().nullable().default(null),
  speakerRefinement: SpeakerRefinementStatusSchema.nullable().default(null),
  translationStatus: TranslationStatusSchema.nullable().default(null),
  botProvider: BotProviderSchema.nullable().default(null),
  botStatus: BotStatusSchema.nullable().default(null),
  botErrorCode: z.string().nullable().default(null),
  botTranscriptStatus: BotTranscriptStatusSchema.nullable().default(null),
  botMediaDeletionStatus: BotMediaDeletionStatusSchema.nullable().default(null),
  botRealtimeMode: z.boolean().default(false),
  shareToken: z.string().nullable(),
  audioPath: z.string().nullable(),
  createdAt: z.string().min(1),
});
export type Meeting = z.infer<typeof MeetingSchema>;

export function isBotMeetingUnfinished(
  meeting: Pick<Meeting, "source" | "status" | "botStatus">,
): boolean {
  if (meeting.source !== "google_meet_bot") {
    return false;
  }
  if (meeting.status === "recording") {
    return true;
  }
  return (
    meeting.botStatus !== null && meeting.botStatus !== "done" && meeting.botStatus !== "failed"
  );
}

export const MeetingDetailSchema = MeetingSchema.extend({
  segments: z.array(MeetingSegmentSchema),
  decisions: z.array(DecisionRecordSchema),
  actionItems: z.array(ActionItemRecordSchema),
  speakerNames: SpeakerNameMapSchema,
  participants: z.array(MeetingParticipantSchema).default([]),
});
export type MeetingDetail = z.infer<typeof MeetingDetailSchema>;

export const CreateMeetingBodySchema = z
  .object({
    consent: z.literal(true),
    source: z.enum(["mic", "tab", "both"]),
    language: SpokenLanguageSchema.default("en"),
    notesLanguage: NotesLanguageSchema.default("en"),
    folderId: z.string().trim().min(1).nullable().optional(),
    demo: z.boolean().default(false),
  })
  .strict();
export type CreateMeetingBody = z.infer<typeof CreateMeetingBodySchema>;

export const CreateBotMeetingBodySchema = z
  .object({
    consent: z.literal(true),
    meetingUrl: z
      .string()
      .trim()
      .min(1, "Google Meet URL is required")
      .refine((val) => parseSafeGoogleMeetUrl(val) !== null, {
        message: "Enter a valid Google Meet link (https://meet.google.com/xxx-xxxx-xxx).",
      }),
    language: SpokenLanguageSchema.default("en"),
    notesLanguage: NotesLanguageSchema.default("en"),
    folderId: z.string().trim().min(1).nullable().optional(),
    demo: z.boolean().default(false),
  })
  .strict();
export type CreateBotMeetingBody = z.infer<typeof CreateBotMeetingBodySchema>;

export const CreateBotMeetingResponseSchema = z.object({
  id: z.string().min(1),
  botStatus: BotStatusSchema,
  botProvider: BotProviderSchema,
  botRealtimeMode: z.boolean(),
});
export type CreateBotMeetingResponse = z.infer<typeof CreateBotMeetingResponseSchema>;

export const BotStatusResponseSchema = z.object({
  id: z.string().min(1),
  status: MeetingStatusSchema,
  botProvider: BotProviderSchema.nullable(),
  botStatus: BotStatusSchema.nullable(),
  botErrorCode: z.string().nullable(),
  botTranscriptStatus: BotTranscriptStatusSchema.nullable(),
  botMediaDeletionStatus: BotMediaDeletionStatusSchema.nullable(),
  botRealtimeMode: z.boolean(),
  participants: z.array(MeetingParticipantSchema),
});
export type BotStatusResponse = z.infer<typeof BotStatusResponseSchema>;

export const BotSpokenLanguageCapabilitySchema = z.object({
  code: SpokenLanguageSchema,
  label: z.string(),
  enabled: z.boolean(),
  note: z.string().optional(),
  reason: z.string().optional(),
});

export const BotCapabilitiesResponseSchema = z.object({
  botProvider: BotProviderSchema,
  transcriptionProvider: z.string().min(1),
  realtimeWebhooksEnabled: z.boolean(),
  modeLabel: z.string().min(1),
  activeRealBotsCount: z.number().int().nonnegative(),
  maxActiveRealBots: z.number().int().positive(),
  spokenLanguages: z.array(BotSpokenLanguageCapabilitySchema),
});
export type BotCapabilitiesResponse = z.infer<typeof BotCapabilitiesResponseSchema>;

export const RegenerateMeetingBodySchema = z
  .object({
    notesLanguage: NotesLanguageSchema.optional(),
  })
  .strict();
export type RegenerateMeetingBody = z.infer<typeof RegenerateMeetingBodySchema>;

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
    folderId: z.string().trim().min(1, "folderId cannot be empty").nullable().optional(),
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
  .refine(
    (val) =>
      val.title !== undefined || val.speakerNames !== undefined || val.folderId !== undefined,
    {
      message: "At least one of title, folderId, or speakerNames must be provided",
    },
  );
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

export const SpokenLanguageCapabilitySchema = z.object({
  code: SpokenLanguageSchema,
  label: z.string(),
  enabled: z.boolean(),
  note: z.string().optional(),
  reason: z.string().optional(),
});
export type SpokenLanguageCapability = z.infer<typeof SpokenLanguageCapabilitySchema>;

export const LanguagesResponseSchema = z.object({
  spokenLanguages: z.array(SpokenLanguageCapabilitySchema),
  notesLanguages: z.array(
    z.object({
      code: NotesLanguageSchema,
      label: z.string(),
      pdfSupported: z.boolean(),
    }),
  ),
});
export type LanguagesResponse = z.infer<typeof LanguagesResponseSchema>;

export const SharedMeetingViewSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  status: MeetingStatusSchema,
  source: MeetingSourceSchema,
  isDemo: z.boolean().default(false),
  language: z.string().min(1),
  notesLanguage: NotesLanguageSchema.default("en"),
  translationStatus: TranslationStatusSchema.nullable().default(null),
  botTranscriptStatus: BotTranscriptStatusSchema.nullable().default(null),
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
  llmModel: z.string().optional(),
  embedding: z.string().optional(),
  embeddingModel: z.string().optional(),
  vectorDb: z.string().optional(),
  bot: BotProviderSchema.optional(),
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

export const AskRetrievalModeSchema = z.enum(["hybrid_vector", "keyword_fts", "full_transcript"]);
export type AskRetrievalMode = z.infer<typeof AskRetrievalModeSchema>;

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
    folderId: z.string().trim().min(1, "folderId cannot be empty").optional(),
    save: z.boolean().optional().default(false),
  })
  .strict()
  .refine((val) => !(val.meetingId !== undefined && val.folderId !== undefined), {
    message: "Specify either meetingId or folderId, not both",
  });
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
  retrievalMode: AskRetrievalModeSchema.optional(),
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

export const ChatQuerySchema = z
  .object({
    meetingId: z.string().trim().min(1, "meetingId cannot be empty").optional(),
    folderId: z.string().trim().min(1, "folderId cannot be empty").optional(),
  })
  .refine((val) => !(val.meetingId !== undefined && val.folderId !== undefined), {
    message: "Specify either meetingId or folderId, not both",
  });
export type ChatQuery = z.infer<typeof ChatQuerySchema>;

export const ChatMessageSchema = z.object({
  id: z.string().min(1),
  pairId: z.string().min(1),
  meetingId: z.string().nullable(),
  folderId: z.string().nullable().default(null),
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
