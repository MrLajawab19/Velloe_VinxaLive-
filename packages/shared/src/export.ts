import {
  formatNotesLanguageLabel,
  formatSpokenLanguageLabel,
  hasCompleteEnglishTranslation,
  type MeetingDetail,
  type MeetingSource,
  type TranscriptExportMode,
} from "./meeting.js";

const WINDOWS_RESERVED_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

const MAX_FILENAME_CHARS = 80;

/**
 * Formats millisecond offset as mm:ss.
 */
export function formatTimestampMmSs(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

/**
 * Formats a meeting duration in milliseconds into a human-readable string.
 */
export function formatDurationHuman(durationMs: number | null | undefined): string {
  if (
    durationMs === null ||
    durationMs === undefined ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0
  ) {
    return "0s";
  }
  const totalSeconds = Math.floor(durationMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, "0")}m ${String(seconds).padStart(2, "0")}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  return `${seconds}s`;
}

/**
 * Maps internal source codes to display labels for documents and exports.
 */
export function formatSourceLabel(source: MeetingSource): string {
  switch (source) {
    case "mic":
      return "Microphone";
    case "tab":
      return "Browser tab";
    case "both":
      return "Mic + Tab";
    case "google_meet_bot":
      return "Google Meet Bot";
  }
}

/**
 * Formats a meeting source honestly for UI, exports, and shared views, returning
 * "Simulated" for demo meetings regardless of internal source enum.
 */
export function formatMeetingSourceDisplay(source: MeetingSource, isDemo = false): string {
  if (isDemo) {
    return "Simulated";
  }
  return formatSourceLabel(source);
}

export const UNKNOWN_PARTIAL_SPEAKER_LABEL = "Speaker ?";

export interface TranscriptLineParts {
  timestamp: string;
  speaker: string;
  text: string;
}

/**
 * Formats a transcript line into consistent [mm:ss], resolved speaker display label, and text parts.
 * Partial lines use UNKNOWN_PARTIAL_SPEAKER_LABEL ("Speaker ?") when no speaker has been observed yet.
 */
export function formatTranscriptLineParts(input: {
  startMs: number;
  speaker?: string | null;
  speakerNames?: Record<string, string>;
  text: string;
  isPartial?: boolean;
}): TranscriptLineParts {
  const rawSpeaker = input.speaker?.trim() ?? "";
  const speaker = rawSpeaker
    ? input.speakerNames
      ? resolveSpeakerDisplayName(input.speakerNames, rawSpeaker)
      : rawSpeaker
    : input.isPartial
      ? UNKNOWN_PARTIAL_SPEAKER_LABEL
      : "Speaker 1";

  return {
    timestamp: `[${formatTimestampMmSs(input.startMs)}]`,
    speaker,
    text: input.text,
  };
}

/**
 * Formats a transcript line as "[mm:ss] Speaker Display Name: text".
 */
export function formatTranscriptLine(input: {
  startMs: number;
  speaker?: string | null;
  speakerNames?: Record<string, string>;
  text: string;
  isPartial?: boolean;
}): string {
  const parts = formatTranscriptLineParts(input);
  return `${parts.timestamp} ${parts.speaker}: ${parts.text}`;
}

/**
 * Resolves a speaker's custom display name safely from a speakerNames map.
 */
export function resolveSpeakerDisplayName(
  speakerNames: Record<string, string>,
  speakerKey: string,
): string {
  if (Object.prototype.hasOwnProperty.call(speakerNames, speakerKey)) {
    const mapped = speakerNames[speakerKey];
    if (mapped) {
      return mapped;
    }
  }
  return speakerKey;
}

/**
 * Collapses newlines, tabs, and ASCII control characters into single spaces so untrusted
 * user text remains strictly single-line.
 */
export function collapseSingleLine(text: string): string {
  // Replace control characters (U+0000-U+001F, U+007F) and whitespace runs with one space.
  let out = "";
  let prevSpace = false;
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    const isCtrl = code <= 0x1f || code === 0x7f;
    const isSpace = isCtrl || /\s/.test(ch);
    if (isSpace) {
      if (out.length > 0 && !prevSpace) {
        out += " ";
        prevSpace = true;
      }
    } else {
      out += ch;
      prevSpace = false;
    }
  }
  return out.trim();
}

/**
 * Escapes Markdown and HTML syntax characters in single-line untrusted text so it cannot
 * introduce headings, lists, links, images, tables, code spans, or raw HTML blocks.
 */
export function neutralizeMarkdownText(text: string): string {
  const single = collapseSingleLine(text);
  if (!single) {
    return "";
  }

  let escaped = single
    .replace(/\\/g, "\\\\")
    .replace(/!(?=\[)/g, "\\!")
    .replace(/([`*_[\]<>|~])/g, "\\$1");

  if (escaped.startsWith("#")) {
    escaped = `\\${escaped}`;
  } else if (escaped.startsWith("-") || escaped.startsWith("+")) {
    escaped = `\\${escaped}`;
  } else {
    escaped = escaped.replace(/^(\d+)\./, "$1\\.");
  }

  return escaped;
}

function encodeRfc5987Value(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*!]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function capCodepoints(value: string, maxCodepoints: number): string {
  return Array.from(value).slice(0, maxCodepoints).join("").trim();
}

function cleanBaseSegment(raw: string): string {
  // Strip path separators, quotes, semicolons, and Windows reserved punctuation first,
  // then normalize whitespace so cleanBaseSegment is idempotent.
  let clean = raw.replace(/[/\\<>:"|?*;\r\n]/g, " ");
  clean = collapseSingleLine(clean);
  clean = clean.replace(/^[.\s_-]+|[.\s_-]+$/g, "");
  clean = capCodepoints(clean, MAX_FILENAME_CHARS);
  clean = clean.replace(/^[.\s_-]+|[.\s_-]+$/g, "");
  if (!clean) {
    return "";
  }
  if (WINDOWS_RESERVED_NAMES.has(clean.toUpperCase())) {
    return `${clean}-notes`;
  }
  return clean;
}

export interface SanitizedExportFilename {
  asciiFilename: string;
  utf8Filename: string;
  contentDisposition: string;
}

/**
 * Produces a safe ASCII fallback filename, Unicode UTF-8 filename, and RFC 5987
 * Content-Disposition attachment header.
 */
export function sanitizeExportFilename(
  rawTitle: string,
  ext: "md" | "pdf",
): SanitizedExportFilename {
  const utf8Base = cleanBaseSegment(rawTitle) || "meeting-notes";

  // Build strict ASCII fallback filename safe for quotes/legacy clients.
  const rawAscii = utf8Base
    .normalize("NFKD")
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  let asciiBase = capCodepoints(rawAscii, MAX_FILENAME_CHARS).replace(/^[.-]+|[.-]+$/g, "");
  if (!asciiBase || WINDOWS_RESERVED_NAMES.has(asciiBase.toUpperCase())) {
    asciiBase = asciiBase ? `${asciiBase}-notes` : "meeting-notes";
  }

  const asciiFilename = `${asciiBase}.${ext}`;
  const utf8Filename = `${utf8Base}.${ext}`;
  const contentDisposition = `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodeRfc5987Value(utf8Filename)}`;

  return { asciiFilename, utf8Filename, contentDisposition };
}

/**
 * Extracts a safe attachment filename from a Content-Disposition header (preferring RFC 5987 filename*).
 */
export function parseContentDispositionFilename(
  header: string | null | undefined,
  fallbackName: string,
): string {
  if (!header) {
    return fallbackName;
  }

  const extMatch = /\.(md|pdf)$/i.exec(fallbackName);
  const fallbackExt = extMatch?.[1]?.toLowerCase() === "pdf" ? "pdf" : "md";

  const starMatch = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(header);
  if (starMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(starMatch[1].trim().replace(/^"|"$/g, ""));
      const safe = cleanBaseSegment(decoded.replace(/\.(md|pdf)$/i, ""));
      if (safe) {
        return `${safe}.${fallbackExt}`;
      }
    } catch {
      // Ignore malformed percent-encoding and try quoted filename fallback.
    }
  }

  const quotedMatch =
    /filename\s*=\s*"([^"\r\n]+)"/i.exec(header) ?? /filename\s*=\s*([^;\r\n]+)/i.exec(header);
  if (quotedMatch?.[1]) {
    const safe = cleanBaseSegment(quotedMatch[1].trim().replace(/\.(md|pdf)$/i, ""));
    if (safe) {
      return `${safe}.${fallbackExt}`;
    }
  }

  return fallbackName;
}

/**
 * Builds neutralized, structured Markdown export content for a meeting.
 */
export function buildMeetingMarkdown(
  meeting: MeetingDetail,
  options: { transcriptMode?: TranscriptExportMode } = {},
): string {
  const safeTitle = neutralizeMarkdownText(meeting.title) || "Untitled meeting";
  const dateDisplay = collapseSingleLine(meeting.startedAt);
  const durationDisplay = formatDurationHuman(meeting.durationMs);
  const sourceDisplay = formatMeetingSourceDisplay(meeting.source, meeting.isDemo);
  const languageDisplay =
    collapseSingleLine(formatSpokenLanguageLabel(meeting.language)) || "unknown";
  const notesLanguageDisplay =
    collapseSingleLine(formatNotesLanguageLabel(meeting.notesLanguage ?? "en")) || "English";
  const hasFullTranslation = hasCompleteEnglishTranslation(meeting);
  const effectiveTranscriptMode: TranscriptExportMode =
    options.transcriptMode === "en" && hasFullTranslation
      ? "en"
      : options.transcriptMode === undefined && hasFullTranslation
        ? "en"
        : "original";
  const transcriptLabel =
    effectiveTranscriptMode === "en" ? "English translation" : "Original (as spoken)";

  const lines: string[] = [
    ...(meeting.isDemo ? ["Demo recording (simulated conversation)", ""] : []),
    `# ${safeTitle}`,
    "",
    `- **Date:** ${neutralizeMarkdownText(dateDisplay)}`,
    `- **Duration:** ${neutralizeMarkdownText(durationDisplay)}`,
    `- **Source:** ${neutralizeMarkdownText(sourceDisplay)}`,
    `- **Language:** ${neutralizeMarkdownText(languageDisplay)}`,
    `- **Notes language:** ${neutralizeMarkdownText(notesLanguageDisplay)}`,
    `- **Transcript:** ${transcriptLabel}`,
    ...(meeting.botTranscriptStatus === "incomplete"
      ? [
          `- **Transcript status:** Incomplete (final provider artifact unavailable; preserved live segments)`,
        ]
      : []),
    "",
    "## Summary",
    "",
  ];

  const notesUnavailable = meeting.status === "notes_failed" || !meeting.summary;
  if (notesUnavailable) {
    lines.push("Notes unavailable.", "");
  } else {
    lines.push(neutralizeMarkdownText(meeting.summary ?? ""), "");
  }

  lines.push("## Decisions", "");
  if (notesUnavailable) {
    lines.push("Notes unavailable.", "");
  } else if (meeting.decisions.length === 0) {
    lines.push("None recorded", "");
  } else {
    for (const decision of meeting.decisions) {
      const text = neutralizeMarkdownText(decision.text);
      if (text) {
        lines.push(`- ${text}`);
      }
    }
    lines.push("");
  }

  lines.push("## Action items", "");
  if (notesUnavailable) {
    lines.push("Notes unavailable.", "");
  } else if (meeting.actionItems.length === 0) {
    lines.push("None recorded", "");
  } else {
    for (const item of meeting.actionItems) {
      const text = neutralizeMarkdownText(item.text);
      const rawOwner = item.owner
        ? resolveSpeakerDisplayName(meeting.speakerNames, item.owner)
        : "";
      const owner = rawOwner ? neutralizeMarkdownText(rawOwner) : "Unassigned";
      lines.push(`- [ ] ${text} (${owner || "Unassigned"})`);
    }
    lines.push("");
  }

  lines.push("## Transcript", "");
  if (meeting.segments.length === 0) {
    lines.push("No transcript segments recorded.");
  } else {
    for (const seg of meeting.segments) {
      const segText = effectiveTranscriptMode === "en" ? (seg.textEn ?? seg.text) : seg.text;
      const parts = formatTranscriptLineParts({
        startMs: seg.startMs,
        speaker: seg.speaker,
        speakerNames: meeting.speakerNames,
        text: segText,
      });
      const speaker = neutralizeMarkdownText(parts.speaker) || "Speaker";
      const text = neutralizeMarkdownText(parts.text);
      lines.push(`**${parts.timestamp} ${speaker}:** ${text}`);
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
