import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { REPO_ROOT } from "../env.js";
import { runMigrations } from "./migrations.js";

/**
 * Resolves a potentially relative path against REPO_ROOT (Windows-safe).
 */
export function resolveRepoPath(targetPath: string): string {
  return path.isAbsolute(targetPath)
    ? path.normalize(targetPath)
    : path.resolve(REPO_ROOT, targetPath);
}

/**
 * Opens a SQLite database with foreign_keys, secure_delete, and WAL enabled, loads sqlite-vec, then runs migrations.
 */
export function openDatabase(databasePath: string): Database.Database {
  const target = databasePath === ":memory:" ? ":memory:" : resolveRepoPath(databasePath);

  if (target !== ":memory:") {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  }

  const db = new Database(target);
  db.pragma("foreign_keys = ON");
  db.pragma("secure_delete = ON");
  if (target !== ":memory:") {
    db.pragma("journal_mode = WAL");
  }

  const foreignKeys = db.pragma("foreign_keys", { simple: true });
  if (foreignKeys !== 1) {
    db.close();
    throw new Error("SQLite foreign_keys PRAGMA could not be enabled");
  }

  sqliteVec.load(db);
  runMigrations(db);
  return db;
}
