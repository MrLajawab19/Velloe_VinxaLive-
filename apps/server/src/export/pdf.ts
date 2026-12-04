import fs from "node:fs";
import path from "node:path";
import {
  collapseSingleLine,
  formatDurationHuman,
  formatMeetingSourceDisplay,
  formatNotesLanguageLabel,
  formatSpokenLanguageLabel,
  formatTranscriptLineParts,
  hasCompleteEnglishTranslation,
  isPdfNotesLanguageSupported,
  type MeetingDetail,
  resolveSpeakerDisplayName,
  type TranscriptExportMode,
} from "@vinxa/shared";
import PDFDocument from "pdfkit";
import { REPO_ROOT } from "../env.js";

export class PdfUnsupportedLanguageError extends Error {
  constructor(readonly notesLanguage: string) {
    const label = formatNotesLanguageLabel(notesLanguage);
    super(
      `PDF export is not available for ${label} notes because the bundled fonts only cover Latin and Devanagari scripts. Use Markdown export or copy from the web page instead.`,
    );
    this.name = "PdfUnsupportedLanguageError";
  }
}

export type FontScript = "latin" | "devanagari";

export interface ScriptRun {
  script: FontScript;
  text: string;
}

export interface PdfFontSet {
  latinRegular: string;
  latinBold: string;
  devanagariRegular: string;
  devanagariBold: string;
  licenseFile: string;
}

export function getPdfFontPaths(
  fontDir = path.resolve(REPO_ROOT, "apps/server/assets/fonts"),
): PdfFontSet {
  return {
    latinRegular: path.resolve(fontDir, "NotoSans-Regular.ttf"),
    latinBold: path.resolve(fontDir, "NotoSans-Bold.ttf"),
    devanagariRegular: path.resolve(fontDir, "NotoSansDevanagari-Regular.ttf"),
    devanagariBold: path.resolve(fontDir, "NotoSansDevanagari-Bold.ttf"),
    licenseFile: path.resolve(fontDir, "OFL.txt"),
  };
}

export interface GeneratePdfLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface GeneratePdfOptions {
  fontDir?: string;
  compress?: boolean;
  transcriptMode?: TranscriptExportMode;
  logger?: GeneratePdfLogger;
  onRenderText?: (text: string, script: FontScript) => void;
  onPageFooter?: (pageNumber: number, totalPages: number) => void;
}

const FONT_LATIN_REGULAR = "NotoSans";
const FONT_LATIN_BOLD = "NotoSansBold";
const FONT_DEVANAGARI_REGULAR = "NotoSansDevanagari";
const FONT_DEVANAGARI_BOLD = "NotoSansDevanagariBold";

const ZWNJ = 0x200c;
const ZWJ = 0x200d;

function isDevanagariCodePoint(code: number): boolean {
  return (
    (code >= 0x0900 && code <= 0x097f) ||
    (code >= 0xa8e0 && code <= 0xa8ff) ||
    (code >= 0x1cd0 && code <= 0x1cff)
  );
}

function isWinAnsiSafe(code: number): boolean {
  if (code >= 0x20 && code <= 0x7e) {
    return true;
  }
  return code >= 0xa0 && code <= 0xff;
}

function isAttachableNeutral(code: number, ch: string): boolean {
  if (code === ZWNJ || code === ZWJ) {
    return true;
  }
  if (ch === " ") {
    return true;
  }
  // ASCII digits and common ASCII punctuation.
  if (code >= 0x30 && code <= 0x39) {
    return true;
  }
  if (
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  ) {
    return true;
  }
  // Common typographic punctuation (dashes, smart quotes, ellipsis, bullet).
  return (
    code === 0x2013 ||
    code === 0x2014 ||
    code === 0x2018 ||
    code === 0x2019 ||
    code === 0x201c ||
    code === 0x201d ||
    code === 0x2022 ||
    code === 0x2026
  );
}

function isLatinSupportedByNotoSans(code: number): boolean {
  // Latin (ASCII + Supplement + Extended A/B), IPA, Spacing Modifiers, Combining Diacritics, Greek, Cyrillic
  if (code >= 0x0020 && code <= 0x052f) {
    return true;
  }
  // Latin Extended Additional, General Punctuation (excluding ZWNJ/ZWJ handled separately), Currency, Letterlike
  if (code >= 0x1e00 && code <= 0x214f) {
    return true;
  }
  // Non-breaking space and soft Latin punctuation already in 0xA0..0xFF
  return false;
}

/**
 * Splits a line into script runs so spaces, digits, punctuation, ZWNJ (U+200C), and ZWJ (U+200D)
 * stay attached to the active/neighboring script run and never break Devanagari conjuncts.
 * Characters unsupported by the active font set are replaced with "?".
 */
export function splitTextByScriptRuns(rawText: string, fontsLoaded: boolean): ScriptRun[] {
  const collapsed = collapseSingleLine(rawText);
  if (!collapsed) {
    return [];
  }

  const runs: ScriptRun[] = [];
  let currentScript: FontScript | null = null;
  let currentBuf = "";
  let pendingNeutral = "";

  for (const ch of collapsed) {
    const code = ch.codePointAt(0);
    if (code === undefined) {
      continue;
    }

    if (!fontsLoaded) {
      const safeChar = isWinAnsiSafe(code) ? ch : "?";
      currentScript = "latin";
      currentBuf += safeChar;
      continue;
    }

    if (isDevanagariCodePoint(code)) {
      if (currentScript === null) {
        currentScript = "devanagari";
        currentBuf = `${pendingNeutral}${ch}`;
        pendingNeutral = "";
      } else if (currentScript === "devanagari") {
        currentBuf += ch;
      } else {
        if (currentBuf) {
          runs.push({ script: currentScript, text: currentBuf });
        }
        currentScript = "devanagari";
        currentBuf = ch;
      }
      continue;
    }

    if (isAttachableNeutral(code, ch)) {
      if (currentScript !== null) {
        currentBuf += ch;
      } else {
        pendingNeutral += ch;
      }
      continue;
    }

    if (isLatinSupportedByNotoSans(code)) {
      if (currentScript === null) {
        currentScript = "latin";
        currentBuf = `${pendingNeutral}${ch}`;
        pendingNeutral = "";
      } else if (currentScript === "latin") {
        currentBuf += ch;
      } else {
        if (currentBuf) {
          runs.push({ script: currentScript, text: currentBuf });
        }
        currentScript = "latin";
        currentBuf = ch;
      }
      continue;
    }

    // Unsupported codepoint (for example emoji or CJK not present in bundled Noto Sans fonts)
    if (currentScript !== null) {
      currentBuf += "?";
    } else {
      pendingNeutral += "?";
    }
  }

  if (currentScript !== null && currentBuf) {
    runs.push({ script: currentScript, text: currentBuf });
  } else if (pendingNeutral) {
    runs.push({ script: "latin", text: pendingNeutral });
  }

  return runs;
}

/**
 * Generates an in-memory PDF buffer for a completed (or notes_failed) meeting.
 */
export async function generateMeetingPdfBuffer(
  meeting: MeetingDetail,
  options: GeneratePdfOptions = {},
): Promise<Buffer> {
  const notesLang = meeting.notesLanguage ?? "en";
  if (!isPdfNotesLanguageSupported(notesLang)) {
    throw new PdfUnsupportedLanguageError(notesLang);
  }
  const safeTitle = collapseSingleLine(meeting.title) || "Untitled meeting";

  const doc = new PDFDocument({
    size: "A4",
    margin: 50,
    bufferPages: true,
    compress: options.compress ?? true,
    info: {
      Title: safeTitle,
      Producer: "Vinxa Live",
    },
  });

  const chunks: Buffer[] = [];
  const pdfPromise = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    doc.on("end", () => {
      resolve(Buffer.concat(chunks));
    });
    doc.on("error", (err: Error) => {
      reject(err);
    });
  });

  let fontsLoaded = false;
  const fontPaths = getPdfFontPaths(options.fontDir);
  try {
    const requiredFiles = [
      fontPaths.latinRegular,
      fontPaths.latinBold,
      fontPaths.devanagariRegular,
      fontPaths.devanagariBold,
    ];
    for (const filePath of requiredFiles) {
      if (!fs.existsSync(filePath)) {
        throw new Error(`Missing PDF font file: ${path.basename(filePath)}`);
      }
    }
    doc.registerFont(FONT_LATIN_REGULAR, fontPaths.latinRegular);
    doc.registerFont(FONT_LATIN_BOLD, fontPaths.latinBold);
    doc.registerFont(FONT_DEVANAGARI_REGULAR, fontPaths.devanagariRegular);
    doc.registerFont(FONT_DEVANAGARI_BOLD, fontPaths.devanagariBold);
    fontsLoaded = true;
  } catch (err) {
    const errorClass = err instanceof Error ? err.name : "Error";
    options.logger?.warn(
      { meetingId: meeting.id, errorClass },
      "Falling back to built-in Helvetica font for PDF export",
    );
  }

  const pickFont = (script: FontScript, bold: boolean): string => {
    if (!fontsLoaded) {
      return bold ? "Helvetica-Bold" : "Helvetica";
    }
    if (script === "devanagari") {
      return bold ? FONT_DEVANAGARI_BOLD : FONT_DEVANAGARI_REGULAR;
    }
    return bold ? FONT_LATIN_BOLD : FONT_LATIN_REGULAR;
  };

  const writeStyledRuns = (
    text: string,
    opts: {
      fontSize: number;
      bold?: boolean;
      color?: string;
      indent?: number;
      lineGap?: number;
      paragraphGap?: number;
    },
  ): void => {
    const runs = splitTextByScriptRuns(text, fontsLoaded);
    if (runs.length === 0) {
      return;
    }
    const bold = opts.bold ?? false;
    const indent = opts.indent ?? 0;
    const lineGap = opts.lineGap ?? 2;
    const xStart = doc.page.margins.left + indent;
    const width = doc.page.width - doc.page.margins.left - doc.page.margins.right - indent;

    doc.fillColor(opts.color ?? "#111827").fontSize(opts.fontSize);

    for (let i = 0; i < runs.length; i += 1) {
      const run = runs[i]!;
      const isFirst = i === 0;
      const isLast = i === runs.length - 1;
      options.onRenderText?.(run.text, run.script);

      doc.font(pickFont(run.script, bold));
      if (isFirst) {
        doc.text(run.text, xStart, doc.y, {
          width,
          lineGap,
          continued: !isLast,
          paragraphGap: isLast ? (opts.paragraphGap ?? 0) : 0,
        });
      } else {
        doc.text(run.text, {
          lineGap,
          continued: !isLast,
          paragraphGap: isLast ? (opts.paragraphGap ?? 0) : 0,
        });
      }
    }
  };

  const writeHeading = (heading: string): void => {
    if (doc.y > doc.page.height - doc.page.margins.bottom - 60) {
      doc.addPage();
    } else {
      doc.moveDown(0.5);
    }
    writeStyledRuns(heading, {
      fontSize: 13,
      bold: true,
      color: "#111827",
      paragraphGap: 4,
    });
  };

  if (meeting.isDemo) {
    writeStyledRuns("Demo recording (simulated conversation)", {
      fontSize: 10,
      bold: true,
      color: "#b45309",
      paragraphGap: 4,
    });
  }

  // Document title
  writeStyledRuns(safeTitle, {
    fontSize: 20,
    bold: true,
    color: "#09090b",
    paragraphGap: 6,
  });

  const hasFullTranslation = hasCompleteEnglishTranslation(meeting);
  const effectiveTranscriptMode: TranscriptExportMode =
    options.transcriptMode === "en" && hasFullTranslation
      ? "en"
      : options.transcriptMode === undefined && hasFullTranslation
        ? "en"
        : "original";
  const transcriptLabel =
    effectiveTranscriptMode === "en" ? "English translation" : "Original (as spoken)";

  // Metadata
  const metadataLines = [
    `Date: ${collapseSingleLine(meeting.startedAt)}`,
    `Duration: ${formatDurationHuman(meeting.durationMs)}`,
    `Source: ${formatMeetingSourceDisplay(meeting.source, meeting.isDemo)}`,
    `Language: ${collapseSingleLine(formatSpokenLanguageLabel(meeting.language)) || "unknown"}`,
    `Notes language: ${collapseSingleLine(formatNotesLanguageLabel(meeting.notesLanguage ?? "en")) || "English"}`,
    `Transcript: ${transcriptLabel}`,
  ];
  for (const meta of metadataLines) {
    writeStyledRuns(meta, {
      fontSize: 10,
      color: "#4b5563",
      lineGap: 1,
      paragraphGap: 2,
    });
  }

  const notesUnavailable = meeting.status === "notes_failed" || !meeting.summary;

  // Summary
  writeHeading("Summary");
  writeStyledRuns(notesUnavailable ? "Notes unavailable." : (meeting.summary ?? ""), {
    fontSize: 11,
    color: "#1f2937",
    lineGap: 3,
    paragraphGap: 6,
  });

  // Decisions
  writeHeading("Decisions");
  if (notesUnavailable) {
    writeStyledRuns("Notes unavailable.", {
      fontSize: 11,
      color: "#4b5563",
      paragraphGap: 6,
    });
  } else if (meeting.decisions.length === 0) {
    writeStyledRuns("None recorded", {
      fontSize: 11,
      color: "#4b5563",
      paragraphGap: 6,
    });
  } else {
    for (const decision of meeting.decisions) {
      writeStyledRuns(`• ${decision.text}`, {
        fontSize: 11,
        color: "#1f2937",
        indent: 8,
        lineGap: 2,
        paragraphGap: 4,
      });
    }
  }

  // Action items
  writeHeading("Action items");
  if (notesUnavailable) {
    writeStyledRuns("Notes unavailable.", {
      fontSize: 11,
      color: "#4b5563",
      paragraphGap: 6,
    });
  } else if (meeting.actionItems.length === 0) {
    writeStyledRuns("None recorded", {
      fontSize: 11,
      color: "#4b5563",
      paragraphGap: 6,
    });
  } else {
    for (const item of meeting.actionItems) {
      const rawOwner = item.owner
        ? resolveSpeakerDisplayName(meeting.speakerNames, item.owner)
        : "";
      const ownerLabel = rawOwner ? collapseSingleLine(rawOwner) : "Unassigned";
      writeStyledRuns(`[ ] ${item.text} (${ownerLabel || "Unassigned"})`, {
        fontSize: 11,
        color: "#1f2937",
        indent: 8,
        lineGap: 2,
        paragraphGap: 4,
      });
    }
  }

  // Transcript
  writeHeading("Transcript");
  if (meeting.segments.length === 0) {
    writeStyledRuns("No transcript segments recorded.", {
      fontSize: 10.5,
      color: "#4b5563",
      paragraphGap: 4,
    });
  } else {
    for (const seg of meeting.segments) {
      const segText = effectiveTranscriptMode === "en" ? (seg.textEn ?? seg.text) : seg.text;
      const parts = formatTranscriptLineParts({
        startMs: seg.startMs,
        speaker: seg.speaker,
        speakerNames: meeting.speakerNames,
        text: segText,
      });
      const displaySpeaker = collapseSingleLine(parts.speaker) || "Speaker";
      const lineText = `${parts.timestamp} ${displaySpeaker}: ${parts.text}`;
      writeStyledRuns(lineText, {
        fontSize: 10.5,
        color: "#111827",
        lineGap: 2,
        paragraphGap: 4,
      });
    }
  }

  // Render footers ("Page X of Y") across all buffered pages.
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    const pageNumber = i - range.start + 1;
    doc.switchToPage(i);
    const prevBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const footerText = `Page ${pageNumber} of ${range.count}`;
    options.onPageFooter?.(pageNumber, range.count);
    doc
      .font(pickFont("latin", false))
      .fontSize(9)
      .fillColor("#6b7280")
      .text(footerText, doc.page.margins.left, doc.page.height - 35, {
        width: doc.page.width - doc.page.margins.left - doc.page.margins.right,
        align: "center",
      });
    doc.page.margins.bottom = prevBottom;
  }

  doc.end();
  return pdfPromise;
}
