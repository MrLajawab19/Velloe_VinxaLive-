import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection.js";
import { runMigrations } from "../db/migrations.js";
import { createMeetingRepository } from "../db/repository.js";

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
      expect(db.pragma("user_version", { simple: true })).toBe(5);

      // Running migrations twice must be idempotent.
      expect(() => runMigrations(db)).not.toThrow();
      expect(db.pragma("user_version", { simple: true })).toBe(5);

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

  it("upgrades an existing v4 database cleanly to v5 without duplicate columns", () => {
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
      expect(upgraded.pragma("user_version", { simple: true })).toBe(5);
      const cols = upgraded.pragma("table_info('meetings')") as Array<{ name: string }>;
      const colCount = cols.filter((c) => c.name === "speaker_refinement").length;
      expect(colCount).toBe(1);

      expect(() => runMigrations(upgraded)).not.toThrow();
      const repo = createMeetingRepository(upgraded, { audioDir });
      const meeting = repo.createMeeting({ source: "mic", language: "en" });
      expect(meeting.speakerRefinement).toBeNull();
    } finally {
      upgraded.close();
    }
  });
});
