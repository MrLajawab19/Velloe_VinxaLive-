import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { openDatabase } from "../db/connection.js";
import { buildSafeFtsQuery, createMeetingRepository } from "../db/repository.js";
import { parseEnv, type ServerEnv } from "../env.js";

const tempDirs: string[] = [];

function createHarness(): { dbPath: string; audioDir: string; env: ServerEnv } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinxa-search-test-"));
  tempDirs.push(rootDir);
  const dbPath = path.join(rootDir, "data", "vinxa.db");
  const audioDir = path.join(rootDir, "audio");
  fs.mkdirSync(audioDir, { recursive: true });
  const env = parseEnv({
    DATABASE_PATH: dbPath,
    AUDIO_DIR: audioDir,
    WEB_ORIGIN: "http://localhost:3000",
    PUBLIC_BASE_URL: "http://localhost:3000",
  });
  return { dbPath, audioDir, env };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("buildSafeFtsQuery", () => {
  it("quotes every token and applies prefix matching only to the last token when length >= 2", () => {
    expect(buildSafeFtsQuery("a")).toBe('"a"');
    expect(buildSafeFtsQuery("a b")).toBe('"a" "b"');
    expect(buildSafeFtsQuery("launch pricing")).toBe('"launch" "pricing"*');
    expect(buildSafeFtsQuery('quote" AND * () NEAR/5')).toBe('"quote" "AND" "NEAR5"*');
    expect(buildSafeFtsQuery('"""***()')).toBeNull();
  });
});

describe("GET /api/search", () => {
  it("validates query and limit parameters with 400 on invalid inputs", async () => {
    const { env } = createHarness();
    const app = await buildApp(env);

    try {
      expect((await app.inject({ method: "GET", url: "/api/search" })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/api/search?q=" })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/api/search?q=%20%20" })).statusCode).toBe(
        400,
      );
      expect((await app.inject({ method: "GET", url: "/api/search?q=a" })).statusCode).toBe(400);
      expect(
        (await app.inject({ method: "GET", url: `/api/search?q=${"x".repeat(201)}` })).statusCode,
      ).toBe(400);
      expect(
        (await app.inject({ method: "GET", url: "/api/search?q=hi&limit=0" })).statusCode,
      ).toBe(400);
      expect(
        (await app.inject({ method: "GET", url: "/api/search?q=hi&limit=51" })).statusCode,
      ).toBe(400);
    } finally {
      await app.close();
    }
  });

  it("searches across title, summary, transcript, decisions, and action items with prefix & bm25 ranking", async () => {
    const { dbPath, audioDir, env } = createHarness();
    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });

    const titleHit = repo.createMeeting({
      source: "mic",
      language: "en",
      title: "Nebula Roadmap Review",
    });
    repo.insertSegment({
      meetingId: titleHit.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 1000,
      text: "Opening sync notes.",
    });
    repo.setNotes(titleHit.id, {
      title: "Nebula Roadmap Review",
      summary: "General planning call.",
      decisions: [],
      actionItems: [],
    });

    const segmentHit = repo.createMeeting({
      source: "tab",
      language: "en",
      title: "Engineering Weekly",
    });
    repo.insertSegment({
      meetingId: segmentHit.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 2000,
      text: "We briefly mentioned nebula latency alongside PhoenixDeploy and BudgetDecision.",
    });
    repo.setNotes(segmentHit.id, {
      title: "Engineering Weekly",
      summary: "Quick OrbitSummary recap.",
      decisions: ["Adopt CanaryRollout policy"],
      actionItems: [{ text: "Audit TerraformState drift", owner: "Priya" }],
    });
    db.close();

    const app = await buildApp(env);
    try {
      // BM25 column weights prioritize title match over transcript-only match.
      const rankRes = await app.inject({ method: "GET", url: "/api/search?q=nebula" });
      expect(rankRes.statusCode).toBe(200);
      const ranked = rankRes.json().results;
      expect(ranked.map((r: { meetingId: string }) => r.meetingId)).toEqual([
        titleHit.id,
        segmentHit.id,
      ]);

      // Prefix matching works on last token (>= 2 chars).
      const prefixRes = await app.inject({ method: "GET", url: "/api/search?q=PhoenixDe" });
      expect(prefixRes.statusCode).toBe(200);
      expect(prefixRes.json().results.map((r: { meetingId: string }) => r.meetingId)).toEqual([
        segmentHit.id,
      ]);

      // Summary, decision, and action item matches all resolve cleanly.
      for (const term of ["OrbitSummary", "CanaryRollout", "TerraformState"]) {
        const res = await app.inject({ method: "GET", url: `/api/search?q=${term}` });
        expect(res.statusCode).toBe(200);
        expect(res.json().results).toHaveLength(1);
        expect(res.json().results[0].meetingId).toBe(segmentHit.id);
      }

      // Special characters and FTS operators never throw.
      const specialRes = await app.inject({
        method: "GET",
        url: `/api/search?q=${encodeURIComponent('"nebula" AND OR * ()')}`,
      });
      expect(specialRes.statusCode).toBe(200);
      expect(specialRes.json().results.length).toBeGreaterThanOrEqual(1);
    } finally {
      await app.close();
    }
  });

  it("returns XSS payloads inside search snippets strictly as plain-text parts without HTML", async () => {
    const { dbPath, audioDir, env } = createHarness();
    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });

    const xssMeeting = repo.createMeeting({
      source: "mic",
      language: "en",
      title: "Security Triage",
    });
    repo.insertSegment({
      meetingId: xssMeeting.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 2500,
      text: "User pasted <script>alert(1)</script> into the notes field.",
    });
    repo.setNotes(xssMeeting.id, {
      title: "Security Triage",
      summary: "Reviewed input sanitization.",
      decisions: [],
      actionItems: [],
    });
    db.close();

    const app = await buildApp(env);
    try {
      const res = await app.inject({ method: "GET", url: "/api/search?q=alert" });
      expect(res.statusCode).toBe(200);
      const { results } = res.json() as {
        results: Array<{
          meetingId: string;
          snippet: Array<{ text: string; match: boolean }>;
        }>;
      };

      expect(results).toHaveLength(1);
      expect(results[0]?.meetingId).toBe(xssMeeting.id);
      const parts = results[0]?.snippet ?? [];
      expect(parts.some((p) => p.match && p.text.toLowerCase() === "alert")).toBe(true);
      const joined = parts.map((p) => p.text).join("");
      expect(joined).toContain("<script>alert(1)</script>");
      expect(joined).not.toContain("<mark>");
    } finally {
      await app.close();
    }
  });

  it("excludes hard-deleted meetings from GET /api/search immediately", async () => {
    const { dbPath, audioDir, env } = createHarness();
    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });

    const m = repo.createMeeting({ source: "mic", language: "en", title: "Temp UniqueQuasar" });
    repo.setNotes(m.id, {
      title: "Temp UniqueQuasar",
      summary: "To be deleted soon.",
      decisions: [],
      actionItems: [],
    });
    db.close();

    const app = await buildApp(env);
    try {
      const before = await app.inject({ method: "GET", url: "/api/search?q=UniqueQuasar" });
      expect(before.json().results).toHaveLength(1);

      expect(
        (await app.inject({ method: "DELETE", url: `/api/meetings/${m.id}` })).statusCode,
      ).toBe(204);

      const after = await app.inject({ method: "GET", url: "/api/search?q=UniqueQuasar" });
      expect(after.statusCode).toBe(200);
      expect(after.json().results).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
