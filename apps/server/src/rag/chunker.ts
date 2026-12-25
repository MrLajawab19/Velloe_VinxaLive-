import { formatTranscriptLine, type MeetingDetail, resolveSpeakerDisplayName } from "@vinxa/shared";

export const RAG_CHUNK_TARGET_CHARS = 700;
export const RAG_CHUNK_MAX_SEGMENTS = 6;
export const RAG_CHUNK_OVERLAP_SEGMENTS = 1;

export interface RagTextChunk {
  chunkIndex: number;
  startIdx: number;
  endIdx: number;
  startMs: number;
  speaker: string;
  content: string;
  embeddingInput: string;
}

function formatSegmentWithOptionalTranslation(
  seg: MeetingDetail["segments"][number],
  speakerNames: MeetingDetail["speakerNames"],
): string {
  const translated = seg.textEn?.trim();
  const displayText =
    translated && translated !== seg.text.trim()
      ? `${seg.text} [English translation: ${translated}]`
      : seg.text;

  return formatTranscriptLine({
    startMs: seg.startMs,
    speaker: seg.speaker,
    speakerNames,
    text: displayText,
  });
}

/**
 * Splits a completed meeting's segments into overlapping semantic chunks for vector indexing.
 * Every chunk anchors strictly to an existing segment idx/timestamp for valid deep-link citations.
 */
export function chunkMeetingForRag(
  meeting: Pick<MeetingDetail, "title" | "summary" | "segments" | "speakerNames">,
  options?: {
    targetChars?: number;
    maxSegments?: number;
    overlapSegments?: number;
  },
): RagTextChunk[] {
  const segments = meeting.segments;
  if (segments.length === 0) {
    return [];
  }

  const targetChars = options?.targetChars ?? RAG_CHUNK_TARGET_CHARS;
  const maxSegments = options?.maxSegments ?? RAG_CHUNK_MAX_SEGMENTS;
  const overlapSegments = Math.max(0, options?.overlapSegments ?? RAG_CHUNK_OVERLAP_SEGMENTS);

  const lines = segments.map((seg) => ({
    seg,
    line: formatSegmentWithOptionalTranslation(seg, meeting.speakerNames),
    displaySpeaker: resolveSpeakerDisplayName(meeting.speakerNames, seg.speaker),
  }));

  const chunks: RagTextChunk[] = [];
  let start = 0;

  while (start < lines.length) {
    let end = start;
    let charCount = 0;

    while (end < lines.length && end - start < maxSegments) {
      const nextLen = lines[end]!.line.length + (end > start ? 1 : 0);
      if (end > start && charCount + nextLen > targetChars) {
        break;
      }
      charCount += nextLen;
      end += 1;
    }

    const slice = lines.slice(start, end);
    const anchor = slice[0]!;
    const last = slice[slice.length - 1]!;
    const content = slice.map((item) => item.line).join("\n");
    const summaryHint =
      chunks.length === 0 && meeting.summary?.trim()
        ? `\nSummary: ${meeting.summary.trim().slice(0, 240)}`
        : "";
    const embeddingInput = `Meeting: ${meeting.title}${summaryHint}\n${content}`;

    chunks.push({
      chunkIndex: chunks.length,
      startIdx: anchor.seg.idx,
      endIdx: last.seg.idx,
      startMs: anchor.seg.startMs,
      speaker: anchor.seg.speaker,
      content,
      embeddingInput,
    });

    if (end >= lines.length) {
      break;
    }
    const step = Math.max(1, end - start - overlapSegments);
    start += step;
  }

  return chunks;
}
