import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrations.js";
import { buildSafeFtsQuery, createMeetingRepository } from "../db/repository.js";

const tempDirs: string[] = [];

function makeTempEnv(): { rootDir: string; dbPath: string; audioDir: string } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinxa-db-test-"));
  tempDirs.push(rootDir);
  const dbPath = path.join(rootDir, "data", "vinxa.db");
  const audioDir = path.join(rootDir, "audio");
  fs.mkdirSync(audioDir, { recursive: true });
  return { rootDir, dbPath, audioDir };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("SQLite database & repository", () => {
  it("enables foreign_keys, secure_delete, WAL, FTS5, and idempotent migrations", () => {
    const { dbPath, audioDir } = makeTempEnv();
    const db = openDatabase(dbPath);

    try {
      expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(db.pragma("secure_delete", { simple: true })).toBe(1);
      expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
      expect(db.pragma("user_version", { simple: true })).toBe(9);

      // Running migrations twice must be idempotent.
      expect(() => runMigrations(db)).not.toThrow();
      expect(db.pragma("user_version", { simple: true })).toBe(9);

      const repo = createMeetingRepository(db, { audioDir });
      const created = repo.createMeeting({ source: "mic", language: "en" });
      expect(created.status).toBe("recording");
      expect(created.id).toMatch(/^[0-9a-f-]{36}$/i);

      repo.insertSegment({
        meetingId: created.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 1200,
        text: "Quarterly pricing roadmap discussion",
      });
      repo.setNotes(created.id, {
        title: "Pricing Sync",
        summary: "Reviewed annual pricing tiers.",
        decisions: ["Keep starter tier free"],
        actionItems: [{ text: "Publish updated pricing sheet", owner: "Priya" }],
      });

      // Calling indexMeeting twice must replace rather than duplicate FTS rows.
      repo.indexMeeting(created.id);
      repo.indexMeeting(created.id);

      const ftsCount = db
        .prepare("SELECT COUNT(*) AS cnt FROM search_idx WHERE meeting_id = ?")
        .get(created.id) as { cnt: number };
      expect(ftsCount.cnt).toBe(1);

      const hits = repo.searchMeetings("pricing");
      expect(hits).toHaveLength(1);
      expect(hits[0]?.meetingId).toBe(created.id);
    } finally {
      db.close();
    }
  });

  it("escapes FTS5 special characters so malformed user queries never throw", () => {
    const { dbPath, audioDir } = makeTempEnv();
    const db = openDatabase(dbPath);

    try {
      const repo = createMeetingRepository(db, { audioDir });
      const meeting = repo.createMeeting({ source: "tab", language: "en" });
      repo.insertSegment({
        meetingId: meeting.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 1000,
        text: "Budget quote review and launch checklist",
      });
      repo.indexMeeting(meeting.id);

      expect(repo.searchMeetings('"quote"')).toHaveLength(1);
      expect(repo.searchMeetings("AND")).toHaveLength(1);
      expect(repo.searchMeetings("*")).toEqual([]);
      expect(repo.searchMeetings("()")).toEqual([]);
      expect(repo.searchMeetings('quote" AND * ()')).toHaveLength(1);
      expect(() => repo.searchMeetings('quote" AND * () NEAR/5')).not.toThrow();
      expect(repo.searchMeetings("")).toEqual([]);
      expect(repo.searchMeetings("   ")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("wipes deleted marker bytes from .db and -wal files after hardDeleteMeeting", async () => {
    const { dbPath, audioDir } = makeTempEnv();
    const db = openDatabase(dbPath);
    const marker = "MARKER_ZXQ987654321_PERMANENT_WIPE";

    try {
      const repo = createMeetingRepository(db, { audioDir });
      const meeting = repo.createMeeting({ source: "both", language: "en", title: marker });
      repo.insertSegment({
        meetingId: meeting.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 1000,
        text: `Confidential ${marker} segment`,
      });
      repo.setNotes(meeting.id, {
        title: marker,
        summary: `Summary containing ${marker}`,
        decisions: [`Decision ${marker}`],
        actionItems: [{ text: `Action ${marker}`, owner: "Arjun" }],
      });
      repo.indexMeeting(meeting.id);

      const deleted = await repo.hardDeleteMeeting(meeting.id);
      expect(deleted).toBe(true);
    } finally {
      db.close();
    }

    const markerBytes = Buffer.from(marker, "utf-8");
    const dbBytes = fs.readFileSync(dbPath);
    expect(dbBytes.includes(markerBytes)).toBe(false);

    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath)) {
      const walBytes = fs.readFileSync(walPath);
      expect(walBytes.includes(markerBytes)).toBe(false);
    }
  });

  it("refuses audio_path traversal outside AUDIO_DIR", async () => {
    const { rootDir, dbPath, audioDir } = makeTempEnv();
    const outsideFile = path.join(rootDir, "outside-secret.wav");
    fs.writeFileSync(outsideFile, "keep-me");

    const db = openDatabase(dbPath);
    try {
      const repo = createMeetingRepository(db, { audioDir });
      const meeting = repo.createMeeting({
        source: "mic",
        language: "en",
        audioPath: "..\\outside-secret.wav",
      });

      await expect(repo.hardDeleteMeeting(meeting.id)).rejects.toThrow(/outside AUDIO_DIR/i);
      expect(fs.existsSync(outsideFile)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("generates unique 32-byte base64url share tokens across 1000 generations", () => {
    const { dbPath, audioDir } = makeTempEnv();
    const db = openDatabase(dbPath);

    try {
      const repo = createMeetingRepository(db, { audioDir });
      const tokens = new Set<string>();

      for (let i = 0; i < 1000; i++) {
        const meeting = repo.createMeeting({ source: "mic", language: "en" });
        const token = repo.createShareToken(meeting.id);
        expect(token).toBeTruthy();
        if (token) {
          expect(Buffer.from(token, "base64url").byteLength).toBeGreaterThanOrEqual(32);
          tokens.add(token);
        }
      }

      expect(tokens.size).toBe(1000);
      expect(crypto.randomUUID()).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it("ignores setNotes and indexMeeting atomically if the meeting was already hard-deleted", async () => {
    const { dbPath, audioDir } = makeTempEnv();
    const db = openDatabase(dbPath);

    try {
      const repo = createMeetingRepository(db, { audioDir });
      const meeting = repo.createMeeting({
        source: "mic",
        language: "en",
        title: "RaceTargetMeeting",
      });
      repo.insertSegment({
        meetingId: meeting.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 1000,
        text: "Temporary text before hard delete",
      });
      expect(await repo.hardDeleteMeeting(meeting.id)).toBe(true);

      // Post-delete race: neither setNotes nor indexMeeting may recreate rows or FTS entries.
      const res = repo.setNotes(meeting.id, {
        title: "ResurrectedRaceTitle",
        summary: "Resurrected summary",
        decisions: ["Ghost decision"],
        actionItems: [{ text: "Ghost action", owner: "Speaker 1" }],
      });
      expect(res).toBeNull();
      repo.indexMeeting(meeting.id);

      expect(repo.getMeeting(meeting.id)).toBeNull();
      expect(repo.searchMeetings("ResurrectedRaceTitle")).toEqual([]);
      for (const table of ["meetings", "decisions", "action_items", "search_idx"]) {
        const col = table === "meetings" ? "id" : "meeting_id";
        const row = db
          .prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${col} = ?`)
          .get(meeting.id) as { cnt: number };
        expect(row.cnt).toBe(0);
      }
    } finally {
      db.close();
    }
  });

  it("upgrades an existing v4 database cleanly to v6 without duplicate columns", () => {
    const { dbPath, audioDir } = makeTempEnv();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const legacyDb = new Database(dbPath);
    legacyDb.exec(`
      CREATE TABLE meetings (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        source TEXT NOT NULL,
        language TEXT NOT NULL,
        consent_at TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER,
        summary TEXT,
        share_token TEXT UNIQUE,
        audio_path TEXT,
        created_at TEXT NOT NULL,
        last_notes_error TEXT,
        is_demo INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE segments (
        id TEXT PRIMARY KEY,
        meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        idx INTEGER NOT NULL,
        speaker TEXT NOT NULL,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER NOT NULL,
        text TEXT NOT NULL
      );
      CREATE TABLE decisions (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, text TEXT NOT NULL);
      CREATE TABLE action_items (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, text TEXT NOT NULL, owner TEXT, due TEXT);
      CREATE TABLE highlights (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, at_ms INTEGER NOT NULL, label TEXT NOT NULL);
      CREATE TABLE speaker_names (meeting_id TEXT NOT NULL, speaker TEXT NOT NULL, display_name TEXT NOT NULL, PRIMARY KEY (meeting_id, speaker));
      CREATE VIRTUAL TABLE search_idx USING fts5(meeting_id UNINDEXED, title, summary, segments_text, decisions_text, action_items_text);
      CREATE TABLE chat_messages (
        id TEXT PRIMARY KEY,
        pair_id TEXT NOT NULL,
        meeting_id TEXT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        mode TEXT NULL,
        found INTEGER NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE chat_message_sources (
        message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
        meeting_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        idx INTEGER NOT NULL
      );
    `);
    legacyDb.pragma("user_version = 4");
    legacyDb.close();

    const upgraded = openDatabase(dbPath);
    try {
      expect(upgraded.pragma("user_version", { simple: true })).toBe(9);
      const cols = upgraded.pragma("table_info('meetings')") as Array<{ name: string }>;
      expect(cols.filter((c) => c.name === "speaker_refinement")).toHaveLength(1);
      expect(cols.filter((c) => c.name === "notes_language")).toHaveLength(1);
      expect(cols.filter((c) => c.name === "translation_status")).toHaveLength(1);
      const segCols = upgraded.pragma("table_info('segments')") as Array<{ name: string }>;
      expect(segCols.filter((c) => c.name === "text_en")).toHaveLength(1);

      expect(() => runMigrations(upgraded)).not.toThrow();
      const repo = createMeetingRepository(upgraded, { audioDir });
      const meeting = repo.createMeeting({ source: "mic", language: "en" });
      expect(meeting.speakerRefinement).toBeNull();
      expect(meeting.notesLanguage).toBe("en");
    } finally {
      upgraded.close();
    }
  });

  it("upgrades an existing v5 database to v6 cleanly and loads old rows with default notesLanguage", () => {
    const { dbPath, audioDir } = makeTempEnv();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const v5Db = new Database(dbPath);
    v5Db.exec(`
      CREATE TABLE meetings (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        source TEXT NOT NULL,
        language TEXT NOT NULL,
        consent_at TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER,
        summary TEXT,
        share_token TEXT UNIQUE,
        audio_path TEXT,
        created_at TEXT NOT NULL,
        last_notes_error TEXT,
        is_demo INTEGER NOT NULL DEFAULT 0,
        speaker_refinement TEXT NULL
      );
      CREATE TABLE segments (
        id TEXT PRIMARY KEY,
        meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        idx INTEGER NOT NULL,
        speaker TEXT NOT NULL,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER NOT NULL,
        text TEXT NOT NULL
      );
      CREATE TABLE decisions (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, text TEXT NOT NULL);
      CREATE TABLE action_items (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, text TEXT NOT NULL, owner TEXT, due TEXT);
      CREATE TABLE highlights (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, at_ms INTEGER NOT NULL, label TEXT NOT NULL);
      CREATE TABLE speaker_names (meeting_id TEXT NOT NULL, speaker TEXT NOT NULL, display_name TEXT NOT NULL, PRIMARY KEY (meeting_id, speaker));
      CREATE VIRTUAL TABLE search_idx USING fts5(meeting_id UNINDEXED, title, summary, segments_text, decisions_text, action_items_text);
      CREATE TABLE chat_messages (
        id TEXT PRIMARY KEY,
        pair_id TEXT NOT NULL,
        meeting_id TEXT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        mode TEXT NULL,
        found INTEGER NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE chat_message_sources (
        message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
        meeting_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        idx INTEGER NOT NULL
      );
      INSERT INTO meetings (id, title, status, source, language, consent_at, started_at, created_at)
      VALUES ('old-v5-id', 'Legacy Call', 'done', 'mic', 'en', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z');
    `);
    v5Db.pragma("user_version = 5");
    v5Db.close();

    const upgraded = openDatabase(dbPath);
    try {
      expect(upgraded.pragma("user_version", { simple: true })).toBe(9);
      const repo = createMeetingRepository(upgraded, { audioDir });
      const oldRow = repo.getMeeting("old-v5-id");
      expect(oldRow).not.toBeNull();
      expect(oldRow?.language).toBe("en");
      expect(oldRow?.notesLanguage).toBe("en");
      expect(oldRow?.translationStatus).toBeNull();
      expect(
        repo.listMeetings().some((m) => m.id === "old-v5-id" && m.notesLanguage === "en"),
      ).toBe(true);
    } finally {
      upgraded.close();
    }
  });

  it("upgrades an existing v6 database cleanly to v7 and keeps historical rows compatible", () => {
    const { dbPath, audioDir } = makeTempEnv();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const v6Db = new Database(dbPath);
    v6Db.exec(`
      CREATE TABLE meetings (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        source TEXT NOT NULL,
        language TEXT NOT NULL,
        consent_at TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER,
        summary TEXT,
        share_token TEXT UNIQUE,
        audio_path TEXT,
        created_at TEXT NOT NULL,
        last_notes_error TEXT,
        is_demo INTEGER NOT NULL DEFAULT 0,
        speaker_refinement TEXT NULL,
        notes_language TEXT NOT NULL DEFAULT 'en'
      );
      CREATE TABLE segments (
        id TEXT PRIMARY KEY,
        meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        idx INTEGER NOT NULL,
        speaker TEXT NOT NULL,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER NOT NULL,
        text TEXT NOT NULL
      );
      CREATE TABLE decisions (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, text TEXT NOT NULL);
      CREATE TABLE action_items (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, text TEXT NOT NULL, owner TEXT, due TEXT);
      CREATE TABLE highlights (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, at_ms INTEGER NOT NULL, label TEXT NOT NULL);
      CREATE TABLE speaker_names (meeting_id TEXT NOT NULL, speaker TEXT NOT NULL, display_name TEXT NOT NULL, PRIMARY KEY (meeting_id, speaker));
      CREATE VIRTUAL TABLE search_idx USING fts5(meeting_id UNINDEXED, title, summary, segments_text, decisions_text, action_items_text);
      CREATE TABLE chat_messages (
        id TEXT PRIMARY KEY,
        pair_id TEXT NOT NULL,
        meeting_id TEXT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        mode TEXT NULL,
        found INTEGER NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE chat_message_sources (
        message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
        meeting_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        idx INTEGER NOT NULL
      );
      INSERT INTO meetings (id, title, status, source, language, notes_language, consent_at, started_at, created_at)
      VALUES ('old-v6-hi', 'Historical Hindi Call', 'done', 'mic', 'hi', 'en', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z');
      INSERT INTO segments (id, meeting_id, idx, speaker, start_ms, end_ms, text)
      VALUES ('old-seg-0', 'old-v6-hi', 0, 'Speaker 1', 0, 2000, 'रिलीज़ शुक्रवार को होगी।');
    `);
    v6Db.pragma("user_version = 6");
    v6Db.close();

    const upgraded = openDatabase(dbPath);
    try {
      expect(upgraded.pragma("user_version", { simple: true })).toBe(9);
      const repo = createMeetingRepository(upgraded, { audioDir });
      const oldRow = repo.getMeeting("old-v6-hi");
      expect(oldRow).not.toBeNull();
      expect(oldRow?.language).toBe("hi");
      expect(oldRow?.notesLanguage).toBe("en");
      expect(oldRow?.translationStatus).toBeNull();
      expect(oldRow?.segments[0]?.text).toBe("रिलीज़ शुक्रवार को होगी।");
      expect(oldRow?.segments[0]?.textEn).toBeNull();
    } finally {
      upgraded.close();
    }
  });

  it("upgrades an existing v7 database cleanly to v8 and keeps legacy meetings compatible", () => {
    const { dbPath, audioDir } = makeTempEnv();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const v7Db = new Database(dbPath);
    v7Db.exec(`
      CREATE TABLE meetings (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        source TEXT NOT NULL,
        language TEXT NOT NULL,
        consent_at TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER,
        summary TEXT,
        share_token TEXT UNIQUE,
        audio_path TEXT,
        created_at TEXT NOT NULL,
        last_notes_error TEXT,
        is_demo INTEGER NOT NULL DEFAULT 0,
        speaker_refinement TEXT NULL,
        notes_language TEXT NOT NULL DEFAULT 'en',
        translation_status TEXT NULL
      );
      CREATE TABLE segments (
        id TEXT PRIMARY KEY,
        meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        idx INTEGER NOT NULL,
        speaker TEXT NOT NULL,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER NOT NULL,
        text TEXT NOT NULL,
        text_en TEXT NULL
      );
      CREATE TABLE decisions (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, text TEXT NOT NULL);
      CREATE TABLE action_items (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, text TEXT NOT NULL, owner TEXT, due TEXT);
      CREATE TABLE highlights (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, at_ms INTEGER NOT NULL, label TEXT NOT NULL);
      CREATE TABLE speaker_names (meeting_id TEXT NOT NULL, speaker TEXT NOT NULL, display_name TEXT NOT NULL, PRIMARY KEY (meeting_id, speaker));
      CREATE VIRTUAL TABLE search_idx USING fts5(meeting_id UNINDEXED, title, summary, segments_text, decisions_text, action_items_text);
      CREATE TABLE chat_messages (
        id TEXT PRIMARY KEY,
        pair_id TEXT NOT NULL,
        meeting_id TEXT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        mode TEXT NULL,
        found INTEGER NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE chat_message_sources (
        message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
        meeting_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        idx INTEGER NOT NULL
      );
      INSERT INTO meetings (id, title, status, source, language, notes_language, translation_status, consent_at, started_at, summary, created_at)
      VALUES ('old-v7-mic', 'Legacy Mic Sync', 'done', 'mic', 'en', 'en', 'skipped', '2026-12-03T10:00:00Z', '2026-12-03T10:00:00Z', 'Legacy mic summary.', '2026-12-03T10:00:00Z');
      INSERT INTO segments (id, meeting_id, idx, speaker, start_ms, end_ms, text)
      VALUES ('old-v7-seg-0', 'old-v7-mic', 0, 'Speaker 1', 0, 2000, 'Legacy mic transcript line.');
      INSERT INTO speaker_names (meeting_id, speaker, display_name)
      VALUES ('old-v7-mic', 'Speaker 1', 'Aarav');
    `);
    v7Db.pragma("user_version = 7");
    v7Db.close();

    const upgraded = openDatabase(dbPath);
    try {
      expect(upgraded.pragma("user_version", { simple: true })).toBe(9);
      const repo = createMeetingRepository(upgraded, { audioDir });
      const legacy = repo.getMeeting("old-v7-mic");
      expect(legacy).not.toBeNull();
      expect(legacy?.source).toBe("mic");
      expect(legacy?.botProvider).toBeNull();
      expect(legacy?.botStatus).toBeNull();
      expect(legacy?.participants).toEqual([]);
      expect(legacy?.speakerNames).toEqual({ "Speaker 1": "Aarav" });
      expect(legacy?.segments[0]?.participantId).toBeNull();
      expect(legacy?.segments[0]?.text).toBe("Legacy mic transcript line.");
    } finally {
      upgraded.close();
    }
  });

  it("upgrades an existing v8 database cleanly to v9 with folders, chat folder_id, and sqlite-vec tables", () => {
    const { dbPath, audioDir } = makeTempEnv();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const v8Db = new Database(dbPath);
    v8Db.exec(`
      CREATE TABLE meetings (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        source TEXT NOT NULL,
        language TEXT NOT NULL,
        consent_at TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        duration_ms INTEGER,
        summary TEXT,
        share_token TEXT UNIQUE,
        audio_path TEXT,
        created_at TEXT NOT NULL,
        last_notes_error TEXT,
        is_demo INTEGER NOT NULL DEFAULT 0,
        speaker_refinement TEXT NULL,
        notes_language TEXT NOT NULL DEFAULT 'en',
        translation_status TEXT NULL,
        bot_provider TEXT NULL,
        bot_id TEXT NULL,
        bot_status TEXT NULL,
        bot_error_code TEXT NULL,
        bot_transcript_status TEXT NULL,
        bot_media_deletion_status TEXT NULL,
        bot_realtime_mode INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE segments (
        id TEXT PRIMARY KEY,
        meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        idx INTEGER NOT NULL,
        speaker TEXT NOT NULL,
        participant_id TEXT NULL,
        provider_event_key TEXT NULL,
        start_ms INTEGER NOT NULL,
        end_ms INTEGER NOT NULL,
        text TEXT NOT NULL,
        text_en TEXT NULL
      );
      CREATE TABLE decisions (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, text TEXT NOT NULL);
      CREATE TABLE action_items (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, text TEXT NOT NULL, owner TEXT, due TEXT);
      CREATE TABLE highlights (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, at_ms INTEGER NOT NULL, label TEXT NOT NULL);
      CREATE TABLE speaker_names (meeting_id TEXT NOT NULL, speaker TEXT NOT NULL, display_name TEXT NOT NULL, PRIMARY KEY (meeting_id, speaker));
      CREATE VIRTUAL TABLE search_idx USING fts5(meeting_id UNINDEXED, title, summary, segments_text, decisions_text, action_items_text);
      CREATE TABLE chat_messages (
        id TEXT PRIMARY KEY,
        pair_id TEXT NOT NULL,
        meeting_id TEXT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        mode TEXT NULL,
        found INTEGER NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE chat_message_sources (
        message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
        meeting_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        idx INTEGER NOT NULL
      );
      CREATE TABLE meeting_participants (
        id TEXT PRIMARY KEY,
        meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        platform_participant_id TEXT NOT NULL,
        speaker_key TEXT NOT NULL,
        display_name TEXT NULL,
        is_host INTEGER NOT NULL DEFAULT 0,
        joined_at TEXT NULL,
        left_at TEXT NULL,
        UNIQUE (meeting_id, platform_participant_id)
      );
      CREATE TABLE bot_webhook_events (
        event_id TEXT PRIMARY KEY,
        bot_id TEXT NULL,
        event_type TEXT NOT NULL,
        received_at TEXT NOT NULL
      );
      INSERT INTO meetings (id, title, status, source, language, notes_language, consent_at, started_at, summary, created_at)
      VALUES ('old-v8-id', 'Legacy V8 Call', 'done', 'mic', 'en', 'en', '2026-12-04T10:00:00Z', '2026-12-04T10:00:00Z', 'V8 summary.', '2026-12-04T10:00:00Z');
    `);
    v8Db.pragma("user_version = 8");
    v8Db.close();

    const upgraded = openDatabase(dbPath);
    try {
      expect(upgraded.pragma("user_version", { simple: true })).toBe(9);
      const repo = createMeetingRepository(upgraded, { audioDir });
      const legacy = repo.getMeeting("old-v8-id");
      expect(legacy).not.toBeNull();
      expect(legacy?.folderId).toBeNull();
      expect(legacy?.folderName).toBeNull();
      expect(repo.getRagVectorMeta()?.dimensions).toBe(64);
    } finally {
      upgraded.close();
    }
  });

  it("keeps Devanagari combining marks intact in FTS queries so a Hindi query finds a Hindi transcript line", () => {
    const { dbPath, audioDir } = makeTempEnv();
    const db = openDatabase(dbPath);
    try {
      expect(buildSafeFtsQuery("तैयारी")).toBe('"तैयारी"*');
      const repo = createMeetingRepository(db, { audioDir });
      const m = repo.createMeeting({ source: "mic", language: "hi" });
      repo.insertSegment({
        meetingId: m.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 2500,
        text: "अगले हफ्ते रिलीज़ की तैयारी और निर्णय पूरे होंगे।",
      });
      repo.setNotes(m.id, {
        title: "हिंदी समीक्षा",
        summary: "रिलीज़ की तैयारी पर चर्चा हुई।",
        decisions: ["शुक्रवार को रिलीज़ तय हुई।"],
        actionItems: [],
      });

      const hits = repo.searchMeetings("निर्णय");
      expect(hits).toHaveLength(1);
      expect(hits[0]?.meetingId).toBe(m.id);

      const hitsWithMatra = repo.searchMeetings("तैयारी");
      expect(hitsWithMatra).toHaveLength(1);
      expect(hitsWithMatra[0]?.meetingId).toBe(m.id);
    } finally {
      db.close();
    }
  });
});
