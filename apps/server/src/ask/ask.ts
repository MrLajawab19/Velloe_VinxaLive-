import {
  ASK_MOCK_PASSAGES_MESSAGE,
  ASK_NOT_FOUND_MESSAGE,
  type AskResponse,
  type AskRetrievalMode,
  type AskSource,
  formatTranscriptLine,
  formatTranscriptLineParts,
  LlmAskOutputSchema,
  type MeetingDetail,
  type MeetingSegment,
  resolveSpeakerDisplayName,
} from "@vinxa/shared";
import { ZodError } from "zod";
import type { MeetingRepository, RagVectorHit } from "../db/repository.js";
import type { EmbeddingProvider } from "../providers/embedding.js";
import type { LlmProvider } from "../providers/llm.js";
import {
  LlmAuthError,
  LlmBlockedError,
  LlmModelNotFoundError,
  LlmResponseError,
  LlmTransientError,
} from "../providers/llm-http.js";
import type { RagIndexManager } from "../rag/indexer.js";
import { ASK_STOPWORDS, buildAskPrompts } from "./prompts.js";

export { ASK_MOCK_PASSAGES_MESSAGE, ASK_NOT_FOUND_MESSAGE, ASK_STOPWORDS };

/**
 * Resolves the canonical server-side assistant message text stored in saved chat history.
 */
export function resolveSavedAssistantContent(response: AskResponse): string {
  if (!response.found) {
    return ASK_NOT_FOUND_MESSAGE;
  }
  if (response.mode === "passages_only") {
    return ASK_MOCK_PASSAGES_MESSAGE;
  }
  return response.answer ?? ASK_NOT_FOUND_MESSAGE;
}

export const ASK_MAX_TOKENS = 12;
export const MAX_ASK_PASSAGE_CHARS = 8_000;
export const ASK_TOP_HITS_LIMIT = 12;
export const ASK_CANDIDATE_MEETINGS_LIMIT = 5;
export const ASK_MOCK_MAX_SOURCES = 5;
export const ASK_ATTEMPT_TIMEOUT_MS = 30_000;
export const ASK_RATE_LIMIT_MAX_REQUESTS = 10;
export const ASK_RATE_LIMIT_WINDOW_MS = 60_000;

const BIDI_AND_ZERO_WIDTH_CODE_POINTS = new Set([
  0x200b, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
  0x061c, 0xfeff,
]);

/**
 * Strips invisible bidi and control characters while keeping normal spaces and newlines in AI answers.
 */
export function sanitizeAskAnswer(raw: string): string {
  let out = "";
  for (const ch of raw) {
    const code = ch.codePointAt(0);
    if (code === undefined) {
      continue;
    }
    if (code === 0x0a) {
      out += ch;
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    if (BIDI_AND_ZERO_WIDTH_CODE_POINTS.has(code)) {
      continue;
    }
    out += ch;
  }
  return out.trim();
}

/**
 * Splits arbitrary text into lowercase Unicode word tokens, keeping combining marks (\p{M}) attached.
 */
export function tokenizeAskWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}_]+/u)
    .filter((token) => token.length > 0);
}

/**
 * Extracts up to 12 unique search tokens from an Ask question:
 * - lowercased and split on non-letter/mark/number/underscore boundaries
 * - stopwords and tokens under 2 Unicode codepoints dropped
 * - deduplicated preserving order
 */
export function extractQuestionTokens(question: string): string[] {
  const rawTokens = tokenizeAskWords(question);
  const seen = new Set<string>();
  const result: string[] = [];

  for (const token of rawTokens) {
    if (Array.from(token).length < 2) {
      continue;
    }
    if (ASK_STOPWORDS.has(token)) {
      continue;
    }
    if (seen.has(token)) {
      continue;
    }
    seen.add(token);
    result.push(token);
    if (result.length >= ASK_MAX_TOKENS) {
      break;
    }
  }

  return result;
}

/**
 * Builds a quoted SQLite FTS5 OR query from pre-tokenized Ask terms.
 * Terms with 4+ codepoints use prefix matching ("term"*); shorter terms stay exact ("term").
 */
export function buildAskFtsQuery(tokens: readonly string[]): string | null {
  if (tokens.length === 0) {
    return null;
  }

  return tokens
    .map((token) => {
      const safe = token.replace(/"/g, "");
      if (Array.from(safe).length >= 4) {
        return `"${safe}"*`;
      }
      return `"${safe}"`;
    })
    .join(" OR ");
}

/**
 * Scores a transcript segment + optional English translation + display speaker against extracted question tokens.
 * Tokens with 4+ codepoints match by prefix; shorter tokens require exact word equality.
 */
export function scoreSegmentOverlap(
  segmentText: string,
  displaySpeaker: string,
  questionTokens: readonly string[],
  translatedText?: string | null,
): number {
  if (questionTokens.length === 0) {
    return 0;
  }
  const combined = translatedText?.trim()
    ? `${displaySpeaker} ${segmentText} ${translatedText}`
    : `${displaySpeaker} ${segmentText}`;
  const segmentWords = tokenizeAskWords(combined);
  if (segmentWords.length === 0) {
    return 0;
  }
  const exactWordSet = new Set(segmentWords);
  let score = 0;

  for (const qToken of questionTokens) {
    if (Array.from(qToken).length >= 4) {
      if (segmentWords.some((word) => word.startsWith(qToken))) {
        score += 1;
      }
    } else if (exactWordSet.has(qToken)) {
      score += 1;
    }
  }

  return score;
}

function formatAskSegmentLine(
  seg: MeetingSegment,
  speakerNames: MeetingDetail["speakerNames"],
): { displaySpeaker: string; line: string } {
  const translated = seg.textEn?.trim();
  const displayText =
    translated && translated !== seg.text.trim()
      ? `${seg.text} [English translation: ${translated}]`
      : seg.text;
  const parts = formatTranscriptLineParts({
    startMs: seg.startMs,
    speaker: seg.speaker,
    speakerNames,
    text: displayText,
  });
  return {
    displaySpeaker: parts.speaker,
    line: formatTranscriptLine({
      startMs: seg.startMs,
      speaker: seg.speaker,
      speakerNames,
      text: displayText,
    }),
  };
}

export type RateLimitConsumeResult =
  { allowed: true } | { allowed: false; retryAfterSeconds: number };

/**
 * Fixed-sliding-window in-memory rate limiter using an injectable clock for deterministic tests.
 */
export class AskRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly timestamps: number[] = [];

  constructor(options?: { maxRequests?: number; windowMs?: number; now?: () => number }) {
    this.maxRequests = options?.maxRequests ?? ASK_RATE_LIMIT_MAX_REQUESTS;
    this.windowMs = options?.windowMs ?? ASK_RATE_LIMIT_WINDOW_MS;
    this.now = options?.now ?? (() => Date.now());
  }

  consume(): RateLimitConsumeResult {
    const current = this.now();
    const cutoff = current - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0]! <= cutoff) {
      this.timestamps.shift();
    }

    if (this.timestamps.length >= this.maxRequests) {
      const oldest = this.timestamps[0] ?? current;
      const remainingMs = Math.max(1000, this.windowMs - (current - oldest));
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil(remainingMs / 1000),
      };
    }

    this.timestamps.push(current);
    return { allowed: true };
  }
}

export interface RetrieveAskPassagesResult {
  passages: AskSource[];
  meetingsCount: number;
  retrievalMode?: AskRetrievalMode;
}

interface ScoredSegmentHit {
  meeting: MeetingDetail;
  meetingRank: number;
  pos: number;
  score: number;
}

interface CandidatePassage {
  meetingId: string;
  meetingTitle: string;
  anchorIdx: number;
  anchorStartMs: number;
  anchorSpeaker: string;
  text: string;
  bestScore: number;
  meetingRank: number;
  startPos: number;
}

function buildMergedPassages(
  meetingsInOrder: readonly { meeting: MeetingDetail; rank: number }[],
  hits: readonly ScoredSegmentHit[],
): CandidatePassage[] {
  const hitsByMeeting = new Map<string, ScoredSegmentHit[]>();
  for (const hit of hits) {
    const existing = hitsByMeeting.get(hit.meeting.id);
    if (existing) {
      existing.push(hit);
    } else {
      hitsByMeeting.set(hit.meeting.id, [hit]);
    }
  }

  const candidatePassages: CandidatePassage[] = [];

  for (const { meeting, rank } of meetingsInOrder) {
    const meetingHits = hitsByMeeting.get(meeting.id);
    if (!meetingHits || meetingHits.length === 0) {
      continue;
    }

    const ranges: Array<{ startPos: number; endPos: number; bestScore: number }> = [];
    for (const hit of meetingHits) {
      ranges.push({
        startPos: Math.max(0, hit.pos - 1),
        endPos: Math.min(meeting.segments.length - 1, hit.pos + 1),
        bestScore: hit.score,
      });
    }
    ranges.sort((a, b) => a.startPos - b.startPos || a.endPos - b.endPos);

    const merged: typeof ranges = [];
    for (const range of ranges) {
      const prev = merged[merged.length - 1];
      if (prev && range.startPos <= prev.endPos + 1) {
        prev.endPos = Math.max(prev.endPos, range.endPos);
        prev.bestScore = Math.max(prev.bestScore, range.bestScore);
      } else {
        merged.push({ ...range });
      }
    }

    for (const block of merged) {
      const slice = meeting.segments.slice(block.startPos, block.endPos + 1);
      if (slice.length === 0) {
        continue;
      }
      const anchor = slice[0]!;
      const anchorDisplaySpeaker = resolveSpeakerDisplayName(meeting.speakerNames, anchor.speaker);
      const formattedText = slice
        .map((seg) => formatAskSegmentLine(seg, meeting.speakerNames).line)
        .join("\n");

      candidatePassages.push({
        meetingId: meeting.id,
        meetingTitle: meeting.title,
        anchorIdx: anchor.idx,
        anchorStartMs: anchor.startMs,
        anchorSpeaker: anchorDisplaySpeaker,
        text: formattedText,
        bestScore: block.bestScore,
        meetingRank: rank,
        startPos: block.startPos,
      });
    }
  }

  // Keep highest-scoring passages first when trimming to the 8,000-character budget.
  candidatePassages.sort(
    (a, b) => b.bestScore - a.bestScore || a.meetingRank - b.meetingRank || a.startPos - b.startPos,
  );

  return candidatePassages;
}

/**
 * Retrieves grounded transcript passages using deterministic SQLite FTS5 + keyword overlap.
 */
export function retrieveAskPassages(
  repo: MeetingRepository,
  options: { question: string; meetingId?: string; folderId?: string },
): RetrieveAskPassagesResult {
  const tokens = extractQuestionTokens(options.question);
  if (tokens.length === 0) {
    return { passages: [], meetingsCount: 0, retrievalMode: "keyword_fts" };
  }

  if (options.meetingId !== undefined) {
    const meeting = repo.getMeeting(options.meetingId);
    if (!meeting || meeting.isDemo || meeting.status === "recording") {
      return { passages: [], meetingsCount: 0, retrievalMode: "keyword_fts" };
    }
    if (meeting.segments.length === 0) {
      return { passages: [], meetingsCount: 0, retrievalMode: "keyword_fts" };
    }

    const formatted = meeting.segments.map((seg) => ({
      seg,
      ...formatAskSegmentLine(seg, meeting.speakerNames),
    }));
    const fullTranscriptLength = formatted.reduce(
      (acc, item, index) => acc + item.line.length + (index > 0 ? 1 : 0),
      0,
    );

    // Whole-transcript shortcut for short single meetings so broad questions like "summarize" work cleanly.
    if (fullTranscriptLength <= MAX_ASK_PASSAGE_CHARS) {
      return {
        passages: formatted.map((item, idx) => ({
          sourceId: `S${idx + 1}`,
          meetingId: meeting.id,
          meetingTitle: meeting.title,
          idx: item.seg.idx,
          startMs: item.seg.startMs,
          speaker: item.displaySpeaker,
          text: item.line,
        })),
        meetingsCount: 1,
        retrievalMode: "full_transcript",
      };
    }

    const hits: ScoredSegmentHit[] = [];
    for (let pos = 0; pos < formatted.length; pos += 1) {
      const item = formatted[pos]!;
      const score = scoreSegmentOverlap(
        item.seg.text,
        item.displaySpeaker,
        tokens,
        item.seg.textEn,
      );
      if (score > 0) {
        hits.push({ meeting, meetingRank: 0, pos, score });
      }
    }

    if (hits.length === 0) {
      return { passages: [], meetingsCount: 0, retrievalMode: "keyword_fts" };
    }

    hits.sort((a, b) => b.score - a.score || a.pos - b.pos);
    const topHits = hits.slice(0, ASK_TOP_HITS_LIMIT);
    const candidates = buildMergedPassages([{ meeting, rank: 0 }], topHits);

    return {
      ...capPassagesToSources(candidates),
      retrievalMode: "keyword_fts",
    };
  }

  const ftsQuery = buildAskFtsQuery(tokens);
  if (!ftsQuery) {
    return { passages: [], meetingsCount: 0, retrievalMode: "keyword_fts" };
  }

  const candidateIds = repo.findAskCandidateMeetingIds(
    ftsQuery,
    ASK_CANDIDATE_MEETINGS_LIMIT,
    options.folderId,
  );
  if (candidateIds.length === 0) {
    return { passages: [], meetingsCount: 0, retrievalMode: "keyword_fts" };
  }

  const loadedMeetings: Array<{ meeting: MeetingDetail; rank: number }> = [];
  const allHits: ScoredSegmentHit[] = [];

  candidateIds.forEach((id, rank) => {
    const meeting = repo.getMeeting(id);
    if (!meeting || meeting.isDemo || meeting.status === "recording") {
      return;
    }
    loadedMeetings.push({ meeting, rank });
    for (let pos = 0; pos < meeting.segments.length; pos += 1) {
      const seg = meeting.segments[pos]!;
      const displaySpeaker = resolveSpeakerDisplayName(meeting.speakerNames, seg.speaker);
      const score = scoreSegmentOverlap(seg.text, displaySpeaker, tokens, seg.textEn);
      if (score > 0) {
        allHits.push({ meeting, meetingRank: rank, pos, score });
      }
    }
  });

  if (allHits.length === 0) {
    return { passages: [], meetingsCount: 0, retrievalMode: "keyword_fts" };
  }

  allHits.sort((a, b) => b.score - a.score || a.meetingRank - b.meetingRank || a.pos - b.pos);
  const topHits = allHits.slice(0, ASK_TOP_HITS_LIMIT);
  const candidates = buildMergedPassages(loadedMeetings, topHits);

  return {
    ...capPassagesToSources(candidates),
    retrievalMode: "keyword_fts",
  };
}

const HYBRID_RRF_K = 60;
const HYBRID_VECTOR_TOP_K = 18;
const MOCK_VECTOR_MIN_COSINE = 0.22;
const REAL_VECTOR_MIN_COSINE = 0.28;

function hasRelevantCosineMatch(hit: RagVectorHit, isMockEmbedding: boolean): boolean {
  const similarity = 1 - hit.distance;
  const minCosine = isMockEmbedding ? MOCK_VECTOR_MIN_COSINE : REAL_VECTOR_MIN_COSINE;
  return similarity >= minCosine;
}

/**
 * Hybrid RAG retrieval fusing sqlite-vec semantic cosine similarity with SQLite FTS5 keyword overlap via RRF.
 */
export async function retrieveHybridAskPassages(options: {
  repo: MeetingRepository;
  embeddingProvider?: EmbeddingProvider;
  ragIndexManager?: RagIndexManager;
  question: string;
  meetingId?: string;
  folderId?: string;
  signal?: AbortSignal;
}): Promise<RetrieveAskPassagesResult> {
  // Single-meeting short-transcript fast path preserves whole-meeting summary/overview fidelity.
  if (options.meetingId !== undefined) {
    const meeting = options.repo.getMeeting(options.meetingId);
    if (!meeting || meeting.isDemo || meeting.status === "recording") {
      return { passages: [], meetingsCount: 0, retrievalMode: "keyword_fts" };
    }
    if (meeting.segments.length === 0) {
      return { passages: [], meetingsCount: 0, retrievalMode: "keyword_fts" };
    }
    const formatted = meeting.segments.map((seg) => ({
      seg,
      ...formatAskSegmentLine(seg, meeting.speakerNames),
    }));
    const fullTranscriptLength = formatted.reduce(
      (acc, item, index) => acc + item.line.length + (index > 0 ? 1 : 0),
      0,
    );
    if (fullTranscriptLength <= MAX_ASK_PASSAGE_CHARS) {
      return {
        passages: formatted.map((item, idx) => ({
          sourceId: `S${idx + 1}`,
          meetingId: meeting.id,
          meetingTitle: meeting.title,
          idx: item.seg.idx,
          startMs: item.seg.startMs,
          speaker: item.displaySpeaker,
          text: item.line,
        })),
        meetingsCount: 1,
        retrievalMode: "full_transcript",
      };
    }
  }

  const keywordResult = retrieveAskPassages(options.repo, {
    question: options.question,
    meetingId: options.meetingId,
    folderId: options.folderId,
  });

  if (!options.embeddingProvider) {
    return keywordResult;
  }

  let vecHits: RagVectorHit[] = [];
  try {
    if (options.ragIndexManager) {
      await options.ragIndexManager.ensureScopeIndexed(
        { meetingId: options.meetingId, folderId: options.folderId },
        options.signal,
      );
    }

    const queryVectors = await options.embeddingProvider.embed([options.question], options.signal);
    const queryVec = queryVectors[0];
    if (queryVec && queryVec.length > 0) {
      vecHits = options.repo.searchRagVectors(queryVec, {
        limit: HYBRID_VECTOR_TOP_K,
        meetingId: options.meetingId,
        folderId: options.folderId,
      });
    }
  } catch (err) {
    // Preserve FTS5 availability if local embedding service is temporarily offline while lexical hits exist.
    if (keywordResult.passages.length > 0) {
      return keywordResult;
    }
    throw err;
  }

  const tokens = extractQuestionTokens(options.question);
  const isMockEmbedding = options.embeddingProvider.name === "mock";

  interface FusedEntry {
    meetingId: string;
    meetingTitle: string;
    startIdx: number;
    endIdx: number;
    startMs: number;
    speaker: string;
    text: string;
    score: number;
    fromVector: boolean;
  }

  const fused: FusedEntry[] = [];

  vecHits.forEach((hit, rank) => {
    const tokenScore =
      tokens.length > 0 ? scoreSegmentOverlap(hit.content, hit.speaker, tokens) : 0;
    if (tokenScore === 0 && !hasRelevantCosineMatch(hit, isMockEmbedding)) {
      return;
    }
    fused.push({
      meetingId: hit.meetingId,
      meetingTitle: hit.meetingTitle,
      startIdx: hit.startIdx,
      endIdx: hit.endIdx,
      startMs: hit.startMs,
      speaker: hit.speaker,
      text: hit.content,
      score: 1 / (HYBRID_RRF_K + rank + 1),
      fromVector: true,
    });
  });

  keywordResult.passages.forEach((kw, rank) => {
    const rrfKw = 1 / (HYBRID_RRF_K + rank + 1);
    const existing = fused.find(
      (entry) =>
        entry.meetingId === kw.meetingId &&
        kw.idx >= Math.max(0, entry.startIdx - 1) &&
        kw.idx <= entry.endIdx + 1,
    );
    if (existing) {
      existing.score += rrfKw;
    } else {
      fused.push({
        meetingId: kw.meetingId,
        meetingTitle: kw.meetingTitle,
        startIdx: kw.idx,
        endIdx: kw.idx,
        startMs: kw.startMs,
        speaker: kw.speaker,
        text: kw.text,
        score: rrfKw,
        fromVector: false,
      });
    }
  });

  if (fused.length === 0) {
    return {
      passages: [],
      meetingsCount: 0,
      retrievalMode: "hybrid_vector",
    };
  }

  fused.sort((a, b) => b.score - a.score || a.startMs - b.startMs);

  const passages: AskSource[] = [];
  const includedMeetingIds = new Set<string>();
  let totalChars = 0;
  let usedVector = false;

  for (const item of fused) {
    let text = item.text;
    if (passages.length === 0 && text.length > MAX_ASK_PASSAGE_CHARS) {
      text = text.slice(0, MAX_ASK_PASSAGE_CHARS);
    } else if (totalChars + text.length > MAX_ASK_PASSAGE_CHARS) {
      continue;
    }

    totalChars += text.length;
    includedMeetingIds.add(item.meetingId);
    if (item.fromVector) {
      usedVector = true;
    }
    passages.push({
      sourceId: `S${passages.length + 1}`,
      meetingId: item.meetingId,
      meetingTitle: item.meetingTitle,
      idx: item.startIdx,
      startMs: item.startMs,
      speaker: item.speaker,
      text,
    });
  }

  return {
    passages,
    meetingsCount: includedMeetingIds.size,
    retrievalMode: usedVector ? "hybrid_vector" : "keyword_fts",
  };
}

function capPassagesToSources(candidates: readonly CandidatePassage[]): RetrieveAskPassagesResult {
  const passages: AskSource[] = [];
  const includedMeetingIds = new Set<string>();
  let totalChars = 0;

  for (const candidate of candidates) {
    let text = candidate.text;
    if (passages.length === 0 && text.length > MAX_ASK_PASSAGE_CHARS) {
      text = text.slice(0, MAX_ASK_PASSAGE_CHARS);
    } else if (totalChars + text.length > MAX_ASK_PASSAGE_CHARS) {
      continue;
    }

    totalChars += text.length;
    includedMeetingIds.add(candidate.meetingId);
    passages.push({
      sourceId: `S${passages.length + 1}`,
      meetingId: candidate.meetingId,
      meetingTitle: candidate.meetingTitle,
      idx: candidate.anchorIdx,
      startMs: candidate.anchorStartMs,
      speaker: candidate.anchorSpeaker,
      text,
    });
  }

  return {
    passages,
    meetingsCount: includedMeetingIds.size,
  };
}

function isRetryableAskParseError(err: unknown): boolean {
  if (err instanceof SyntaxError || err instanceof ZodError) {
    return true;
  }
  if (
    err instanceof LlmResponseError &&
    !(err instanceof LlmModelNotFoundError) &&
    !(err instanceof LlmBlockedError)
  ) {
    return true;
  }
  return false;
}

export class AskTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Ask LLM call timed out after ${timeoutMs} ms`);
    this.name = "AskTimeoutError";
  }
}

export interface AnswerAskResult {
  response: AskResponse;
  retrievalMode?: AskRetrievalMode;
  meetingsCount: number;
  passagesCount: number;
  attempts: number;
}

/**
 * Executes hybrid vector + keyword retrieval followed by grounded answering (or mock passages-only fallback).
 */
export async function answerAskQuestion(options: {
  repo: MeetingRepository;
  getLlmProvider: () => LlmProvider;
  getEmbeddingProvider?: () => EmbeddingProvider;
  ragIndexManager?: RagIndexManager;
  question: string;
  meetingId?: string;
  folderId?: string;
  attemptTimeoutMs?: number;
}): Promise<AnswerAskResult> {
  const llm = options.getLlmProvider();
  const isMock = llm.name === "mock";
  const embeddingProvider = options.getEmbeddingProvider?.();

  const retrieval = await retrieveHybridAskPassages({
    repo: options.repo,
    embeddingProvider,
    ragIndexManager: options.ragIndexManager,
    question: options.question,
    meetingId: options.meetingId,
    folderId: options.folderId,
  });

  if (retrieval.passages.length === 0) {
    return {
      response: {
        found: false,
        answer: null,
        mode: isMock ? "passages_only" : "ai",
        sources: [],
      },
      retrievalMode: retrieval.retrievalMode,
      meetingsCount: retrieval.meetingsCount,
      passagesCount: 0,
      attempts: 0,
    };
  }

  if (isMock) {
    return {
      response: {
        found: true,
        answer: null,
        mode: "passages_only",
        sources: retrieval.passages.slice(0, ASK_MOCK_MAX_SOURCES),
      },
      retrievalMode: retrieval.retrievalMode,
      meetingsCount: retrieval.meetingsCount,
      passagesCount: retrieval.passages.length,
      attempts: 0,
    };
  }

  const prompt = buildAskPrompts(
    options.question,
    retrieval.passages.map((p) => ({
      sourceId: p.sourceId,
      meetingTitle: p.meetingTitle,
      text: p.text,
    })),
  );

  const timeoutMs = options.attemptTimeoutMs ?? ASK_ATTEMPT_TIMEOUT_MS;
  let attempts = 0;
  let rawOutput: { found: boolean; answer: string; citedSourceIds: string[] } | undefined;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    attempts = attempt;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      rawOutput = await llm.generateJson({
        system: prompt.system,
        user: prompt.user,
        schema: LlmAskOutputSchema,
        maxTokens: 600,
        signal: controller.signal,
      });
      break;
    } catch (err) {
      if (timedOut) {
        throw new LlmTransientError(`Ask LLM request timed out after ${timeoutMs} ms`);
      }
      if (
        err instanceof LlmAuthError ||
        err instanceof LlmTransientError ||
        err instanceof LlmModelNotFoundError
      ) {
        throw err;
      }
      if (attempt < 2 && isRetryableAskParseError(err)) {
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  if (!rawOutput) {
    return {
      response: {
        found: false,
        answer: null,
        mode: "ai",
        sources: [],
      },
      retrievalMode: retrieval.retrievalMode,
      meetingsCount: retrieval.meetingsCount,
      passagesCount: retrieval.passages.length,
      attempts,
    };
  }

  const sourceById = new Map(retrieval.passages.map((p) => [p.sourceId, p]));
  const seenCitedIds = new Set<string>();
  const citedSources: AskSource[] = [];
  for (const id of rawOutput.citedSourceIds) {
    const matched = sourceById.get(id);
    if (!matched || seenCitedIds.has(id)) {
      continue;
    }
    seenCitedIds.add(id);
    citedSources.push(matched);
  }

  const cleanAnswer = sanitizeAskAnswer(rawOutput.answer);
  if (!rawOutput.found || citedSources.length === 0 || cleanAnswer.length === 0) {
    return {
      response: {
        found: false,
        answer: null,
        mode: "ai",
        sources: [],
      },
      retrievalMode: retrieval.retrievalMode,
      meetingsCount: retrieval.meetingsCount,
      passagesCount: retrieval.passages.length,
      attempts,
    };
  }

  return {
    response: {
      found: true,
      answer: cleanAnswer,
      mode: "ai",
      sources: citedSources,
    },
    retrievalMode: retrieval.retrievalMode,
    meetingsCount: retrieval.meetingsCount,
    passagesCount: retrieval.passages.length,
    attempts,
  };
}
