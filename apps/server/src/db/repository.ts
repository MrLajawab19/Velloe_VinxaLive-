import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type ActionItemRecord,
  type AskMode,
  AskModeSchema,
  type AskSource,
  type BotMediaDeletionStatus,
  BotMediaDeletionStatusSchema,
  type BotProvider,
  BotProviderSchema,
  type BotStatus,
  BotStatusSchema,
  type BotTranscriptStatus,
  BotTranscriptStatusSchema,
  type ChatMessage,
  ChatRoleSchema,
  type DecisionRecord,
  type Folder,
  formatTranscriptLine,
  type Meeting,
  type MeetingDetail,
  type MeetingParticipant,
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

export class FolderConflictError extends Error {
  constructor(message = "A folder with this name already exists") {
    super(message);
    this.name = "FolderConflictError";
  }
}

export class FolderNotFoundError extends Error {
  constructor(message = "Folder not found") {
    super(message);
    this.name = "FolderNotFoundError";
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
  folder_id?: string | null;
  folder_name?: string | null;
  consent_at: string;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
  summary: string | null;
  last_notes_error: string | null;
  speaker_refinement: string | null;
  translation_status?: string | null;
  bot_provider?: string | null;
  bot_id?: string | null;
  bot_status?: string | null;
  bot_error_code?: string | null;
  bot_transcript_status?: string | null;
  bot_media_deletion_status?: string | null;
  bot_realtime_mode?: number;
  share_token: string | null;
  audio_path: string | null;
  created_at: string;
}

interface RawSegmentRow {
  id: string;
  meeting_id: string;
  idx: number;
  speaker: string;
  participant_id?: string | null;
  provider_event_key?: string | null;
  start_ms: number;
  end_ms: number;
  text: string;
  text_en?: string | null;
}

interface RawParticipantRow {
  id: string;
  meeting_id: string;
  platform_participant_id: string;
  speaker_key: string;
  display_name: string | null;
  is_host: number;
  joined_at: string | null;
  left_at: string | null;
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

interface RawFolderRow {
  id: string;
  name: string;
  created_at: string;
  meeting_count?: number;
}

export type SearchHit = SearchResultItem;

export interface CreateMeetingInput {
  id?: string;
  source: MeetingSource;
  language: string;
  notesLanguage?: NotesLanguage;
  folderId?: string | null;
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
  participantId?: string | null;
  providerEventKey?: string | null;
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
  folderId?: string | null;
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
    folderId: row.folder_id ?? null,
    folderName: row.folder_name ?? null,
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
    botProvider: row.bot_provider ? BotProviderSchema.parse(row.bot_provider) : null,
    botStatus: row.bot_status ? BotStatusSchema.parse(row.bot_status) : null,
    botErrorCode: row.bot_error_code ?? null,
    botTranscriptStatus: row.bot_transcript_status
      ? BotTranscriptStatusSchema.parse(row.bot_transcript_status)
      : null,
    botMediaDeletionStatus: row.bot_media_deletion_status
      ? BotMediaDeletionStatusSchema.parse(row.bot_media_deletion_status)
      : null,
    botRealtimeMode: row.bot_realtime_mode === 1,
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
    participantId: row.participant_id ?? null,
    startMs: row.start_ms,
    endMs: row.end_ms,
    text: row.text,
    textEn: row.text_en ?? null,
  };
}

function mapParticipantRow(row: RawParticipantRow): MeetingParticipant {
  return {
    id: row.id,
    meetingId: row.meeting_id,
    platformParticipantId: row.platform_participant_id,
    speakerKey: row.speaker_key,
    displayName: row.display_name ?? null,
    isHost: row.is_host === 1,
    joinedAt: row.joined_at ?? null,
    leftAt: row.left_at ?? null,
  };
}

/**
 * Resolves display names per "Speaker N" key with manual overrides always winning,
 * duplicate participant display names disambiguated cleanly, and missing names marked unidentified.
 */
export function resolveEffectiveSpeakerNames(
  participants: readonly Pick<MeetingParticipant, "speakerKey" | "displayName">[],
  manualOverrides: ReadonlyMap<string, string>,
): SpeakerNameMap {
  const effective: SpeakerNameMap = {};
  const autoNameCounts = new Map<string, number>();

  for (const participant of participants) {
    if (manualOverrides.has(participant.speakerKey)) {
      continue;
    }
    const clean = participant.displayName?.trim();
    if (clean) {
      const lower = clean.toLowerCase();
      autoNameCounts.set(lower, (autoNameCounts.get(lower) ?? 0) + 1);
    }
  }

  for (const participant of participants) {
    if (manualOverrides.has(participant.speakerKey)) {
      continue;
    }
    const clean = participant.displayName?.trim();
    let label: string;
    if (!clean) {
      label = `Unidentified (${participant.speakerKey})`;
    } else if ((autoNameCounts.get(clean.toLowerCase()) ?? 0) > 1) {
      label = `${clean} (${participant.speakerKey})`;
    } else {
      label = clean;
    }
    Object.defineProperty(effective, participant.speakerKey, {
      value: label,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }

  for (const [speakerKey, displayName] of manualOverrides.entries()) {
    if (SPEAKER_KEY_REGEX.test(speakerKey)) {
      Object.defineProperty(effective, speakerKey, {
        value: displayName,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }

  return effective;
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
  activeBotMeetingIds: string[];
}

export interface ReserveBotMeetingInput {
  id?: string;
  language: string;
  notesLanguage?: NotesLanguage;
  folderId?: string | null;
  isDemo?: boolean;
  botProvider: BotProvider;
  botRealtimeMode: boolean;
  maxActiveRealBots?: number;
  title?: string;
}

export type ReserveBotMeetingResult =
  { outcome: "reserved"; meeting: Meeting } | { outcome: "limit_reached"; activeCount: number };

export interface UpsertParticipantInput {
  platformParticipantId: string;
  displayName?: string | null;
  isHost?: boolean;
  joinedAt?: string | null;
  leftAt?: string | null;
  clearLeftAt?: boolean;
}

export interface AppendBotSegmentInput {
  meetingId: string;
  platformParticipantId?: string | null;
  displayName?: string | null;
  isHost?: boolean;
  text: string;
  startMs: number;
  endMs: number;
  providerEventKey: string;
}

export interface AuthoritativeBotSegment {
  platformParticipantId?: string | null;
  displayName?: string | null;
  isHost?: boolean;
  text: string;
  startMs: number;
  endMs: number;
  providerEventKey: string;
}

export interface ReconcileBotTranscriptInput {
  meetingId: string;
  participants?: readonly UpsertParticipantInput[];
  authoritativeSegments?: readonly AuthoritativeBotSegment[];
  durationMs: number;
  endedAt: string;
  incomplete?: boolean;
  errorCode?: string | null;
}

export type ReconcileBotTranscriptResult =
  | { outcome: "reconciled"; shouldEnqueueNotes: boolean; segmentCount: number }
  | { outcome: "already_done" }
  | { outcome: "missing" };

export interface UpdateBotStatusInput {
  botStatus: BotStatus;
  botErrorCode?: string | null;
  botTranscriptStatus?: BotTranscriptStatus;
  endedAt?: string | null;
  durationMs?: number | null;
}

export interface InternalBotMeetingInfo {
  id: string;
  botId: string | null;
  botProvider: BotProvider | null;
  botStatus: BotStatus | null;
  botTranscriptStatus: BotTranscriptStatus | null;
  botMediaDeletionStatus: BotMediaDeletionStatus | null;
  botRealtimeMode: boolean;
  isDemo: boolean;
  status: MeetingStatus;
  language: string;
  notesLanguage: NotesLanguage;
  startedAt: string;
  summary: string | null;
}

export interface SaveChatPairInput {
  meetingId: string | null;
  folderId?: string | null;
  question: string;
  assistantContent: string;
  mode: AskMode;
  found: boolean;
  sources: ReadonlyArray<{ meetingId: string; sourceId: string; idx: number }>;
  createdAt?: string;
}

export type ChatScope = string | { meetingId?: string; folderId?: string };

export interface RagChunkWriteInput {
  chunkIndex: number;
  startIdx: number;
  endIdx: number;
  startMs: number;
  speaker: string;
  content: string;
  embedding: Float32Array;
}

export interface RagVectorMeta {
  provider: string;
  model: string;
  dimensions: number;
}

export interface RagVectorHit {
  chunkRowid: number;
  meetingId: string;
  meetingTitle: string;
  chunkIndex: number;
  startIdx: number;
  endIdx: number;
  startMs: number;
  speaker: string;
  content: string;
  distance: number;
}

export interface MeetingRepository {
  createMeeting(input: CreateMeetingInput): Meeting;
  getMeeting(id: string): MeetingDetail | null;
  listMeetings(folderId?: string): Meeting[];
  updateMeeting(id: string, patch: UpdateMeetingInput): MeetingDetail | null;
  createFolder(name: string): Folder;
  listFolders(): Folder[];
  getFolder(id: string): Folder | null;
  updateFolder(id: string, name: string): Folder | null;
  deleteFolder(id: string): boolean;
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
  findAskCandidateMeetingIds(ftsQuery: string, limit?: number, folderId?: string): string[];
  listAskEligibleMeetingIds(folderId?: string): string[];
  getRagVectorMeta(): RagVectorMeta | null;
  ensureRagVectorIndex(dimensions: number, provider: string, model: string): void;
  hasCurrentRagIndex(meetingId: string, provider: string, model: string): boolean;
  listMeetingsNeedingRagIndex(
    provider: string,
    model: string,
    scope?: { meetingId?: string; folderId?: string },
  ): string[];
  upsertMeetingRagChunks(
    meetingId: string,
    meta: RagVectorMeta,
    chunks: readonly RagChunkWriteInput[],
  ): boolean;
  searchRagVectors(
    queryEmbedding: Float32Array,
    options: { limit: number; meetingId?: string; folderId?: string },
  ): RagVectorHit[];
  createShareToken(meetingId: string): string | null;
  revokeShareToken(meetingId: string): boolean;
  getMeetingByShareToken(token: string): SharedMeetingView | null;
  saveChatPair(input: SaveChatPairInput): boolean;
  listChatHistory(scope?: ChatScope): ChatMessage[] | null;
  clearChatHistory(scope?: ChatScope): boolean | null;
  hardDeleteMeeting(meetingId: string): Promise<boolean>;
  countActiveRealBots(): number;
  reserveBotMeeting(input: ReserveBotMeetingInput): ReserveBotMeetingResult;
  attachRemoteBotId(meetingId: string, botId: string, botStatus?: BotStatus): boolean;
  markBotCreateFailure(meetingId: string, errorCode: string): boolean;
  getInternalBotInfo(meetingId: string): InternalBotMeetingInfo | null;
  getMeetingIdByBotId(botId: string): string | null;
  listActiveBotMeetings(): InternalBotMeetingInfo[];
  listPendingMediaDeletionMeetings(): InternalBotMeetingInfo[];
  recordWebhookEventIfNew(eventId: string, botId: string | null, eventType: string): boolean;
  upsertBotParticipant(meetingId: string, input: UpsertParticipantInput): MeetingParticipant | null;
  appendBotTranscriptSegment(input: AppendBotSegmentInput): MeetingSegment | null;
  updateBotStatus(meetingId: string, input: UpdateBotStatusInput): boolean;
  setBotMediaDeletionStatus(meetingId: string, status: BotMediaDeletionStatus): boolean;
  reconcileBotFinalTranscript(input: ReconcileBotTranscriptInput): ReconcileBotTranscriptResult;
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
      id, title, status, source, is_demo, language, notes_language, folder_id,
      consent_at, started_at, ended_at, duration_ms,
      summary, share_token, audio_path, created_at
    ) VALUES (
      @id, @title, @status, @source, @is_demo, @language, @notes_language, @folder_id,
      @consent_at, @started_at, NULL, NULL,
      NULL, NULL, @audio_path, @created_at
    )
  `);

  const stmtGetMeetingById = db.prepare(`
    SELECT m.*, f.name AS folder_name
    FROM meetings m
    LEFT JOIN folders f ON f.id = m.folder_id
    WHERE m.id = ?
  `);

  const stmtListMeetings = db.prepare(`
    SELECT m.*, f.name AS folder_name
    FROM meetings m
    LEFT JOIN folders f ON f.id = m.folder_id
    ORDER BY m.created_at DESC, m.rowid DESC
  `);

  const stmtListMeetingsByFolder = db.prepare(`
    SELECT m.*, f.name AS folder_name
    FROM meetings m
    LEFT JOIN folders f ON f.id = m.folder_id
    WHERE m.folder_id = ?
    ORDER BY m.created_at DESC, m.rowid DESC
  `);

  const stmtListUnfiledMeetings = db.prepare(`
    SELECT m.*, NULL AS folder_name
    FROM meetings m
    WHERE m.folder_id IS NULL
    ORDER BY m.created_at DESC, m.rowid DESC
  `);

  const stmtInsertFolder = db.prepare(`
    INSERT INTO folders (id, name, created_at) VALUES (?, ?, ?)
  `);

  const stmtGetFolderById = db.prepare(`
    SELECT
      f.id,
      f.name,
      f.created_at,
      (SELECT COUNT(*) FROM meetings m WHERE m.folder_id = f.id) AS meeting_count
    FROM folders f
    WHERE f.id = ?
  `);

  const stmtGetFolderByName = db.prepare(`
    SELECT id, name, created_at FROM folders WHERE name = ? COLLATE NOCASE
  `);

  const stmtListFolders = db.prepare(`
    SELECT
      f.id,
      f.name,
      f.created_at,
      COUNT(m.id) AS meeting_count
    FROM folders f
    LEFT JOIN meetings m ON m.folder_id = f.id
    GROUP BY f.id
    ORDER BY f.name COLLATE NOCASE ASC, f.created_at ASC
  `);

  const stmtUpdateFolderName = db.prepare(`
    UPDATE folders SET name = ? WHERE id = ?
  `);

  const stmtDeleteFolder = db.prepare(`
    DELETE FROM folders WHERE id = ?
  `);

  const stmtUpdateMeetingFolder = db.prepare(`
    UPDATE meetings SET folder_id = ? WHERE id = ?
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
    UNION
    SELECT DISTINCT speaker_key AS speaker FROM meeting_participants WHERE meeting_id = ?
  `);

  const stmtGetParticipants = db.prepare(`
    SELECT * FROM meeting_participants WHERE meeting_id = ? ORDER BY rowid ASC
  `);

  const stmtGetParticipantByPlatformId = db.prepare(`
    SELECT * FROM meeting_participants WHERE meeting_id = ? AND platform_participant_id = ?
  `);

  const stmtInsertParticipant = db.prepare(`
    INSERT INTO meeting_participants (
      id, meeting_id, platform_participant_id, speaker_key, display_name, is_host, joined_at, left_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const stmtUpdateParticipant = db.prepare(`
    UPDATE meeting_participants
    SET display_name = ?, is_host = ?, joined_at = ?, left_at = ?
    WHERE id = ?
  `);

  const stmtRecordWebhookEvent = db.prepare(`
    INSERT OR IGNORE INTO bot_webhook_events (event_id, bot_id, event_type, received_at)
    VALUES (?, ?, ?, ?)
  `);

  const stmtCountActiveRealBots = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM meetings
    WHERE bot_provider = 'recall'
      AND bot_status IN (
        'queued',
        'joining',
        'in_waiting_room',
        'in_call_not_recording',
        'recording',
        'call_ended',
        'transcript_processing'
      )
  `);

  const stmtInsertBotMeeting = db.prepare(`
    INSERT INTO meetings (
      id, title, status, source, is_demo, language, notes_language, folder_id,
      consent_at, started_at, ended_at, duration_ms,
      summary, share_token, audio_path, created_at,
      speaker_refinement, bot_provider, bot_id, bot_status,
      bot_error_code, bot_transcript_status, bot_media_deletion_status, bot_realtime_mode
    ) VALUES (
      @id, @title, @status, 'google_meet_bot', @is_demo, @language, @notes_language, @folder_id,
      @consent_at, @started_at, NULL, NULL,
      NULL, NULL, NULL, @created_at,
      'skipped', @bot_provider, NULL, 'queued',
      NULL, 'pending', @bot_media_deletion_status, @bot_realtime_mode
    )
  `);

  const stmtAttachRemoteBotId = db.prepare(`
    UPDATE meetings SET bot_id = ?, bot_status = ? WHERE id = ?
  `);

  const stmtMarkBotCreateFailure = db.prepare(`
    UPDATE meetings
    SET status = 'done',
        bot_status = 'failed',
        bot_error_code = ?,
        bot_transcript_status = 'failed',
        bot_media_deletion_status = 'not_applicable'
    WHERE id = ?
  `);

  const stmtGetMeetingByBotId = db.prepare(`
    SELECT * FROM meetings WHERE bot_id = ?
  `);

  const stmtListActiveBotMeetings = db.prepare(`
    SELECT * FROM meetings
    WHERE source = 'google_meet_bot'
      AND bot_status IN (
        'queued',
        'joining',
        'in_waiting_room',
        'in_call_not_recording',
        'recording',
        'call_ended',
        'transcript_processing'
      )
  `);

  const stmtListPendingMediaDeletions = db.prepare(`
    SELECT * FROM meetings
    WHERE bot_provider = 'recall'
      AND bot_id IS NOT NULL
      AND bot_status IN ('done', 'failed')
      AND bot_media_deletion_status IN ('pending', 'failed')
  `);

  const stmtUpdateBotStatus = db.prepare(`
    UPDATE meetings
    SET bot_status = ?,
        bot_error_code = COALESCE(?, bot_error_code),
        bot_transcript_status = COALESCE(?, bot_transcript_status),
        ended_at = COALESCE(?, ended_at),
        duration_ms = COALESCE(?, duration_ms)
    WHERE id = ?
  `);

  const stmtSetBotMediaDeletionStatus = db.prepare(`
    UPDATE meetings SET bot_media_deletion_status = ? WHERE id = ?
  `);

  const stmtFindSegmentByProviderKey = db.prepare(`
    SELECT * FROM segments WHERE meeting_id = ? AND provider_event_key = ? LIMIT 1
  `);

  const stmtMaxSegmentIdx = db.prepare(`
    SELECT COALESCE(MAX(idx), -1) AS max_idx FROM segments WHERE meeting_id = ?
  `);

  const stmtDeleteSegmentsByMeeting = db.prepare(`
    DELETE FROM segments WHERE meeting_id = ?
  `);

  const stmtFinalizeReconciledBotMeeting = db.prepare(`
    UPDATE meetings
    SET ended_at = ?,
        duration_ms = ?,
        status = ?,
        speaker_refinement = 'skipped',
        bot_status = 'done',
        bot_transcript_status = ?,
        bot_error_code = COALESCE(?, bot_error_code)
    WHERE id = ?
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
    INSERT INTO segments (id, meeting_id, idx, speaker, participant_id, provider_event_key, start_ms, end_ms, text)
    VALUES (@id, @meeting_id, @idx, @speaker, @participant_id, @provider_event_key, @start_ms, @end_ms, @text)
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
      AND NOT (m.source = 'google_meet_bot' AND (m.bot_status IS NULL OR m.bot_status NOT IN ('done', 'failed')))
    ORDER BY bm25(search_idx, 0.0, 10.0, 4.0, 1.0, 3.0, 3.0) ASC, m.created_at DESC
    LIMIT ?
  `);

  const stmtFindAskCandidateIdsInFolder = db.prepare(`
    SELECT s.meeting_id AS meetingId
    FROM search_idx s
    JOIN meetings m ON m.id = s.meeting_id
    WHERE search_idx MATCH ?
      AND m.folder_id = ?
      AND m.is_demo = 0
      AND m.status != 'recording'
      AND NOT (m.source = 'google_meet_bot' AND (m.bot_status IS NULL OR m.bot_status NOT IN ('done', 'failed')))
    ORDER BY bm25(search_idx, 0.0, 10.0, 4.0, 1.0, 3.0, 3.0) ASC, m.created_at DESC
    LIMIT ?
  `);

  const stmtListEligibleAskMeetingsAll = db.prepare(`
    SELECT id FROM meetings
    WHERE is_demo = 0
      AND status != 'recording'
      AND NOT (source = 'google_meet_bot' AND (bot_status IS NULL OR bot_status NOT IN ('done', 'failed')))
    ORDER BY created_at DESC, rowid DESC
  `);

  const stmtListEligibleAskMeetingsInFolder = db.prepare(`
    SELECT id FROM meetings
    WHERE folder_id = ?
      AND is_demo = 0
      AND status != 'recording'
      AND NOT (source = 'google_meet_bot' AND (bot_status IS NULL OR bot_status NOT IN ('done', 'failed')))
    ORDER BY created_at DESC, rowid DESC
  `);

  const stmtGetRagVecMeta = db.prepare(`
    SELECT provider, model, dimensions FROM rag_vec_meta WHERE id = 1
  `);

  const stmtUpsertRagVecMeta = db.prepare(`
    INSERT INTO rag_vec_meta (id, provider, model, dimensions)
    VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      provider = excluded.provider,
      model = excluded.model,
      dimensions = excluded.dimensions
  `);

  const stmtCheckRagVecTableExists = db.prepare(`
    SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table', 'virtual') AND name = 'rag_vec_idx' LIMIT 1
  `);

  const stmtCountCurrentRagChunksForMeeting = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM rag_chunks
    WHERE meeting_id = ? AND embedding_provider = ? AND embedding_model = ?
  `);

  const stmtInsertRagChunk = db.prepare(`
    INSERT INTO rag_chunks (
      meeting_id, chunk_index, start_idx, end_idx, start_ms, speaker, content,
      embedding_provider, embedding_model, embedding_dim, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const stmtDeleteRagChunksByMeeting = db.prepare(`
    DELETE FROM rag_chunks WHERE meeting_id = ?
  `);

  const stmtClearAllRagChunks = db.prepare(`
    DELETE FROM rag_chunks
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
      id, pair_id, meeting_id, folder_id, role, content, mode, found, created_at
    ) VALUES (
      @id, @pair_id, @meeting_id, @folder_id, @role, @content, @mode, @found, @created_at
    )
  `);

  const stmtInsertChatSource = db.prepare(`
    INSERT INTO chat_message_sources (message_id, meeting_id, source_id, idx)
    VALUES (?, ?, ?, ?)
  `);

  const stmtCountMeetingChatMessages = db.prepare(`
    SELECT COUNT(*) AS cnt FROM chat_messages WHERE meeting_id = ?
  `);

  const stmtCountFolderChatMessages = db.prepare(`
    SELECT COUNT(*) AS cnt FROM chat_messages WHERE folder_id = ? AND meeting_id IS NULL
  `);

  const stmtCountGlobalChatMessages = db.prepare(`
    SELECT COUNT(*) AS cnt FROM chat_messages WHERE meeting_id IS NULL AND folder_id IS NULL
  `);

  const stmtOldestMeetingPairIds = db.prepare(`
    SELECT pair_id
    FROM chat_messages
    WHERE meeting_id = ?
    GROUP BY pair_id
    ORDER BY MIN(created_at) ASC, MIN(rowid) ASC
    LIMIT ?
  `);

  const stmtOldestFolderPairIds = db.prepare(`
    SELECT pair_id
    FROM chat_messages
    WHERE folder_id = ? AND meeting_id IS NULL
    GROUP BY pair_id
    ORDER BY MIN(created_at) ASC, MIN(rowid) ASC
    LIMIT ?
  `);

  const stmtOldestGlobalPairIds = db.prepare(`
    SELECT pair_id
    FROM chat_messages
    WHERE meeting_id IS NULL AND folder_id IS NULL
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

  const stmtDeleteFolderChatThread = db.prepare(`
    DELETE FROM chat_messages WHERE folder_id = ? AND meeting_id IS NULL
  `);

  const stmtDeleteGlobalChatThread = db.prepare(`
    DELETE FROM chat_messages WHERE meeting_id IS NULL AND folder_id IS NULL
  `);

  const stmtGetMeetingChatJoined = db.prepare(`
    WITH recent AS (
      SELECT id, pair_id, meeting_id, folder_id, role, content, mode, found, created_at, rowid AS sort_rowid
      FROM chat_messages
      WHERE meeting_id = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 100
    )
    SELECT
      r.id AS msg_id,
      r.pair_id AS pair_id,
      r.meeting_id AS thread_meeting_id,
      r.folder_id AS thread_folder_id,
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

  const stmtGetFolderChatJoined = db.prepare(`
    WITH recent AS (
      SELECT id, pair_id, meeting_id, folder_id, role, content, mode, found, created_at, rowid AS sort_rowid
      FROM chat_messages
      WHERE folder_id = ? AND meeting_id IS NULL
      ORDER BY created_at DESC, rowid DESC
      LIMIT 100
    )
    SELECT
      r.id AS msg_id,
      r.pair_id AS pair_id,
      r.meeting_id AS thread_meeting_id,
      r.folder_id AS thread_folder_id,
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
      SELECT id, pair_id, meeting_id, folder_id, role, content, mode, found, created_at, rowid AS sort_rowid
      FROM chat_messages
      WHERE meeting_id IS NULL AND folder_id IS NULL
      ORDER BY created_at DESC, rowid DESC
      LIMIT 100
    )
    SELECT
      r.id AS msg_id,
      r.pair_id AS pair_id,
      r.meeting_id AS thread_meeting_id,
      r.folder_id AS thread_folder_id,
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
    SELECT id, status, source, bot_provider, bot_id, bot_status, started_at, ended_at, summary, speaker_refinement
    FROM meetings
    WHERE status IN ('recording', 'finalizing')
       OR (source = 'google_meet_bot' AND bot_status IS NOT NULL AND bot_status NOT IN ('done', 'failed'))
  `);

  const stmtGetSegmentSummary = db.prepare(`
    SELECT COUNT(*) AS seg_count, MAX(end_ms) AS max_end_ms FROM segments WHERE meeting_id = ?
  `);

  function loadManualSpeakerOverrides(meetingId: string): Map<string, string> {
    const manual = new Map<string, string>();
    const speakerRows = stmtGetSpeakerNames.all(meetingId) as RawSpeakerNameRow[];
    for (const entry of speakerRows) {
      if (SPEAKER_KEY_REGEX.test(entry.speaker)) {
        manual.set(entry.speaker, entry.display_name);
      }
    }
    return manual;
  }

  function loadEffectiveSpeakerMap(meetingId: string): {
    participants: MeetingParticipant[];
    manualOverrides: Map<string, string>;
    speakerNames: SpeakerNameMap;
  } {
    const participants = (stmtGetParticipants.all(meetingId) as RawParticipantRow[]).map(
      mapParticipantRow,
    );
    const manualOverrides = loadManualSpeakerOverrides(meetingId);
    const speakerNames = resolveEffectiveSpeakerNames(participants, manualOverrides);
    return { participants, manualOverrides, speakerNames };
  }

  function allocateNextSpeakerKey(meetingId: string): string {
    const rows = stmtGetDistinctSpeakers.all(meetingId, meetingId) as Array<{ speaker: string }>;
    let maxNum = 0;
    for (const row of rows) {
      const match = /^Speaker (\d+)$/.exec(row.speaker);
      if (match?.[1]) {
        const num = Number.parseInt(match[1], 10);
        if (Number.isFinite(num) && num > maxNum) {
          maxNum = num;
        }
      }
    }
    return `Speaker ${maxNum + 1}`;
  }

  function upsertParticipantInternal(
    meetingId: string,
    input: UpsertParticipantInput,
  ): MeetingParticipant {
    const platformId = input.platformParticipantId.trim() || "__unknown__";
    const cleanDisplayName = input.displayName?.trim() || null;
    const existing = stmtGetParticipantByPlatformId.get(meetingId, platformId) as
      RawParticipantRow | undefined;

    if (!existing) {
      const id = crypto.randomUUID();
      const speakerKey = allocateNextSpeakerKey(meetingId);
      const isHost = input.isHost ? 1 : 0;
      const joinedAt = input.joinedAt ?? null;
      const leftAt = input.clearLeftAt ? null : (input.leftAt ?? null);
      stmtInsertParticipant.run(
        id,
        meetingId,
        platformId,
        speakerKey,
        cleanDisplayName,
        isHost,
        joinedAt,
        leftAt,
      );
      return {
        id,
        meetingId,
        platformParticipantId: platformId,
        speakerKey,
        displayName: cleanDisplayName,
        isHost: isHost === 1,
        joinedAt,
        leftAt,
      };
    }

    const nextDisplayName = cleanDisplayName !== null ? cleanDisplayName : existing.display_name;
    const nextIsHost = input.isHost !== undefined ? (input.isHost ? 1 : 0) : existing.is_host;
    const nextJoinedAt = input.joinedAt ?? existing.joined_at;
    const nextLeftAt = input.clearLeftAt
      ? null
      : input.leftAt !== undefined
        ? input.leftAt
        : existing.left_at;

    stmtUpdateParticipant.run(nextDisplayName, nextIsHost, nextJoinedAt, nextLeftAt, existing.id);

    return {
      id: existing.id,
      meetingId,
      platformParticipantId: existing.platform_participant_id,
      speakerKey: existing.speaker_key,
      displayName: nextDisplayName,
      isHost: nextIsHost === 1,
      joinedAt: nextJoinedAt,
      leftAt: nextLeftAt,
    };
  }

  function toInternalBotInfo(row: RawMeetingRow): InternalBotMeetingInfo {
    return {
      id: row.id,
      botId: row.bot_id ?? null,
      botProvider: row.bot_provider ? BotProviderSchema.parse(row.bot_provider) : null,
      botStatus: row.bot_status ? BotStatusSchema.parse(row.bot_status) : null,
      botTranscriptStatus: row.bot_transcript_status
        ? BotTranscriptStatusSchema.parse(row.bot_transcript_status)
        : null,
      botMediaDeletionStatus: row.bot_media_deletion_status
        ? BotMediaDeletionStatusSchema.parse(row.bot_media_deletion_status)
        : null,
      botRealtimeMode: row.bot_realtime_mode === 1,
      isDemo: row.is_demo === 1,
      status: MeetingStatusSchema.parse(row.status),
      language: row.language,
      notesLanguage: NotesLanguageSchema.catch("en").parse(row.notes_language ?? "en"),
      startedAt: row.started_at,
      summary: row.summary,
    };
  }

  function loadMeetingDetail(row: RawMeetingRow): MeetingDetail {
    const meeting = mapMeetingRow(row);
    const segments = (stmtGetSegments.all(meeting.id) as RawSegmentRow[]).map(mapSegmentRow);
    const decisions = (stmtGetDecisions.all(meeting.id) as RawDecisionRow[]).map(mapDecisionRow);
    const actionItems = (stmtGetActionItems.all(meeting.id) as RawActionItemRow[]).map(
      mapActionItemRow,
    );
    const { participants, speakerNames } = loadEffectiveSpeakerMap(meeting.id);

    return {
      ...meeting,
      segments,
      decisions,
      actionItems,
      speakerNames,
      participants,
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
      const folderId = input.folderId ?? null;
      if (folderId !== null && !stmtGetFolderById.get(folderId)) {
        throw new FolderNotFoundError();
      }

      const notesLanguage = NotesLanguageSchema.parse(input.notesLanguage ?? "en");

      stmtInsertMeeting.run({
        id,
        title,
        status,
        source,
        is_demo: input.isDemo ? 1 : 0,
        language: input.language,
        notes_language: notesLanguage,
        folder_id: folderId,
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

    listMeetings(folderId?: string): Meeting[] {
      let rows: RawMeetingRow[];
      if (folderId === "unfiled") {
        rows = stmtListUnfiledMeetings.all() as RawMeetingRow[];
      } else if (folderId !== undefined) {
        rows = stmtListMeetingsByFolder.all(folderId) as RawMeetingRow[];
      } else {
        rows = stmtListMeetings.all() as RawMeetingRow[];
      }
      return rows.map(mapMeetingRow);
    },

    createFolder(name: string): Folder {
      const conflict = stmtGetFolderByName.get(name) as RawFolderRow | undefined;
      if (conflict) {
        throw new FolderConflictError();
      }
      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      stmtInsertFolder.run(id, name, createdAt);
      return { id, name, createdAt, meetingCount: 0 };
    },

    listFolders(): Folder[] {
      const rows = stmtListFolders.all() as RawFolderRow[];
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: row.created_at,
        meetingCount: Number(row.meeting_count ?? 0),
      }));
    },

    getFolder(id: string): Folder | null {
      const row = stmtGetFolderById.get(id) as RawFolderRow | undefined;
      if (!row) {
        return null;
      }
      return {
        id: row.id,
        name: row.name,
        createdAt: row.created_at,
        meetingCount: Number(row.meeting_count ?? 0),
      };
    },

    updateFolder(id: string, name: string): Folder | null {
      const tx = db.transaction((): Folder | null => {
        const existing = stmtGetFolderById.get(id) as RawFolderRow | undefined;
        if (!existing) {
          return null;
        }
        const dup = stmtGetFolderByName.get(name) as RawFolderRow | undefined;
        if (dup && dup.id !== id) {
          throw new FolderConflictError();
        }
        stmtUpdateFolderName.run(name, id);
        const updated = stmtGetFolderById.get(id) as RawFolderRow;
        return {
          id: updated.id,
          name: updated.name,
          createdAt: updated.created_at,
          meetingCount: Number(updated.meeting_count ?? 0),
        };
      });
      return tx();
    },

    deleteFolder(id: string): boolean {
      const info = stmtDeleteFolder.run(id);
      return info.changes > 0;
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
            (stmtGetDistinctSpeakers.all(id, id) as Array<{ speaker: string }>).map(
              (r) => r.speaker,
            ),
          );

          const merged = loadManualSpeakerOverrides(id);
          const participants = (stmtGetParticipants.all(id) as RawParticipantRow[]).map(
            mapParticipantRow,
          );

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

          const effectiveAfter = resolveEffectiveSpeakerNames(participants, merged);

          // Reject case-insensitive duplicates across manual overrides and other speakers' effective names.
          for (const [speaker, customName] of merged.entries()) {
            const customLower = customName.toLowerCase();
            for (const other of existingSpeakers) {
              if (other === speaker) {
                continue;
              }
              const otherEffective = Object.prototype.hasOwnProperty.call(effectiveAfter, other)
                ? effectiveAfter[other]!
                : other;
              if (
                customLower === otherEffective.toLowerCase() ||
                customLower === other.toLowerCase()
              ) {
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

        if (patch.folderId !== undefined) {
          if (patch.folderId !== null && !stmtGetFolderById.get(patch.folderId)) {
            throw new FolderNotFoundError();
          }
          stmtUpdateMeetingFolder.run(patch.folderId, id);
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
        participant_id: input.participantId ?? null,
        provider_event_key: input.providerEventKey ?? null,
        start_ms: input.startMs,
        end_ms: input.endMs,
        text: input.text,
      });

      return {
        id,
        meetingId: input.meetingId,
        idx: input.idx,
        speaker: input.speaker,
        participantId: input.participantId ?? null,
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
        if (existing.source === "google_meet_bot") {
          return { outcome: "not_pending" };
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
          source: string;
          bot_provider: string | null;
          bot_id: string | null;
          bot_status: string | null;
          started_at: string;
          ended_at: string | null;
          summary: string | null;
          speaker_refinement: string | null;
        }>;
        const resetTranslationChanges = stmtResetPendingTranslations.run().changes;
        const notesPendingIds: string[] = [];
        const activeBotMeetingIds: string[] = [];
        let recoveredNonBotOrMockCount = 0;

        for (const row of stale) {
          if (row.source === "google_meet_bot") {
            const isActiveBotStatus =
              row.bot_status !== null && row.bot_status !== "done" && row.bot_status !== "failed";
            if (row.bot_provider === "recall" && row.bot_id && isActiveBotStatus) {
              // Defer reconciliation to BotLifecycleManager polling Recall API instead of prematurely finalizing.
              activeBotMeetingIds.push(row.id);
              continue;
            }
          }

          recoveredNonBotOrMockCount += 1;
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

          if (
            row.source === "google_meet_bot" &&
            row.bot_status !== "done" &&
            row.bot_status !== "failed"
          ) {
            stmtUpdateBotStatus.run(
              "failed",
              "interrupted_restart",
              "failed",
              endedAt,
              durationMs,
              row.id,
            );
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

        const extraTranslationRecovered =
          recoveredNonBotOrMockCount === 0 ? resetTranslationChanges : 0;
        return {
          recoveredCount: recoveredNonBotOrMockCount + extraTranslationRecovered,
          notesPendingIds,
          activeBotMeetingIds,
        };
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

    findAskCandidateMeetingIds(ftsQuery: string, limit = 5, folderId?: string): string[] {
      const trimmed = ftsQuery.trim();
      if (!trimmed) {
        return [];
      }
      const safeLimit = Math.max(1, Math.min(20, Math.floor(limit)));
      const rows = (
        folderId !== undefined
          ? stmtFindAskCandidateIdsInFolder.all(trimmed, folderId, safeLimit)
          : stmtFindAskCandidateIds.all(trimmed, safeLimit)
      ) as Array<{
        meetingId: string;
      }>;
      return rows.map((r) => r.meetingId);
    },

    listAskEligibleMeetingIds(folderId?: string): string[] {
      const rows = (
        folderId !== undefined
          ? stmtListEligibleAskMeetingsInFolder.all(folderId)
          : stmtListEligibleAskMeetingsAll.all()
      ) as Array<{ id: string }>;
      return rows.map((r) => r.id);
    },

    getRagVectorMeta(): RagVectorMeta | null {
      const row = stmtGetRagVecMeta.get() as
        { provider: string; model: string; dimensions: number } | undefined;
      return row ? { provider: row.provider, model: row.model, dimensions: row.dimensions } : null;
    },

    ensureRagVectorIndex(dimensions: number, provider: string, model: string): void {
      const safeDim = Math.max(1, Math.floor(dimensions));
      const tx = db.transaction(() => {
        const exists = Boolean(stmtCheckRagVecTableExists.get());
        const meta = stmtGetRagVecMeta.get() as
          { provider: string; model: string; dimensions: number } | undefined;

        if (!exists || !meta || meta.dimensions !== safeDim) {
          db.exec("DROP TABLE IF EXISTS rag_vec_idx");
          stmtClearAllRagChunks.run();
          db.exec(
            `CREATE VIRTUAL TABLE rag_vec_idx USING vec0(embedding float[${safeDim}] distance_metric=cosine)`,
          );
          stmtUpsertRagVecMeta.run(provider, model, safeDim);
        } else if (meta.provider !== provider || meta.model !== model) {
          stmtUpsertRagVecMeta.run(provider, model, safeDim);
        }
      });
      tx();
    },

    hasCurrentRagIndex(meetingId: string, provider: string, model: string): boolean {
      const row = stmtCountCurrentRagChunksForMeeting.get(meetingId, provider, model) as {
        cnt: number;
      };
      return row.cnt > 0;
    },

    listMeetingsNeedingRagIndex(
      provider: string,
      model: string,
      scope?: { meetingId?: string; folderId?: string },
    ): string[] {
      const clauses = [
        "m.is_demo = 0",
        "m.status != 'recording'",
        "NOT (m.source = 'google_meet_bot' AND (m.bot_status IS NULL OR m.bot_status NOT IN ('done', 'failed')))",
        "EXISTS (SELECT 1 FROM segments s WHERE s.meeting_id = m.id)",
        "NOT EXISTS (SELECT 1 FROM rag_chunks rc WHERE rc.meeting_id = m.id AND rc.embedding_provider = ? AND rc.embedding_model = ?)",
      ];
      const params: unknown[] = [provider, model];
      if (scope?.meetingId !== undefined) {
        clauses.push("m.id = ?");
        params.push(scope.meetingId);
      } else if (scope?.folderId !== undefined) {
        clauses.push("m.folder_id = ?");
        params.push(scope.folderId);
      }

      const sql = `SELECT m.id FROM meetings m WHERE ${clauses.join(" AND ")} ORDER BY m.created_at DESC`;
      const rows = db.prepare(sql).all(...params) as Array<{ id: string }>;
      return rows.map((r) => r.id);
    },

    upsertMeetingRagChunks(
      meetingId: string,
      meta: RagVectorMeta,
      chunks: readonly RagChunkWriteInput[],
    ): boolean {
      const safeDim = Math.max(1, Math.floor(meta.dimensions));
      const tx = db.transaction((): boolean => {
        const existing = stmtGetMeetingById.get(meetingId) as RawMeetingRow | undefined;
        if (!existing) {
          return false;
        }

        const exists = Boolean(stmtCheckRagVecTableExists.get());
        const currentMeta = stmtGetRagVecMeta.get() as
          { provider: string; model: string; dimensions: number } | undefined;
        if (!exists || !currentMeta || currentMeta.dimensions !== safeDim) {
          db.exec("DROP TABLE IF EXISTS rag_vec_idx");
          stmtClearAllRagChunks.run();
          db.exec(
            `CREATE VIRTUAL TABLE rag_vec_idx USING vec0(embedding float[${safeDim}] distance_metric=cosine)`,
          );
        }
        stmtUpsertRagVecMeta.run(meta.provider, meta.model, safeDim);

        if (stmtCheckRagVecTableExists.get()) {
          db.prepare(
            "DELETE FROM rag_vec_idx WHERE rowid IN (SELECT chunk_rowid FROM rag_chunks WHERE meeting_id = ?)",
          ).run(meetingId);
        }
        stmtDeleteRagChunksByMeeting.run(meetingId);

        const now = new Date().toISOString();
        const stmtInsertVec = db.prepare("INSERT INTO rag_vec_idx(rowid, embedding) VALUES (?, ?)");
        for (const chunk of chunks) {
          if (chunk.embedding.length !== safeDim) {
            throw new Error(
              `Embedding dimension mismatch for meeting ${meetingId}: expected ${safeDim}, got ${chunk.embedding.length}`,
            );
          }
          const info = stmtInsertRagChunk.run(
            meetingId,
            chunk.chunkIndex,
            chunk.startIdx,
            chunk.endIdx,
            chunk.startMs,
            chunk.speaker,
            chunk.content,
            meta.provider,
            meta.model,
            safeDim,
            now,
          );
          const rowid = BigInt(info.lastInsertRowid);
          const bytes = Buffer.from(
            chunk.embedding.buffer,
            chunk.embedding.byteOffset,
            chunk.embedding.byteLength,
          );
          stmtInsertVec.run(rowid, bytes);
        }
        return true;
      });
      return tx();
    },

    searchRagVectors(
      queryEmbedding: Float32Array,
      queryOptions: { limit: number; meetingId?: string; folderId?: string },
    ): RagVectorHit[] {
      if (!stmtCheckRagVecTableExists.get()) {
        return [];
      }
      const meta = stmtGetRagVecMeta.get() as
        { provider: string; model: string; dimensions: number } | undefined;
      if (!meta || meta.dimensions !== queryEmbedding.length) {
        return [];
      }

      const safeLimit = Math.max(1, Math.min(50, Math.floor(queryOptions.limit)));
      const bytes = Buffer.from(
        queryEmbedding.buffer,
        queryEmbedding.byteOffset,
        queryEmbedding.byteLength,
      );

      let subFilterSql = `
        SELECT rc.chunk_rowid
        FROM rag_chunks rc
        JOIN meetings m ON m.id = rc.meeting_id
        WHERE m.is_demo = 0
          AND m.status != 'recording'
          AND NOT (m.source = 'google_meet_bot' AND (m.bot_status IS NULL OR m.bot_status NOT IN ('done', 'failed')))
      `;
      const filterParams: unknown[] = [];
      if (queryOptions.meetingId !== undefined) {
        subFilterSql += " AND rc.meeting_id = ?";
        filterParams.push(queryOptions.meetingId);
      } else if (queryOptions.folderId !== undefined) {
        subFilterSql += " AND m.folder_id = ?";
        filterParams.push(queryOptions.folderId);
      }

      const knnSql = `
        SELECT
          v.rowid AS chunkRowid,
          v.distance AS distance,
          rc.meeting_id AS meetingId,
          m.title AS meetingTitle,
          rc.chunk_index AS chunkIndex,
          rc.start_idx AS startIdx,
          rc.end_idx AS endIdx,
          rc.start_ms AS startMs,
          COALESCE(sn.display_name, rc.speaker) AS speaker,
          rc.content AS content
        FROM rag_vec_idx v
        JOIN rag_chunks rc ON rc.chunk_rowid = v.rowid
        JOIN meetings m ON m.id = rc.meeting_id
        LEFT JOIN speaker_names sn ON sn.meeting_id = m.id AND sn.speaker = rc.speaker
        WHERE v.embedding MATCH ?
          AND v.rowid IN (${subFilterSql})
          AND v.k = ?
        ORDER BY v.distance ASC
      `;

      const rows = db.prepare(knnSql).all(bytes, ...filterParams, safeLimit) as Array<{
        chunkRowid: number | bigint;
        distance: number;
        meetingId: string;
        meetingTitle: string;
        chunkIndex: number;
        startIdx: number;
        endIdx: number;
        startMs: number;
        speaker: string;
        content: string;
      }>;

      return rows.map((r) => ({
        chunkRowid: Number(r.chunkRowid),
        distance: r.distance,
        meetingId: r.meetingId,
        meetingTitle: r.meetingTitle,
        chunkIndex: r.chunkIndex,
        startIdx: r.startIdx,
        endIdx: r.endIdx,
        startMs: r.startMs,
        speaker: r.speaker,
        content: r.content,
      }));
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
        botTranscriptStatus: detail.botTranscriptStatus,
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
      const folderId = input.meetingId !== null ? null : (input.folderId ?? null);
      const tx = db.transaction((): boolean => {
        if (input.meetingId !== null) {
          const meeting = stmtGetMeetingById.get(input.meetingId) as RawMeetingRow | undefined;
          if (!meeting || meeting.is_demo === 1) {
            return false;
          }
        }
        if (folderId !== null && !stmtGetFolderById.get(folderId)) {
          return false;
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
          folder_id: folderId,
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
          folder_id: folderId,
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
            : folderId !== null
              ? stmtCountFolderChatMessages.get(folderId)
              : stmtCountGlobalChatMessages.get()
        ) as { cnt: number };

        if (countRow.cnt > 200) {
          const excessPairs = Math.ceil((countRow.cnt - 200) / 2);
          const pairRows = (
            input.meetingId !== null
              ? stmtOldestMeetingPairIds.all(input.meetingId, excessPairs)
              : folderId !== null
                ? stmtOldestFolderPairIds.all(folderId, excessPairs)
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

    listChatHistory(scope?: ChatScope): ChatMessage[] | null {
      const normalized = typeof scope === "string" ? { meetingId: scope } : (scope ?? {});

      if (normalized.meetingId !== undefined) {
        const meeting = stmtGetMeetingById.get(normalized.meetingId) as RawMeetingRow | undefined;
        if (!meeting) {
          return null;
        }
      } else if (normalized.folderId !== undefined) {
        const folder = stmtGetFolderById.get(normalized.folderId) as RawFolderRow | undefined;
        if (!folder) {
          return null;
        }
      }

      const rows = (
        normalized.meetingId !== undefined
          ? stmtGetMeetingChatJoined.all(normalized.meetingId)
          : normalized.folderId !== undefined
            ? stmtGetFolderChatJoined.all(normalized.folderId)
            : stmtGetGlobalChatJoined.all()
      ) as Array<{
        msg_id: string;
        pair_id: string;
        thread_meeting_id: string | null;
        thread_folder_id: string | null;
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

      const speakerMapCache = new Map<string, SpeakerNameMap>();
      const resolveChatSpeaker = (srcMeetingId: string, rawSpeaker: string): string => {
        let map = speakerMapCache.get(srcMeetingId);
        if (!map) {
          map = loadEffectiveSpeakerMap(srcMeetingId).speakerNames;
          speakerMapCache.set(srcMeetingId, map);
        }
        return Object.prototype.hasOwnProperty.call(map, rawSpeaker)
          ? map[rawSpeaker]!
          : rawSpeaker;
      };

      const byId = new Map<string, ChatMessage>();
      for (const row of rows) {
        let message = byId.get(row.msg_id);
        if (!message) {
          message = {
            id: row.msg_id,
            pairId: row.pair_id,
            meetingId: row.thread_meeting_id,
            folderId: row.thread_folder_id ?? null,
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
          const resolvedSpeaker = resolveChatSpeaker(row.src_meeting_id, row.src_display_speaker);
          const source: AskSource = {
            sourceId: row.source_id,
            meetingId: row.src_meeting_id,
            meetingTitle: row.src_meeting_title,
            idx: row.src_idx,
            startMs: row.src_start_ms,
            speaker: resolvedSpeaker,
            text: formatTranscriptLine({
              startMs: row.src_start_ms,
              speaker: resolvedSpeaker,
              text: sourceText,
            }),
          };
          message.sources.push(source);
        }
      }

      return Array.from(byId.values());
    },

    clearChatHistory(scope?: ChatScope): boolean | null {
      const normalized = typeof scope === "string" ? { meetingId: scope } : (scope ?? {});

      if (normalized.meetingId !== undefined) {
        const meeting = stmtGetMeetingById.get(normalized.meetingId) as RawMeetingRow | undefined;
        if (!meeting) {
          return null;
        }
        stmtDeleteMeetingChatThread.run(normalized.meetingId);
        return true;
      }

      if (normalized.folderId !== undefined) {
        const folder = stmtGetFolderById.get(normalized.folderId) as RawFolderRow | undefined;
        if (!folder) {
          return null;
        }
        stmtDeleteFolderChatThread.run(normalized.folderId);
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

        // Delete any chat pair (in per-meeting, folder, OR global threads) citing this meeting so no quoted question/answer survives.
        stmtDeleteChatPairsCitingMeeting.run(meetingId);
        // Delete RAG vectors & chunks inside the same transaction (vec0 does not cascade automatically).
        if (stmtCheckRagVecTableExists.get()) {
          db.prepare(
            "DELETE FROM rag_vec_idx WHERE rowid IN (SELECT chunk_rowid FROM rag_chunks WHERE meeting_id = ?)",
          ).run(meetingId);
        }
        stmtDeleteRagChunksByMeeting.run(meetingId);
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

    countActiveRealBots(): number {
      const row = stmtCountActiveRealBots.get() as { cnt: number };
      return row.cnt;
    },

    reserveBotMeeting(input: ReserveBotMeetingInput): ReserveBotMeetingResult {
      const tx = db.transaction((): ReserveBotMeetingResult => {
        if (input.botProvider === "recall" && !input.isDemo) {
          const active = (stmtCountActiveRealBots.get() as { cnt: number }).cnt;
          const cap = input.maxActiveRealBots ?? 1;
          if (active >= cap) {
            return { outcome: "limit_reached", activeCount: active };
          }
        }

        if (input.folderId !== undefined && input.folderId !== null) {
          if (!stmtGetFolderById.get(input.folderId)) {
            throw new FolderNotFoundError();
          }
        }

        const id = input.id ?? crypto.randomUUID();
        const now = new Date().toISOString();
        const notesLanguage = NotesLanguageSchema.parse(input.notesLanguage ?? "en");
        const title = input.title?.trim() || "Google Meet Recording";
        const mediaStatus: BotMediaDeletionStatus =
          input.isDemo || input.botProvider === "mock" ? "not_applicable" : "pending";

        stmtInsertBotMeeting.run({
          id,
          title,
          status: "recording",
          is_demo: input.isDemo ? 1 : 0,
          language: input.language,
          notes_language: notesLanguage,
          folder_id: input.folderId ?? null,
          consent_at: now,
          started_at: now,
          created_at: now,
          bot_provider: input.botProvider,
          bot_media_deletion_status: mediaStatus,
          bot_realtime_mode: input.botRealtimeMode ? 1 : 0,
        });

        const created = stmtGetMeetingById.get(id) as RawMeetingRow;
        return { outcome: "reserved", meeting: mapMeetingRow(created) };
      });
      return tx();
    },

    attachRemoteBotId(meetingId: string, botId: string, botStatus: BotStatus = "joining"): boolean {
      const tx = db.transaction((): boolean => {
        const existing = stmtGetMeetingById.get(meetingId) as RawMeetingRow | undefined;
        if (!existing) {
          return false;
        }
        stmtAttachRemoteBotId.run(botId, BotStatusSchema.parse(botStatus), meetingId);
        return true;
      });
      return tx();
    },

    markBotCreateFailure(meetingId: string, errorCode: string): boolean {
      const info = stmtMarkBotCreateFailure.run(errorCode, meetingId);
      return info.changes > 0;
    },

    getInternalBotInfo(meetingId: string): InternalBotMeetingInfo | null {
      const row = stmtGetMeetingById.get(meetingId) as RawMeetingRow | undefined;
      return row ? toInternalBotInfo(row) : null;
    },

    getMeetingIdByBotId(botId: string): string | null {
      const row = stmtGetMeetingByBotId.get(botId) as { id: string } | undefined;
      return row ? row.id : null;
    },

    listActiveBotMeetings(): InternalBotMeetingInfo[] {
      const rows = stmtListActiveBotMeetings.all() as RawMeetingRow[];
      return rows.map(toInternalBotInfo);
    },

    listPendingMediaDeletionMeetings(): InternalBotMeetingInfo[] {
      const rows = stmtListPendingMediaDeletions.all() as RawMeetingRow[];
      return rows.map(toInternalBotInfo);
    },

    recordWebhookEventIfNew(eventId: string, botId: string | null, eventType: string): boolean {
      const info = stmtRecordWebhookEvent.run(eventId, botId, eventType, new Date().toISOString());
      return info.changes > 0;
    },

    upsertBotParticipant(
      meetingId: string,
      input: UpsertParticipantInput,
    ): MeetingParticipant | null {
      const tx = db.transaction((): MeetingParticipant | null => {
        const existing = stmtGetMeetingById.get(meetingId) as RawMeetingRow | undefined;
        if (!existing) {
          return null;
        }
        return upsertParticipantInternal(meetingId, input);
      });
      return tx();
    },

    appendBotTranscriptSegment(input: AppendBotSegmentInput): MeetingSegment | null {
      const cleanText = input.text.trim();
      if (!cleanText) {
        return null;
      }

      const tx = db.transaction((): MeetingSegment | null => {
        const existing = stmtGetMeetingById.get(input.meetingId) as RawMeetingRow | undefined;
        if (!existing || existing.bot_status === "done" || existing.bot_status === "failed") {
          return null;
        }

        const participant = upsertParticipantInternal(input.meetingId, {
          platformParticipantId: input.platformParticipantId?.trim() || "__unknown__",
          displayName: input.displayName ?? null,
          isHost: input.isHost,
        });

        const dup = stmtFindSegmentByProviderKey.get(input.meetingId, input.providerEventKey) as
          RawSegmentRow | undefined;
        if (dup) {
          return mapSegmentRow(dup);
        }

        const maxRow = stmtMaxSegmentIdx.get(input.meetingId) as { max_idx: number };
        const nextIdx = maxRow.max_idx + 1;
        const id = crypto.randomUUID();
        const safeStartMs = Math.max(0, Math.round(input.startMs));
        const safeEndMs = Math.max(safeStartMs, Math.round(input.endMs));

        stmtInsertSegment.run({
          id,
          meeting_id: input.meetingId,
          idx: nextIdx,
          speaker: participant.speakerKey,
          participant_id: participant.platformParticipantId,
          provider_event_key: input.providerEventKey,
          start_ms: safeStartMs,
          end_ms: safeEndMs,
          text: cleanText,
        });

        return {
          id,
          meetingId: input.meetingId,
          idx: nextIdx,
          speaker: participant.speakerKey,
          participantId: participant.platformParticipantId,
          startMs: safeStartMs,
          endMs: safeEndMs,
          text: cleanText,
          textEn: null,
        };
      });
      return tx();
    },

    updateBotStatus(meetingId: string, input: UpdateBotStatusInput): boolean {
      const tx = db.transaction((): boolean => {
        const existing = stmtGetMeetingById.get(meetingId) as RawMeetingRow | undefined;
        if (!existing) {
          return false;
        }
        // Prevent late out-of-order statuses from reverting a terminal reconciled bot state.
        if (existing.bot_status === "done" || existing.bot_status === "failed") {
          return false;
        }
        stmtUpdateBotStatus.run(
          BotStatusSchema.parse(input.botStatus),
          input.botErrorCode ?? null,
          input.botTranscriptStatus
            ? BotTranscriptStatusSchema.parse(input.botTranscriptStatus)
            : null,
          input.endedAt ?? null,
          input.durationMs !== undefined && input.durationMs !== null
            ? Math.max(0, Math.round(input.durationMs))
            : null,
          meetingId,
        );
        return true;
      });
      return tx();
    },

    setBotMediaDeletionStatus(meetingId: string, status: BotMediaDeletionStatus): boolean {
      const info = stmtSetBotMediaDeletionStatus.run(
        BotMediaDeletionStatusSchema.parse(status),
        meetingId,
      );
      return info.changes > 0;
    },

    reconcileBotFinalTranscript(input: ReconcileBotTranscriptInput): ReconcileBotTranscriptResult {
      const tx = db.transaction((): ReconcileBotTranscriptResult => {
        const existing = stmtGetMeetingById.get(input.meetingId) as RawMeetingRow | undefined;
        if (!existing) {
          return { outcome: "missing" };
        }
        if (existing.bot_status === "done" && existing.bot_transcript_status === "done") {
          return { outcome: "already_done" };
        }

        for (const p of input.participants ?? []) {
          upsertParticipantInternal(input.meetingId, p);
        }

        const existingRows = stmtGetSegments.all(input.meetingId) as RawSegmentRow[];
        let finalCount = 0;

        if (!input.incomplete && input.authoritativeSegments !== undefined) {
          // Resolve participants and preserve existing segment IDs when content/timing matches,
          // sorted strictly chronologically without shifting overlapping utterances.
          const resolvedList = input.authoritativeSegments
            .filter((seg) => seg.text.trim().length > 0)
            .map((seg) => {
              const participant = upsertParticipantInternal(input.meetingId, {
                platformParticipantId: seg.platformParticipantId?.trim() || "__unknown__",
                displayName: seg.displayName ?? null,
                isHost: seg.isHost,
              });
              const startMs = Math.max(0, Math.round(seg.startMs));
              const endMs = Math.max(startMs, Math.round(seg.endMs));
              return {
                speaker: participant.speakerKey,
                participantId: participant.platformParticipantId,
                providerEventKey: seg.providerEventKey,
                startMs,
                endMs,
                text: seg.text.trim(),
              };
            })
            .sort((a, b) => {
              if (a.startMs !== b.startMs) {
                return a.startMs - b.startMs;
              }
              if (a.endMs !== b.endMs) {
                return a.endMs - b.endMs;
              }
              return a.speaker.localeCompare(b.speaker);
            });

          const prevIdByKey = new Map<string, string>();
          for (const prev of existingRows) {
            if (prev.provider_event_key) {
              prevIdByKey.set(prev.provider_event_key, prev.id);
            }
          }

          stmtDeleteSegmentsByMeeting.run(input.meetingId);
          resolvedList.forEach((seg, idx) => {
            const preservedId = prevIdByKey.get(seg.providerEventKey) ?? crypto.randomUUID();
            stmtInsertSegment.run({
              id: preservedId,
              meeting_id: input.meetingId,
              idx,
              speaker: seg.speaker,
              participant_id: seg.participantId,
              provider_event_key: seg.providerEventKey,
              start_ms: seg.startMs,
              end_ms: seg.endMs,
              text: seg.text,
            });
          });
          finalCount = resolvedList.length;
        } else {
          // Incomplete final artifact: preserve all received live segments in canonical chronological order.
          const sortedExisting = [...existingRows].sort((a, b) => {
            if (a.start_ms !== b.start_ms) {
              return a.start_ms - b.start_ms;
            }
            if (a.end_ms !== b.end_ms) {
              return a.end_ms - b.end_ms;
            }
            return a.idx - b.idx;
          });
          stmtDeleteSegmentsByMeeting.run(input.meetingId);
          sortedExisting.forEach((seg, idx) => {
            stmtInsertSegment.run({
              id: seg.id,
              meeting_id: input.meetingId,
              idx,
              speaker: seg.speaker,
              participant_id: seg.participant_id ?? null,
              provider_event_key: seg.provider_event_key ?? null,
              start_ms: seg.start_ms,
              end_ms: seg.end_ms,
              text: seg.text,
            });
          });
          finalCount = sortedExisting.length;
        }

        const nextStatus: MeetingStatus = finalCount > 0 ? "finalizing" : "done";
        const nextTranscriptStatus: BotTranscriptStatus = input.incomplete ? "incomplete" : "done";
        stmtFinalizeReconciledBotMeeting.run(
          input.endedAt,
          Math.max(0, Math.round(input.durationMs)),
          nextStatus,
          nextTranscriptStatus,
          input.errorCode ?? null,
          input.meetingId,
        );

        if (finalCount > 0) {
          indexMeetingInternal(input.meetingId);
        }

        return {
          outcome: "reconciled",
          shouldEnqueueNotes: finalCount > 0 && existing.summary === null,
          segmentCount: finalCount,
        };
      });
      return tx();
    },
  };
}
