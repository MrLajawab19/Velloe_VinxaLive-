import type Database from "better-sqlite3";

interface Migration {
  version: number;
  name: string;
  up: (db: Database.Database) => void;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "initial_schema",
    up: (db) => {
      db.exec(`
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
          created_at TEXT NOT NULL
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

        CREATE TABLE decisions (
          id TEXT PRIMARY KEY,
          meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
          text TEXT NOT NULL
        );

        CREATE TABLE action_items (
          id TEXT PRIMARY KEY,
          meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
          text TEXT NOT NULL,
          owner TEXT,
          due TEXT
        );

        CREATE TABLE highlights (
          id TEXT PRIMARY KEY,
          meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
          at_ms INTEGER NOT NULL,
          label TEXT NOT NULL
        );

        CREATE TABLE speaker_names (
          meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
          speaker TEXT NOT NULL,
          display_name TEXT NOT NULL,
          PRIMARY KEY (meeting_id, speaker)
        );

        CREATE INDEX idx_meetings_created_at ON meetings(created_at DESC);
        CREATE INDEX idx_segments_meeting_idx ON segments(meeting_id, idx);

        CREATE VIRTUAL TABLE search_idx USING fts5(
          meeting_id UNINDEXED,
          title,
          summary,
          segments_text,
          decisions_text,
          action_items_text
        );
      `);
    },
  },
  {
    version: 2,
    name: "add_last_notes_error",
    up: (db) => {
      db.exec(`
        ALTER TABLE meetings ADD COLUMN last_notes_error TEXT;
      `);
    },
  },
  {
    version: 3,
    name: "add_is_demo",
    up: (db) => {
      db.exec(`
        ALTER TABLE meetings ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0;
      `);
    },
  },
  {
    version: 4,
    name: "add_chat_history",
    up: (db) => {
      db.exec(`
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

        CREATE INDEX idx_chat_messages_thread ON chat_messages(meeting_id, created_at);
        CREATE INDEX idx_chat_messages_pair ON chat_messages(pair_id);
        CREATE INDEX idx_chat_sources_message ON chat_message_sources(message_id);
        CREATE INDEX idx_chat_sources_meeting ON chat_message_sources(meeting_id);
      `);
    },
  },
  {
    version: 5,
    name: "add_speaker_refinement",
    up: (db) => {
      db.exec(`
        ALTER TABLE meetings ADD COLUMN speaker_refinement TEXT NULL;
      `);
    },
  },
  {
    version: 6,
    name: "add_notes_language",
    up: (db) => {
      db.exec(`
        ALTER TABLE meetings ADD COLUMN notes_language TEXT NOT NULL DEFAULT 'en';
      `);
    },
  },
  {
    version: 7,
    name: "add_transcript_translation",
    up: (db) => {
      db.exec(`
        ALTER TABLE segments ADD COLUMN text_en TEXT NULL;
        ALTER TABLE meetings ADD COLUMN translation_status TEXT NULL;
      `);
    },
  },
];

/**
 * Runs pending SQLite schema migrations atomically using PRAGMA user_version.
 */
export function runMigrations(db: Database.Database): void {
  const currentVersion = db.pragma("user_version", { simple: true }) as number;

  for (const migration of MIGRATIONS) {
    if (migration.version <= currentVersion) {
      continue;
    }

    const apply = db.transaction(() => {
      migration.up(db);
      db.pragma(`user_version = ${migration.version}`);
    });
    apply();
  }
}
