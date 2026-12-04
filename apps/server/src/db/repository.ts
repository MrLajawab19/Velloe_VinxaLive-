import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type ActionItemRecord,
  type AskMode,
  AskModeSchema,
  type AskSource,
  type ChatMessage,
  ChatRoleSchema,
  type DecisionRecord,
  formatTranscriptLine,
  type Meeting,
  type MeetingDetail,
  type MeetingSegment,
  type MeetingSource,
  type MeetingStatus,
  MeetingSourceSchema,
  MeetingStatusSchema,
  type NotesLanguage,
  NotesLanguageSchema,
  type SearchResultItem,
  type SearchSnippetPart,
  type SharedMeetingView,
  SPEAKER_KEY_REGEX,
  type SpeakerNameMap,
  type SpeakerRefinementStatus,
  SpeakerRefinementStatusSchema,
  type TranslationStatus,
  TranslationStatusSchema,
} from "@vinxa/shared";
import type Database from "better-sqlite3";
import { resolveRepoPath } from "./connection.js";

/**
 * Thrown when a repository mutation violates domain validation rules (maps to HTTP 400).
 */
export class MeetingValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MeetingValidationError";
  }
}

interface RawMeetingRow {
  id: string;
  title: string;
  status: string;
  source: string;
  is_demo: number;
  language: string;
  notes_language?: string;
  consent_at: string;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
  summary: string | null;
  last_notes_error: string | null;
  speaker_refinement: string | null;
  translation_status?: string | null;
  share_token: string | null;
  audio_path: string | null;
  created_at: string;
}

interface RawSegmentRow {
  id: string;
  meeting_id: string;
  idx: number;
  speaker: string;
  start_ms: number;
  end_ms: number;
  text: string;
  text_en?: string | null;
}

interface RawDecisionRow {
  id: string;
  meeting_id: string;
  text: string;
}

interface RawActionItemRow {
  id: string;
  meeting_id: string;
  text: string;
  owner: string | null;
  due: string | null;
}

interface RawSpeakerNameRow {
  speaker: string;
  display_name: string;
}

interface RawSearchRow {
  meetingId: string;
  title: string;
  createdAt: string;
  status: string;
  rawSnippet: string;
}

export type SearchHit = SearchResultItem;

export interface CreateMeetingInput {
  id?: string;
  source: MeetingSource;
  language: string;
  notesLanguage?: NotesLanguage;
  title?: string;
  audioPath?: string | null;
  isDemo?: boolean;
  consentAt?: string;
  startedAt?: string;
  createdAt?: string;
}

export interface InsertSegmentInput {
  meetingId: string;
  idx: number;
  speaker: string;
  startMs: number;
  endMs: number;
  text: string;
}

export interface SetNotesInput {
  title: string;
  summary: string;
  decisions: string[];
  actionItems: Array<{ text: string; owner?: string; due?: string }>;
  status?: MeetingStatus;
  notesLanguage?: NotesLanguage;
}

export interface UpdateMeetingInput {
  title?: string;
  speakerNames?: Record<string, string | null>;
}

function mapMeetingRow(row: RawMeetingRow): Meeting {
  return {
    id: row.id,
    title: row.title,
    status: MeetingStatusSchema.parse(row.status),
    source: MeetingSourceSchema.parse(row.source),
    isDemo: row.is_demo === 1,
    language: row.language,
    notesLanguage: NotesLanguageSchema.catch("en").parse(row.notes_language ?? "en"),
    consentAt: row.consent_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms,
    summary: row.summary,
    lastNotesError: row.last_notes_error ?? null,
    speakerRefinement: row.speaker_refinement
      ? SpeakerRefinementStatusSchema.parse(row.speaker_refinement)
      : null,
    translationStatus: row.translation_status
      ? TranslationStatusSchema.parse(row.translation_status)
      : null,
    shareToken: row.share_token,
    audioPath: row.audio_path,
    createdAt: row.created_at,
  };
}

function mapSegmentRow(row: RawSegmentRow): MeetingSegment {
  return {
    id: row.id,
    meetingId: row.meeting_id,
    idx: row.idx,
    speaker: row.speaker,
    startMs: row.start_ms,
    endMs: row.end_ms,
    text: row.text,
    textEn: row.text_en ?? null,
  };
}

function mapDecisionRow(row: RawDecisionRow): DecisionRecord {
  return {
    id: row.id,
    meetingId: row.meeting_id,
    text: row.text,
  };
}

function mapActionItemRow(row: RawActionItemRow): ActionItemRecord {
  return {
    id: row.id,
    meetingId: row.meeting_id,
    text: row.text,
    owner: row.owner,
    due: row.due,
  };
}

/**
 * Escapes arbitrary user search text into quoted FTS5 terms so operators and punctuation cannot throw.
 * Applies prefix matching (term*) only to the last token when it has at least 2 characters.
 */
export function buildSafeFtsQuery(rawQuery: string): string | null {
  const tokens = rawQuery
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(/[^\p{L}\p{M}\p{N}_]/gu, ""))
    .filter((token) => token.length > 0);

  if (tokens.length === 0) {
    return null;
  }

  return tokens
    .map((token, idx) => {
      const quoted = `"${token.replace(/"/g, '""')}"`;
      const isLast = idx === tokens.length - 1;
      return isLast && Array.from(token).length >= 2 ? `${quoted}*` : quoted;
    })
    .join(" ");
}

/**
 * Splits an FTS5 snippet containing private random open/close markers into plain text parts.
 */
export function parseSnippetToParts(
  rawSnippet: string,
  openMark: string,
  closeMark: string,
): SearchSnippetPart[] {
  if (!rawSnippet) {
    return [];
  }

  const parts: SearchSnippetPart[] = [];
  let cursor = 0;

  while (cursor < rawSnippet.length) {
    const openIdx = rawSnippet.indexOf(openMark, cursor);
    if (openIdx === -1) {
      const tail = rawSnippet.slice(cursor);
      if (tail) {
        parts.push({ text: tail, match: false });
      }
      break;
    }

    if (openIdx > cursor) {
      parts.push({ text: rawSnippet.slice(cursor, openIdx), match: false });
    }

    const matchStart = openIdx + openMark.length;
    const closeIdx = rawSnippet.indexOf(closeMark, matchStart);
    if (closeIdx === -1) {
      const remainder = rawSnippet.slice(matchStart);
      if (remainder) {
        parts.push({ text: remainder, match: false });
      }
      break;
    }

    const matched = rawSnippet.slice(matchStart, closeIdx);
    if (matched) {
      parts.push({ text: matched, match: true });
    }
    cursor = closeIdx + closeMark.length;
  }

  return parts;
}

/**
 * Resolves an audio path stored relative to AUDIO_DIR and refuses any path escaping AUDIO_DIR.
 */
function resolveAudioPathWithinDir(audioDir: string, relativeAudioPath: string): string {
  const resolvedBase = resolveRepoPath(audioDir);
  if (path.isAbsolute(relativeAudioPath)) {
    throw new Error("Refusing to delete audio path outside AUDIO_DIR (absolute path)");
  }
  const target = path.resolve(resolvedBase, relativeAudioPath);
  const rel = path.relative(resolvedBase, target);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Refusing to delete audio path outside AUDIO_DIR (path traversal)");
  }
  return target;
}

export interface FinalizeMeetingInput {
  endedAt: string;
  durationMs: number;
  status?: MeetingStatus;
  speakerRefinement?: SpeakerRefinementStatus;
}

export type ApplyRefinedSpeakersResult =
  | { outcome: "done" }
  | { outcome: "skipped_custom_names" }
  | { outcome: "not_pending" }
  | { outcome: "missing" };

export type ApplyTranslatedSegmentsResult =
  | { outcome: "done" }
  | { outcome: "not_pending" }
  | { outcome: "missing" }
  | { outcome: "mismatch" };

export interface StaleRecoveryResult {
  recoveredCount: number;
  notesPendingIds: string[];
}

export interface SaveChatPairInput {
  meetingId: string | null;
  question: string;
  assistantContent: string;
  mode: AskMode;
  found: boolean;
  sources: ReadonlyArray<{ meetingId: string; sourceId: string; idx: number }>;
  createdAt?: string;
}

export interface MeetingRepository {
  createMeeting(input: CreateMeetingInput): Meeting;
  getMeeting(id: string): MeetingDetail | null;
  listMeetings(): Meeting[];
  updateMeeting(id: string, patch: UpdateMeetingInput): MeetingDetail | null;
  insertSegment(input: InsertSegmentInput): MeetingSegment;
  setStatus(meetingId: string, status: MeetingStatus): boolean;
  finalizeMeeting(meetingId: string, input: FinalizeMeetingInput): boolean;
  completeSpeakerRefinement(meetingId: string, status: "skipped" | "failed"): boolean;
  applyRefinedSpeakers(
    meetingId: string,
    updates: ReadonlyArray<{ id: string; speaker: string }>,
  ): ApplyRefinedSpeakersResult;
  setTranslationStatus(meetingId: string, status: TranslationStatus): boolean;
  applyTranslatedSegments(
    meetingId: string,
    updates: ReadonlyArray<{ idx: number; textEn: string }>,
  ): ApplyTranslatedSegmentsResult;
  recordTranslationFailure(meetingId: string): boolean;
  recoverStaleMeetings(): StaleRecoveryResult;
  setNotes(meetingId: string, notes: SetNotesInput): MeetingDetail | null;
  recordNotesFailure(meetingId: string, errorClass: string): MeetingDetail | null;
  indexMeeting(meetingId: string): void;
  searchMeetings(rawQuery: string, limit?: number): SearchResultItem[];
  findAskCandidateMeetingIds(ftsQuery: string, limit?: number): string[];
  createShareToken(meetingId: string): string | null;
  revokeShareToken(meetingId: string): boolean;
  getMeetingByShareToken(token: string): SharedMeetingView | null;
  saveChatPair(input: SaveChatPairInput): boolean;
  listChatHistory(meetingId?: string): ChatMessage[] | null;
  clearChatHistory(meetingId?: string): boolean | null;
  hardDeleteMeeting(meetingId: string): Promise<boolean>;
}

/**
 * Creates the SQLite-backed meeting repository (single source of SQL in the server).
 */
export function createMeetingRepository(
  db: Database.Database,
  options: { audioDir: string },
): MeetingRepository {
  const stmtInsertMeeting = db.prepare(`
    INSERT INTO meetings (
      id, title, status, source, is_demo, language, notes_language,
      consent_at, started_at, ended_at, duration_ms,
      summary, share_token, audio_path, created_at
    ) VALUES (
      @id, @title, @status, @source, @is_demo, @language, @notes_language,
      @consent_at, @started_at, NULL, NULL,
      NULL, NULL, @audio_path, @created_at
    )
  `);

  const stmtGetMeetingById = db.prepare(`
    SELECT * FROM meetings WHERE id = ?
  `);

  const stmtListMeetings = db.prepare(`
    SELECT * FROM meetings ORDER BY created_at DESC, rowid DESC
  `);

  const stmtGetSegments = db.prepare(`
    SELECT * FROM segments WHERE meeting_id = ? ORDER BY idx ASC, rowid ASC
  `);

  const stmtGetDecisions = db.prepare(`
    SELECT * FROM decisions WHERE meeting_id = ? ORDER BY rowid ASC
  `);

  const stmtGetActionItems = db.prepare(`
    SELECT * FROM action_items WHERE meeting_id = ? ORDER BY rowid ASC
  `);

  const stmtGetSpeakerNames = db.prepare(`
    SELECT speaker, display_name FROM speaker_names WHERE meeting_id = ?
  `);

  const stmtGetDistinctSpeakers = db.prepare(`
    SELECT DISTINCT speaker FROM segments WHERE meeting_id = ?
  `);

  const stmtUpdateTitle = db.prepare(`
    UPDATE meetings SET title = ? WHERE id = ?
  `);

  const stmtUpsertSpeakerName = db.prepare(`
    INSERT INTO speaker_names (meeting_id, speaker, display_name)
    VALUES (?, ?, ?)
    ON CONFLICT(meeting_id, speaker) DO UPDATE SET display_name = excluded.display_name
  `);

  const stmtDeleteSpeakerName = db.prepare(`
    DELETE FROM speaker_names WHERE meeting_id = ? AND speaker = ?
  `);

  const stmtInsertSegment = db.prepare(`
    INSERT INTO segments (id, meeting_id, idx, speaker, start_ms, end_ms, text)
    VALUES (@id, @meeting_id, @idx, @speaker, @start_ms, @end_ms, @text)
  `);

  const stmtUpdateNotesFields = db.prepare(`
    UPDATE meetings
    SET title = ?, summary = ?, status = ?, notes_language = COALESCE(?, notes_language), last_notes_error = NULL
    WHERE id = ?
  `);

  const stmtRecordNotesFailure = db.prepare(`
    UPDATE meetings SET status = ?, last_notes_error = ? WHERE id = ?
  `);

  const stmtDeleteDecisions = db.prepare(`
    DELETE FROM decisions WHERE meeting_id = ?
  `);

  const stmtInsertDecision = db.prepare(`
    INSERT INTO decisions (id, meeting_id, text) VALUES (?, ?, ?)
  `);

  const stmtDeleteActionItems = db.prepare(`
    DELETE FROM action_items WHERE meeting_id = ?
  `);

  const stmtInsertActionItem = db.prepare(`
    INSERT INTO action_items (id, meeting_id, text, owner, due) VALUES (?, ?, ?, ?, ?)
  `);

  const stmtDeleteFtsByMeeting = db.prepare(`
    DELETE FROM search_idx WHERE meeting_id = ?
  `);

  const stmtInsertFts = db.prepare(`
    INSERT INTO search_idx (
      meeting_id, title, summary, segments_text, decisions_text, action_items_text
    ) VALUES (?, ?, ?, ?, ?, ?)
  `);

  const stmtSearchFts = db.prepare(`
    SELECT
      s.meeting_id AS meetingId,
      m.title AS title,
      m.created_at AS createdAt,
      m.status AS status,
      snippet(search_idx, -1, ?, ?, '...', 16) AS rawSnippet
    FROM search_idx s
    JOIN meetings m ON m.id = s.meeting_id
    WHERE search_idx MATCH ?
    ORDER BY bm25(search_idx, 0.0, 10.0, 4.0, 1.0, 3.0, 3.0) ASC, m.created_at DESC
    LIMIT ?
  `);

  const stmtFindAskCandidateIds = db.prepare(`
    SELECT s.meeting_id AS meetingId
    FROM search_idx s
    JOIN meetings m ON m.id = s.meeting_id
    WHERE search_idx MATCH ?
      AND m.is_demo = 0
      AND m.status != 'recording'
    ORDER BY bm25(search_idx, 0.0, 10.0, 4.0, 1.0, 3.0, 3.0) ASC, m.created_at DESC
    LIMIT ?
  `);

  const stmtGetShareToken = db.prepare(`
    SELECT share_token FROM meetings WHERE id = ?
  `);

  const stmtSetShareToken = db.prepare(`
    UPDATE meetings SET share_token = ? WHERE id = ?
  `);

  const stmtRevokeShareToken = db.prepare(`
    UPDATE meetings SET share_token = NULL WHERE id = ?
  `);

  const stmtGetMeetingByShareToken = db.prepare(`
    SELECT * FROM meetings WHERE share_token = ?
  `);

  const stmtDeleteMeeting = db.prepare(`
    DELETE FROM meetings WHERE id = ?
  `);

  const stmtCheckSourceSegmentExists = db.prepare(`
    SELECT 1 AS ok
    FROM segments s
    JOIN meetings m ON m.id = s.meeting_id
    WHERE s.meeting_id = ? AND s.idx = ? AND m.is_demo = 0
    LIMIT 1
  `);

  const stmtInsertChatMessage = db.prepare(`
    INSERT INTO chat_messages (
      id, pair_id, meeting_id, role, content, mode, found, created_at
    ) VALUES (
      @id, @pair_id, @meeting_id, @role, @content, @mode, @found, @created_at
    )
  `);

  const stmtInsertChatSource = db.prepare(`
    INSERT INTO chat_message_sources (message_id, meeting_id, source_id, idx)
    VALUES (?, ?, ?, ?)
  `);

  const stmtCountMeetingChatMessages = db.prepare(`
    SELECT COUNT(*) AS cnt FROM chat_messages WHERE meeting_id = ?
  `);

  const stmtCountGlobalChatMessages = db.prepare(`
    SELECT COUNT(*) AS cnt FROM chat_messages WHERE meeting_id IS NULL
  `);

  const stmtOldestMeetingPairIds = db.prepare(`
    SELECT pair_id
    FROM chat_messages
    WHERE meeting_id = ?
    GROUP BY pair_id
    ORDER BY MIN(created_at) ASC, MIN(rowid) ASC
    LIMIT ?
  `);

  const stmtOldestGlobalPairIds = db.prepare(`
    SELECT pair_id
    FROM chat_messages
    WHERE meeting_id IS NULL
    GROUP BY pair_id
    ORDER BY MIN(created_at) ASC, MIN(rowid) ASC
    LIMIT ?
  `);

  const stmtDeleteChatByPairId = db.prepare(`
    DELETE FROM chat_messages WHERE pair_id = ?
  `);

  const stmtDeleteChatPairsCitingMeeting = db.prepare(`
    DELETE FROM chat_messages
    WHERE pair_id IN (
      SELECT DISTINCT cm.pair_id
      FROM chat_messages cm
      JOIN chat_message_sources cms ON cms.message_id = cm.id
      WHERE cms.meeting_id = ?
    )
  `);

  const stmtDeleteMeetingChatThread = db.prepare(`
    DELETE FROM chat_messages WHERE meeting_id = ?
  `);

  const stmtDeleteGlobalChatThread = db.prepare(`
    DELETE FROM chat_messages WHERE meeting_id IS NULL
  `);

  const stmtGetMeetingChatJoined = db.prepare(`
    WITH recent AS (
      SELECT id, pair_id, meeting_id, role, content, mode, found, created_at, rowid AS sort_rowid
      FROM chat_messages
      WHERE meeting_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 100
    )
    SELECT
      r.id AS msg_id,
      r.pair_id AS pair_id,
      r.meeting_id AS thread_meeting_id,
      r.role AS role,
      r.content AS content,
      r.mode AS mode,
      r.found AS found,
      r.created_at AS created_at,
      r.sort_rowid AS sort_rowid,
      src.rowid AS src_rowid,
      src.source_id AS source_id,
      src.meeting_id AS src_meeting_id,
      src.idx AS src_idx,
      sm.title AS src_meeting_title,
      seg.start_ms AS src_start_ms,
      COALESCE(sn.display_name, seg.speaker) AS src_display_speaker,
      seg.text AS src_seg_text,
      seg.text_en AS src_seg_text_en
    FROM recent r
    LEFT JOIN chat_message_sources src ON src.message_id = r.id
    LEFT JOIN meetings sm ON sm.id = src.meeting_id AND sm.is_demo = 0
    LEFT JOIN segments seg ON seg.meeting_id = sm.id AND seg.idx = src.idx
    LEFT JOIN speaker_names sn ON sn.meeting_id = sm.id AND sn.speaker = seg.speaker
    ORDER BY r.created_at ASC, r.sort_rowid ASC, src.rowid ASC
  `);

  const stmtGetGlobalChatJoined = db.prepare(`
    WITH recent AS (
      SELECT id, pair_id, meeting_id, role, content, mode, found, created_at, rowid AS sort_rowid
      FROM chat_messages
      WHERE meeting_id IS NULL
      ORDER BY created_at DESC, rowid DESC
      LIMIT 100
    )
    SELECT
      r.id AS msg_id,
      r.pair_id AS pair_id,
      r.meeting_id AS thread_meeting_id,
      r.role AS role,
      r.content AS content,
      r.mode AS mode,
      r.found AS found,
      r.created_at AS created_at,
      r.sort_rowid AS sort_rowid,
      src.rowid AS src_rowid,
      src.source_id AS source_id,
      src.meeting_id AS src_meeting_id,
      src.idx AS src_idx,
      sm.title AS src_meeting_title,
      seg.start_ms AS src_start_ms,
      COALESCE(sn.display_name, seg.speaker) AS src_display_speaker,
      seg.text AS src_seg_text,
      seg.text_en AS src_seg_text_en
    FROM recent r
    LEFT JOIN chat_message_sources src ON src.message_id = r.id
    LEFT JOIN meetings sm ON sm.id = src.meeting_id AND sm.is_demo = 0
    LEFT JOIN segments seg ON seg.meeting_id = sm.id AND seg.idx = src.idx
    LEFT JOIN speaker_names sn ON sn.meeting_id = sm.id AND sn.speaker = seg.speaker
    ORDER BY r.created_at ASC, r.sort_rowid ASC, src.rowid ASC
  `);

  const stmtSetStatus = db.prepare(`
    UPDATE meetings SET status = ? WHERE id = ?
  `);

  const stmtFinalizeMeeting = db.prepare(`
    UPDATE meetings SET ended_at = ?, duration_ms = ?, status = ? WHERE id = ?
  `);

  const stmtFinalizeMeetingWithRefinement = db.prepare(`
    UPDATE meetings SET ended_at = ?, duration_ms = ?, status = ?, speaker_refinement = ? WHERE id = ?
  `);

  const stmtSetSpeakerRefinement = db.prepare(`
    UPDATE meetings SET speaker_refinement = ? WHERE id = ?
  `);

  const stmtUpdateSegmentSpeaker = db.prepare(`
    UPDATE segments SET speaker = ? WHERE id = ? AND meeting_id = ?
  `);

  const stmtSetTranslationStatus = db.prepare(`
    UPDATE meetings SET translation_status = ? WHERE id = ?
  `);

  const stmtRecordTranslationFailure = db.prepare(`
    UPDATE meetings SET translation_status = 'failed' WHERE id = ? AND translation_status = 'pending'
  `);

  const stmtResetPendingTranslations = db.prepare(`
    UPDATE meetings SET translation_status = 'failed' WHERE translation_status = 'pending'
  `);

  const stmtUpdateSegmentTranslation = db.prepare(`
    UPDATE segments SET text_en = ? WHERE meeting_id = ? AND idx = ?
  `);

  const stmtFindStaleMeetings = db.prepare(`
    SELECT id, status, started_at, ended_at, summary, speaker_refinement FROM meetings WHERE status IN ('recording', 'finalizing')
  `);

  const stmtGetSegmentSummary = db.prepare(`
    SELECT COUNT(*) AS seg_count, MAX(end_ms) AS max_end_ms FROM segments WHERE meeting_id = ?
  `);

  function loadMeetingDetail(row: RawMeetingRow): MeetingDetail {
    const meeting = mapMeetingRow(row);
    const segments = (stmtGetSegments.all(meeting.id) as RawSegmentRow[]).map(mapSegmentRow);
    const decisions = (stmtGetDecisions.all(meeting.id) as RawDecisionRow[]).map(mapDecisionRow);
    const actionItems = (stmtGetActionItems.all(meeting.id) as RawActionItemRow[]).map(
      mapActionItemRow,
    );
    const speakerRows = stmtGetSpeakerNames.all(meeting.id) as RawSpeakerNameRow[];
    const speakerNames: SpeakerNameMap = {};
    for (const entry of speakerRows) {
      if (SPEAKER_KEY_REGEX.test(entry.speaker)) {
        Object.defineProperty(speakerNames, entry.speaker, {
          value: entry.display_name,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }

    return {
      ...meeting,
      segments,
      decisions,
      actionItems,
      speakerNames,
    };
  }

  function indexMeetingInternal(meetingId: string): void {
    const row = stmtGetMeetingById.get(meetingId) as RawMeetingRow | undefined;
    if (!row) {
      return;
    }

    const segmentsText = (stmtGetSegments.all(meetingId) as RawSegmentRow[])
      .map((s) => (s.text_en ? `${s.text} ${s.text_en}` : s.text))
      .join(" ");
    const decisionsText = (stmtGetDecisions.all(meetingId) as RawDecisionRow[])
      .map((d) => d.text)
      .join(" ");
    const actionItemsText = (stmtGetActionItems.all(meetingId) as RawActionItemRow[])
      .map((a) => (a.owner ? `${a.text} ${a.owner}` : a.text))
      .join(" ");

    stmtDeleteFtsByMeeting.run(meetingId);
    stmtInsertFts.run(
      meetingId,
      row.title,
      row.summary ?? "",
      segmentsText,
      decisionsText,
      actionItemsText,
    );
  }

  return {
    createMeeting(input: CreateMeetingInput): Meeting {
      const id = input.id ?? crypto.randomUUID();
      const now = new Date().toISOString();
      const status = MeetingStatusSchema.parse("recording");
      const source = MeetingSourceSchema.parse(input.source);
      const title = input.title?.trim() || "Untitled meeting";
      const audioPath = input.audioPath ?? null;

      const notesLanguage = NotesLanguageSchema.parse(input.notesLanguage ?? "en");

      stmtInsertMeeting.run({
        id,
        title,
        status,
        source,
        is_demo: input.isDemo ? 1 : 0,
        language: input.language,
        notes_language: notesLanguage,
        consent_at: input.consentAt ?? now,
        started_at: input.startedAt ?? now,
        audio_path: audioPath,
        created_at: input.createdAt ?? now,
      });

      const created = stmtGetMeetingById.get(id) as RawMeetingRow;
      return mapMeetingRow(created);
    },

    getMeeting(id: string): MeetingDetail | null {
      const row = stmtGetMeetingById.get(id) as RawMeetingRow | undefined;
      return row ? loadMeetingDetail(row) : null;
    },

    listMeetings(): Meeting[] {
      const rows = stmtListMeetings.all() as RawMeetingRow[];
      return rows.map(mapMeetingRow);
    },

    updateMeeting(id: string, patch: UpdateMeetingInput): MeetingDetail | null {
      const tx = db.transaction((): MeetingDetail | null => {
        const existing = stmtGetMeetingById.get(id) as RawMeetingRow | undefined;
        if (!existing) {
          return null;
        }

        if (patch.speakerNames !== undefined) {
          const patchKeys = Object.getOwnPropertyNames(patch.speakerNames);
          const existingSpeakers = new Set(
            (stmtGetDistinctSpeakers.all(id) as Array<{ speaker: string }>).map((r) => r.speaker),
          );

          const merged = new Map<string, string>();
          for (const row of stmtGetSpeakerNames.all(id) as RawSpeakerNameRow[]) {
            merged.set(row.speaker, row.display_name);
          }

          for (const speaker of patchKeys) {
            if (!SPEAKER_KEY_REGEX.test(speaker)) {
              throw new MeetingValidationError(
                `Invalid speaker key "${speaker}"; expected "Speaker N"`,
              );
            }
            if (!existingSpeakers.has(speaker)) {
              throw new MeetingValidationError(
                `Speaker "${speaker}" does not exist in this meeting`,
              );
            }
            const nextValue = patch.speakerNames[speaker];
            if (nextValue === null) {
              merged.delete(speaker);
            } else if (typeof nextValue === "string") {
              merged.set(speaker, nextValue);
            }
          }

          // Reject case-insensitive duplicates across other speakers' display names
          // and other speakers' default "Speaker N" labels.
          for (const [speaker, customName] of merged.entries()) {
            const customLower = customName.toLowerCase();
            for (const other of existingSpeakers) {
              if (other === speaker) {
                continue;
              }
              const otherDisplayLower = (merged.get(other) ?? other).toLowerCase();
              if (customLower === otherDisplayLower || customLower === other.toLowerCase()) {
                throw new MeetingValidationError(
                  `Speaker name "${customName}" conflicts with another speaker in this meeting`,
                );
              }
            }
          }

          for (const speaker of patchKeys) {
            const nextValue = patch.speakerNames[speaker];
            if (nextValue === null) {
              stmtDeleteSpeakerName.run(id, speaker);
            } else if (typeof nextValue === "string") {
              stmtUpsertSpeakerName.run(id, speaker, nextValue);
            }
          }
        }

        if (patch.title !== undefined) {
          stmtUpdateTitle.run(patch.title, id);
          indexMeetingInternal(id);
        }

        const updated = stmtGetMeetingById.get(id) as RawMeetingRow;
        return loadMeetingDetail(updated);
      });

      return tx();
    },

    insertSegment(input: InsertSegmentInput): MeetingSegment {
      const id = crypto.randomUUID();
      stmtInsertSegment.run({
        id,
        meeting_id: input.meetingId,
        idx: input.idx,
        speaker: input.speaker,
        start_ms: input.startMs,
        end_ms: input.endMs,
        text: input.text,
      });

      return {
        id,
        meetingId: input.meetingId,
        idx: input.idx,
        speaker: input.speaker,
        startMs: input.startMs,
        endMs: input.endMs,
        text: input.text,
        textEn: null,
      };
    },

    setStatus(meetingId: string, status: MeetingStatus): boolean {
      const validated = MeetingStatusSchema.parse(status);
      const info = stmtSetStatus.run(validated, meetingId);
      return info.changes > 0;
    },

    finalizeMeeting(meetingId: string, input: FinalizeMeetingInput): boolean {
      const status = MeetingStatusSchema.parse(input.status ?? "done");
      if (input.speakerRefinement !== undefined) {
        const refinement = SpeakerRefinementStatusSchema.parse(input.speakerRefinement);
        const info = stmtFinalizeMeetingWithRefinement.run(
          input.endedAt,
          Math.max(0, Math.round(input.durationMs)),
          status,
          refinement,
          meetingId,
        );
        return info.changes > 0;
      }
      const info = stmtFinalizeMeeting.run(
        input.endedAt,
        Math.max(0, Math.round(input.durationMs)),
        status,
        meetingId,
      );
      return info.changes > 0;
    },

    completeSpeakerRefinement(meetingId: string, status: "skipped" | "failed"): boolean {
      const tx = db.transaction((): boolean => {
        const existing = stmtGetMeetingById.get(meetingId) as RawMeetingRow | undefined;
        if (
          !existing ||
          existing.status !== "finalizing" ||
          existing.speaker_refinement !== "pending"
        ) {
          return false;
        }
        stmtSetSpeakerRefinement.run(status, meetingId);
        return true;
      });
      return tx();
    },

    applyRefinedSpeakers(
      meetingId: string,
      updates: ReadonlyArray<{ id: string; speaker: string }>,
    ): ApplyRefinedSpeakersResult {
      const tx = db.transaction((): ApplyRefinedSpeakersResult => {
        const existing = stmtGetMeetingById.get(meetingId) as RawMeetingRow | undefined;
        if (!existing) {
          return { outcome: "missing" };
        }
        if (existing.status !== "finalizing" || existing.speaker_refinement !== "pending") {
          return { outcome: "not_pending" };
        }

        const customNames = stmtGetSpeakerNames.all(meetingId) as RawSpeakerNameRow[];
        if (customNames.length > 0) {
          stmtSetSpeakerRefinement.run("skipped", meetingId);
          return { outcome: "skipped_custom_names" };
        }

        for (const item of updates) {
          stmtUpdateSegmentSpeaker.run(item.speaker, item.id, meetingId);
        }
        stmtSetSpeakerRefinement.run("done", meetingId);
        indexMeetingInternal(meetingId);
        return { outcome: "done" };
      });
      return tx();
    },

    setTranslationStatus(meetingId: string, status: TranslationStatus): boolean {
      const parsed = TranslationStatusSchema.parse(status);
      const info = stmtSetTranslationStatus.run(parsed, meetingId);
      return info.changes > 0;
    },

    applyTranslatedSegments(
      meetingId: string,
      updates: ReadonlyArray<{ idx: number; textEn: string }>,
    ): ApplyTranslatedSegmentsResult {
      const tx = db.transaction((): ApplyTranslatedSegmentsResult => {
        const existing = stmtGetMeetingById.get(meetingId) as RawMeetingRow | undefined;
        if (!existing) {
          return { outcome: "missing" };
        }
        if (existing.translation_status !== "pending") {
          return { outcome: "not_pending" };
        }

        const currentSegments = stmtGetSegments.all(meetingId) as RawSegmentRow[];
        if (currentSegments.length === 0 || updates.length !== currentSegments.length) {
          return { outcome: "mismatch" };
        }

        const updateByIdx = new Map<number, string>();
        for (const item of updates) {
          if (updateByIdx.has(item.idx)) {
            return { outcome: "mismatch" };
          }
          updateByIdx.set(item.idx, item.textEn);
        }

        for (const seg of currentSegments) {
          const translated = updateByIdx.get(seg.idx);
          if (translated === undefined) {
            return { outcome: "mismatch" };
          }
          if (seg.text.trim().length > 0 && translated.trim().length === 0) {
            return { outcome: "mismatch" };
          }
        }

        for (const seg of currentSegments) {
          stmtUpdateSegmentTranslation.run(updateByIdx.get(seg.idx)!, meetingId, seg.idx);
        }
        stmtSetTranslationStatus.run("done", meetingId);
        indexMeetingInternal(meetingId);
        return { outcome: "done" };
      });
      return tx();
    },

    recordTranslationFailure(meetingId: string): boolean {
      const info = stmtRecordTranslationFailure.run(meetingId);
      return info.changes > 0;
    },

    recoverStaleMeetings(): StaleRecoveryResult {
      const tx = db.transaction((): StaleRecoveryResult => {
        const stale = stmtFindStaleMeetings.all() as Array<{
          id: string;
          status: string;
          started_at: string;
          ended_at: string | null;
          summary: string | null;
          speaker_refinement: string | null;
        }>;
        const resetTranslationChanges = stmtResetPendingTranslations.run().changes;
        const notesPendingIds: string[] = [];

        for (const row of stale) {
          if (row.speaker_refinement === "pending") {
            stmtSetSpeakerRefinement.run("failed", row.id);
          }

          const seg = stmtGetSegmentSummary.get(row.id) as {
            seg_count: number;
            max_end_ms: number | null;
          };
          const startedMs = Date.parse(row.started_at);

          let endedAt: string;
          let durationMs: number;
          if (seg.seg_count > 0 && seg.max_end_ms !== null && Number.isFinite(startedMs)) {
            endedAt = new Date(startedMs + seg.max_end_ms).toISOString();
            durationMs = seg.max_end_ms;
          } else {
            endedAt = new Date().toISOString();
            durationMs = Number.isFinite(startedMs)
              ? Math.max(0, Date.parse(endedAt) - startedMs)
              : 0;
          }

          if (row.status === "recording") {
            if (seg.seg_count > 0) {
              stmtFinalizeMeeting.run(endedAt, durationMs, "finalizing", row.id);
              indexMeetingInternal(row.id);
              notesPendingIds.push(row.id);
            } else {
              stmtFinalizeMeeting.run(endedAt, durationMs, "done", row.id);
            }
          } else {
            // Stale "finalizing": if it has segments and no summary, mark notes_failed for retry.
            const nextStatus: MeetingStatus =
              seg.seg_count > 0 && row.summary === null ? "notes_failed" : "done";
            if (row.ended_at === null) {
              stmtFinalizeMeeting.run(endedAt, durationMs, nextStatus, row.id);
            } else {
              stmtSetStatus.run(nextStatus, row.id);
            }
            if (nextStatus === "notes_failed") {
              indexMeetingInternal(row.id);
            }
          }
        }

        const extraTranslationRecovered = stale.length === 0 ? resetTranslationChanges : 0;
        return { recoveredCount: stale.length + extraTranslationRecovered, notesPendingIds };
      });
      return tx();
    },

    setNotes(meetingId: string, notes: SetNotesInput): MeetingDetail | null {
      const status = MeetingStatusSchema.parse(notes.status ?? "done");
      const tx = db.transaction((): MeetingDetail | null => {
        const existing = stmtGetMeetingById.get(meetingId) as RawMeetingRow | undefined;
        if (!existing) {
          return null;
        }

        stmtUpdateNotesFields.run(
          notes.title,
          notes.summary,
          status,
          notes.notesLanguage ?? null,
          meetingId,
        );
        stmtDeleteDecisions.run(meetingId);
        for (const text of notes.decisions) {
          stmtInsertDecision.run(crypto.randomUUID(), meetingId, text);
        }

        stmtDeleteActionItems.run(meetingId);
        for (const item of notes.actionItems) {
          stmtInsertActionItem.run(
            crypto.randomUUID(),
            meetingId,
            item.text,
            item.owner ?? null,
            item.due ?? null,
          );
        }

        indexMeetingInternal(meetingId);

        const updated = stmtGetMeetingById.get(meetingId) as RawMeetingRow;
        return loadMeetingDetail(updated);
      });

      return tx();
    },

    recordNotesFailure(meetingId: string, errorClass: string): MeetingDetail | null {
      const tx = db.transaction((): MeetingDetail | null => {
        const existing = stmtGetMeetingById.get(meetingId) as RawMeetingRow | undefined;
        if (!existing) {
          return null;
        }

        // Preserve existing notes when regeneration fails on an already-summarized meeting.
        const nextStatus: MeetingStatus = existing.summary !== null ? "done" : "notes_failed";
        stmtRecordNotesFailure.run(nextStatus, errorClass, meetingId);
        indexMeetingInternal(meetingId);

        const updated = stmtGetMeetingById.get(meetingId) as RawMeetingRow;
        return loadMeetingDetail(updated);
      });

      return tx();
    },

    indexMeeting(meetingId: string): void {
      const tx = db.transaction(() => {
        indexMeetingInternal(meetingId);
      });
      tx();
    },

    searchMeetings(rawQuery: string, limit = 20): SearchResultItem[] {
      const ftsQuery = buildSafeFtsQuery(rawQuery);
      if (!ftsQuery) {
        return [];
      }
      const nonce = crypto.randomBytes(8).toString("hex");
      const openMark = `__VX_S_${nonce}__`;
      const closeMark = `__VX_E_${nonce}__`;
      const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
      const rows = stmtSearchFts.all(openMark, closeMark, ftsQuery, safeLimit) as RawSearchRow[];
      return rows.map((row) => ({
        meetingId: row.meetingId,
        title: row.title,
        createdAt: row.createdAt,
        status: MeetingStatusSchema.parse(row.status),
        snippet: parseSnippetToParts(row.rawSnippet ?? "", openMark, closeMark),
      }));
    },

    findAskCandidateMeetingIds(ftsQuery: string, limit = 5): string[] {
      const trimmed = ftsQuery.trim();
      if (!trimmed) {
        return [];
      }
      const safeLimit = Math.max(1, Math.min(20, Math.floor(limit)));
      const rows = stmtFindAskCandidateIds.all(trimmed, safeLimit) as Array<{
        meetingId: string;
      }>;
      return rows.map((r) => r.meetingId);
    },

    createShareToken(meetingId: string): string | null {
      const tx = db.transaction((): string | null => {
        const existing = stmtGetShareToken.get(meetingId) as
          { share_token: string | null } | undefined;
        if (!existing) {
          return null;
        }
        if (existing.share_token) {
          return existing.share_token;
        }

        const token = crypto.randomBytes(32).toString("base64url");
        stmtSetShareToken.run(token, meetingId);
        return token;
      });

      return tx();
    },

    revokeShareToken(meetingId: string): boolean {
      const info = stmtRevokeShareToken.run(meetingId);
      return info.changes > 0;
    },

    getMeetingByShareToken(token: string): SharedMeetingView | null {
      const row = stmtGetMeetingByShareToken.get(token) as RawMeetingRow | undefined;
      if (!row) {
        return null;
      }
      const detail = loadMeetingDetail(row);
      return {
        id: detail.id,
        title: detail.title,
        status: detail.status,
        source: detail.source,
        isDemo: detail.isDemo,
        language: detail.language,
        notesLanguage: detail.notesLanguage,
        translationStatus: detail.translationStatus,
        startedAt: detail.startedAt,
        endedAt: detail.endedAt,
        durationMs: detail.durationMs,
        summary: detail.summary,
        createdAt: detail.createdAt,
        segments: detail.segments,
        decisions: detail.decisions,
        actionItems: detail.actionItems,
        speakerNames: detail.speakerNames,
      };
    },

    saveChatPair(input: SaveChatPairInput): boolean {
      const tx = db.transaction((): boolean => {
        if (input.meetingId !== null) {
          const meeting = stmtGetMeetingById.get(input.meetingId) as RawMeetingRow | undefined;
          if (!meeting || meeting.is_demo === 1) {
            return false;
          }
        }

        for (const src of input.sources) {
          const exists = stmtCheckSourceSegmentExists.get(src.meetingId, src.idx) as
            { ok: number } | undefined;
          if (!exists) {
            return false;
          }
        }

        const pairId = crypto.randomUUID();
        const userId = crypto.randomUUID();
        const assistantId = crypto.randomUUID();
        const baseDate = input.createdAt ? new Date(input.createdAt) : new Date();
        const userCreatedAt = baseDate.toISOString();
        const assistantCreatedAt = new Date(baseDate.getTime() + 1).toISOString();

        stmtInsertChatMessage.run({
          id: userId,
          pair_id: pairId,
          meeting_id: input.meetingId,
          role: "user",
          content: input.question,
          mode: null,
          found: null,
          created_at: userCreatedAt,
        });

        stmtInsertChatMessage.run({
          id: assistantId,
          pair_id: pairId,
          meeting_id: input.meetingId,
          role: "assistant",
          content: input.assistantContent,
          mode: input.mode,
          found: input.found ? 1 : 0,
          created_at: assistantCreatedAt,
        });

        for (const src of input.sources) {
          stmtInsertChatSource.run(assistantId, src.meetingId, src.sourceId, src.idx);
        }

        const countRow = (
          input.meetingId !== null
            ? stmtCountMeetingChatMessages.get(input.meetingId)
            : stmtCountGlobalChatMessages.get()
        ) as { cnt: number };

        if (countRow.cnt > 200) {
          const excessPairs = Math.ceil((countRow.cnt - 200) / 2);
          const pairRows = (
            input.meetingId !== null
              ? stmtOldestMeetingPairIds.all(input.meetingId, excessPairs)
              : stmtOldestGlobalPairIds.all(excessPairs)
          ) as Array<{ pair_id: string }>;

          for (const row of pairRows) {
            stmtDeleteChatByPairId.run(row.pair_id);
          }
        }

        return true;
      });

      return tx();
    },

    listChatHistory(meetingId?: string): ChatMessage[] | null {
      if (meetingId !== undefined) {
        const meeting = stmtGetMeetingById.get(meetingId) as RawMeetingRow | undefined;
        if (!meeting) {
          return null;
        }
      }

      const rows = (
        meetingId !== undefined
          ? stmtGetMeetingChatJoined.all(meetingId)
          : stmtGetGlobalChatJoined.all()
      ) as Array<{
        msg_id: string;
        pair_id: string;
        thread_meeting_id: string | null;
        role: string;
        content: string;
        mode: string | null;
        found: number | null;
        created_at: string;
        source_id: string | null;
        src_meeting_id: string | null;
        src_idx: number | null;
        src_meeting_title: string | null;
        src_start_ms: number | null;
        src_display_speaker: string | null;
        src_seg_text: string | null;
        src_seg_text_en: string | null;
      }>;

      const byId = new Map<string, ChatMessage>();
      for (const row of rows) {
        let message = byId.get(row.msg_id);
        if (!message) {
          message = {
            id: row.msg_id,
            pairId: row.pair_id,
            meetingId: row.thread_meeting_id,
            role: ChatRoleSchema.parse(row.role),
            content: row.content,
            mode: row.mode !== null ? AskModeSchema.parse(row.mode) : null,
            found: row.found === null ? null : row.found === 1,
            createdAt: row.created_at,
            sources: [],
          };
          byId.set(row.msg_id, message);
        }

        if (
          row.source_id !== null &&
          row.src_meeting_id !== null &&
          row.src_idx !== null &&
          row.src_meeting_title !== null &&
          row.src_start_ms !== null &&
          row.src_display_speaker !== null &&
          row.src_seg_text !== null
        ) {
          const translated = row.src_seg_text_en?.trim();
          const sourceText =
            translated && translated !== row.src_seg_text.trim()
              ? `${row.src_seg_text} [English translation: ${translated}]`
              : row.src_seg_text;
          const source: AskSource = {
            sourceId: row.source_id,
            meetingId: row.src_meeting_id,
            meetingTitle: row.src_meeting_title,
            idx: row.src_idx,
            startMs: row.src_start_ms,
            speaker: row.src_display_speaker,
            text: formatTranscriptLine({
              startMs: row.src_start_ms,
              speaker: row.src_display_speaker,
              text: sourceText,
            }),
          };
          message.sources.push(source);
        }
      }

      return Array.from(byId.values());
    },

    clearChatHistory(meetingId?: string): boolean | null {
      if (meetingId !== undefined) {
        const meeting = stmtGetMeetingById.get(meetingId) as RawMeetingRow | undefined;
        if (!meeting) {
          return null;
        }
        stmtDeleteMeetingChatThread.run(meetingId);
        return true;
      }

      stmtDeleteGlobalChatThread.run();
      return true;
    },

    async hardDeleteMeeting(meetingId: string): Promise<boolean> {
      const tx = db.transaction((): { deleted: boolean; audioPath: string | null } => {
        const existing = stmtGetMeetingById.get(meetingId) as RawMeetingRow | undefined;
        if (!existing) {
          return { deleted: false, audioPath: null };
        }

        // Delete any chat pair (in per-meeting OR global threads) citing this meeting so no quoted question/answer survives.
        stmtDeleteChatPairsCitingMeeting.run(meetingId);
        // Delete FTS5 rows explicitly (FTS5 virtual tables do not support ON DELETE CASCADE).
        stmtDeleteFtsByMeeting.run(meetingId);
        // Clear share token and remove meeting row (cascades to segments, decisions, action_items, highlights, speaker_names, chat_messages).
        stmtSetShareToken.run(null, meetingId);
        stmtDeleteMeeting.run(meetingId);

        return { deleted: true, audioPath: existing.audio_path };
      });

      const result = tx();
      if (!result.deleted) {
        return false;
      }

      // Truncate the WAL file so deleted content does not linger on disk in -wal or .db pages.
      if (db.name !== "" && db.name !== ":memory:") {
        db.pragma("wal_checkpoint(TRUNCATE)");
      }

      if (result.audioPath) {
        const resolvedAudioPath = resolveAudioPathWithinDir(options.audioDir, result.audioPath);
        await fs.promises.rm(resolvedAudioPath, { force: true });
      }

      return true;
    },
  };
}
