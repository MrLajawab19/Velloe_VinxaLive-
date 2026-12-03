import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ASK_MOCK_PASSAGES_MESSAGE,
  ASK_NOT_FOUND_MESSAGE,
  ChatHistoryResponseSchema,
  SharedMeetingViewSchema,
} from "@vinxa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { openDatabase } from "../db/connection.js";
import { createMeetingRepository } from "../db/repository.js";
import { parseEnv } from "../env.js";
import type { LlmProvider } from "../providers/llm.js";
import { LlmTransientError } from "../providers/llm-http.js";

const tempDirs: string[] = [];
const openDbs: Array<{ close: () => void }> = [];

function createChatHarness() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinxa-chat-test-"));
  tempDirs.push(rootDir);
  const dbPath = path.join(rootDir, "data", "vinxa.db");
  const audioDir = path.join(rootDir, "audio");
  fs.mkdirSync(audioDir, { recursive: true });
  const db = openDatabase(dbPath);
  openDbs.push(db);
  const repo = createMeetingRepository(db, { audioDir });
  const env = parseEnv({
    DATABASE_PATH: dbPath,
    AUDIO_DIR: audioDir,
    WEB_ORIGIN: "http://localhost:3000",
    PUBLIC_BASE_URL: "http://localhost:3000",
  });
  return { rootDir, dbPath, audioDir, db, repo, env };
}

afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    try {
      db?.close();
    } catch {
      // Ignore already closed db handle.
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Saved chat history, pruning, cascade delete, and export isolation", () => {
  it("chat save: saves AI, not-found, and mock passages_only pairs using server constants and ignores errors/429/save=false", async () => {
    const { db, env, repo } = createChatHarness();
    const meeting = repo.createMeeting({ source: "mic", language: "en", title: "Release Call" });
    repo.insertSegment({
      meetingId: meeting.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 5_000,
      endMs: 10_000,
      text: "Redis cache size is 512 MB.",
    });
    repo.setNotes(meeting.id, {
      title: "Release Call",
      summary: "Redis size locked.",
      decisions: [],
      actionItems: [],
      status: "done",
    });

    // 1. Mock mode save=true -> ASK_MOCK_PASSAGES_MESSAGE; save=false -> not saved; not found -> ASK_NOT_FOUND_MESSAGE.
    const nowMs = 1_000_000;
    const mockApp = await buildApp(env, {
      db,
      runStartupNotes: false,
      askNow: () => nowMs,
      askRateLimitMax: 4,
    });

    try {
      const unsavedRes = await mockApp.inject({
        method: "POST",
        url: "/api/ask",
        payload: { question: "redis cache size", save: false },
      });
      expect(unsavedRes.statusCode).toBe(200);

      const mockSavedRes = await mockApp.inject({
        method: "POST",
        url: "/api/ask",
        payload: { question: "redis cache size", save: true },
      });
      expect(mockSavedRes.statusCode).toBe(200);

      const emptyMeeting = repo.createMeeting({ source: "mic", language: "en", title: "Empty" });
      repo.setNotes(emptyMeeting.id, {
        title: "Empty",
        summary: "No speech",
        decisions: [],
        actionItems: [],
        status: "done",
      });

      const missSavedRes = await mockApp.inject({
        method: "POST",
        url: "/api/ask",
        payload: { question: "xylophone quantum penguin", meetingId: emptyMeeting.id, save: true },
      });
      expect(missSavedRes.statusCode).toBe(200);

      // Exhaust rate limit to assert 429 is never saved.
      await mockApp.inject({
        method: "POST",
        url: "/api/ask",
        payload: { question: "redis cache", save: false },
      });
      const rateLimited = await mockApp.inject({
        method: "POST",
        url: "/api/ask",
        payload: { question: "SHOULD_NOT_SAVE_429", save: true },
      });
      expect(rateLimited.statusCode).toBe(429);

      const globalRes = await mockApp.inject({ method: "GET", url: "/api/chat" });
      expect(globalRes.statusCode).toBe(200);
      const globalParsed = ChatHistoryResponseSchema.parse(globalRes.json());
      expect(globalParsed.messages.map((m) => [m.role, m.content])).toEqual([
        ["user", "redis cache size"],
        ["assistant", ASK_MOCK_PASSAGES_MESSAGE],
      ]);
      expect(globalParsed.messages[1]?.sources).toHaveLength(1);

      const meetingChatRes = await mockApp.inject({
        method: "GET",
        url: `/api/chat?meetingId=${encodeURIComponent(emptyMeeting.id)}`,
      });
      expect(meetingChatRes.statusCode).toBe(200);
      const meetingParsed = ChatHistoryResponseSchema.parse(meetingChatRes.json());
      expect(meetingParsed.messages.map((m) => [m.role, m.content, m.found])).toEqual([
        ["user", "xylophone quantum penguin", null],
        ["assistant", ASK_NOT_FOUND_MESSAGE, false],
      ]);

      // Confirm chat_message_sources stores only references (no text column exists in table).
      const cols = db.prepare("PRAGMA table_info(chat_message_sources)").all() as Array<{
        name: string;
      }>;
      expect(cols.map((c) => c.name)).toEqual(["message_id", "meeting_id", "source_id", "idx"]);
    } finally {
      await mockApp.close();
    }

    // 2. Real LLM save=true saves AI text, and 503 LLM error never saves.
    const db2 = openDatabase(env.DATABASE_PATH);
    openDbs.push(db2);
    let shouldFail = false;
    const fakeAiLlm: LlmProvider = {
      name: "fake-gemini",
      async generateJson(args) {
        if (shouldFail) {
          throw new LlmTransientError("busy");
        }
        return args.schema.parse({
          found: true,
          answer: "The team set the Redis cache to 512 MB.",
          citedSourceIds: ["S1"],
        });
      },
      async generateText() {
        return "";
      },
    };

    const aiApp = await buildApp(env, {
      db: db2,
      runStartupNotes: false,
      createLlmProvider: () => fakeAiLlm,
    });
    try {
      const okAi = await aiApp.inject({
        method: "POST",
        url: "/api/ask",
        payload: { question: "what cache limit?", meetingId: meeting.id, save: true },
      });
      expect(okAi.statusCode).toBe(200);

      shouldFail = true;
      const errAi = await aiApp.inject({
        method: "POST",
        url: "/api/ask",
        payload: { question: "NEVER_SAVED_ON_503", meetingId: meeting.id, save: true },
      });
      expect(errAi.statusCode).toBe(503);

      const history = await aiApp.inject({
        method: "GET",
        url: `/api/chat?meetingId=${encodeURIComponent(meeting.id)}`,
      });
      const parsedHistory = ChatHistoryResponseSchema.parse(history.json());
      const contents = parsedHistory.messages.map((m) => m.content);
      expect(contents).toContain("The team set the Redis cache to 512 MB.");
      expect(contents).not.toContain("NEVER_SAVED_ON_503");
    } finally {
      await aiApp.close();
    }
  });

  it("handles demo save guard, unknown 404 on GET/DELETE /api/chat, speaker re-hydration, and race-safe save", async () => {
    const { db, env, repo } = createChatHarness();
    const demo = repo.createMeeting({ source: "mic", language: "en", isDemo: true });
    repo.insertSegment({
      meetingId: demo.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 2_000,
      text: "Demo line",
    });
    expect(
      repo.saveChatPair({
        meetingId: demo.id,
        question: "demo?",
        assistantContent: "no",
        mode: "ai",
        found: true,
        sources: [],
      }),
    ).toBe(false);

    const real = repo.createMeeting({ source: "mic", language: "en", title: "Alpha Sync" });
    repo.insertSegment({
      meetingId: real.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 4_000,
      endMs: 8_000,
      text: "Budget approved for Q1.",
    });

    const app = await buildApp(env, { db, runStartupNotes: false });
    try {
      expect(
        (await app.inject({ method: "GET", url: "/api/chat?meetingId=missing" })).statusCode,
      ).toBe(404);
      expect(
        (await app.inject({ method: "DELETE", url: "/api/chat?meetingId=missing" })).statusCode,
      ).toBe(404);

      expect(
        repo.saveChatPair({
          meetingId: real.id,
          question: "budget?",
          assistantContent: "Approved.",
          mode: "ai",
          found: true,
          sources: [{ meetingId: real.id, sourceId: "S1", idx: 0 }],
        }),
      ).toBe(true);

      // Rename Speaker 1 -> Priya and verify GET /api/chat re-hydrates live from segments + speaker_names.
      repo.updateMeeting(real.id, { speakerNames: { "Speaker 1": "Priya" } });
      const hydrated = ChatHistoryResponseSchema.parse(
        (await app.inject({ method: "GET", url: `/api/chat?meetingId=${real.id}` })).json(),
      );
      expect(hydrated.messages[1]?.sources[0]?.speaker).toBe("Priya");
      expect(hydrated.messages[1]?.sources[0]?.text).toBe("[00:04] Priya: Budget approved for Q1.");

      // Clear thread works per scope without touching other threads.
      repo.saveChatPair({
        meetingId: null,
        question: "global q?",
        assistantContent: "global a.",
        mode: "ai",
        found: true,
        sources: [],
      });
      const delGlobal = await app.inject({ method: "DELETE", url: "/api/chat" });
      expect(delGlobal.statusCode).toBe(204);
      expect(
        ChatHistoryResponseSchema.parse(
          (await app.inject({ method: "GET", url: "/api/chat" })).json(),
        ).messages,
      ).toEqual([]);
      expect(
        ChatHistoryResponseSchema.parse(
          (await app.inject({ method: "GET", url: `/api/chat?meetingId=${real.id}` })).json(),
        ).messages.length,
      ).toBe(2);

      // Race safety: deleting meeting between Ask answer generation and saveChatPair writes nothing and does not recreate rows.
      await repo.hardDeleteMeeting(real.id);
      const raceSaved = repo.saveChatPair({
        meetingId: real.id,
        question: "too late",
        assistantContent: "answer",
        mode: "ai",
        found: true,
        sources: [{ meetingId: real.id, sourceId: "S1", idx: 0 }],
      });
      expect(raceSaved).toBe(false);
      expect(repo.getMeeting(real.id)).toBeNull();
    } finally {
      await app.close();
    }
  });

  it("prunes threads at 200 messages deleting whole pairs with foreign_keys=ON cascade and returns last 100 ascending", () => {
    const { db, repo } = createChatHarness();
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);

    const m = repo.createMeeting({ source: "mic", language: "en", title: "Long Thread" });
    repo.insertSegment({
      meetingId: m.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 1_000,
      text: "Anchor segment",
    });

    const baseTime = Date.UTC(2026, 11, 1, 0, 0, 0);
    for (let i = 1; i <= 105; i += 1) {
      const saved = repo.saveChatPair({
        meetingId: null,
        question: `Q${i}`,
        assistantContent: `A${i}`,
        mode: "ai",
        found: true,
        sources: [{ meetingId: m.id, sourceId: "S1", idx: 0 }],
        createdAt: new Date(baseTime + i * 1000).toISOString(),
      });
      expect(saved).toBe(true);
    }

    const totalMsgs = (
      db.prepare("SELECT COUNT(*) AS cnt FROM chat_messages WHERE meeting_id IS NULL").get() as {
        cnt: number;
      }
    ).cnt;
    expect(totalMsgs).toBe(200);

    // Every remaining pair has both user + assistant rows (no orphaned single message).
    const brokenPairs = (
      db
        .prepare(
          "SELECT pair_id FROM chat_messages WHERE meeting_id IS NULL GROUP BY pair_id HAVING COUNT(*) != 2",
        )
        .all() as Array<{ pair_id: string }>
    ).length;
    expect(brokenPairs).toBe(0);

    // Cascaded sources must equal 100 (one per remaining assistant message in the 100 kept pairs).
    const totalSources = (
      db.prepare("SELECT COUNT(*) AS cnt FROM chat_message_sources").get() as { cnt: number }
    ).cnt;
    expect(totalSources).toBe(100);

    // GET history returns last 100 messages in ascending chronological order (Q56..A105).
    const listed = repo.listChatHistory();
    expect(listed).not.toBeNull();
    expect(listed!).toHaveLength(100);
    expect(listed![0]?.content).toBe("Q56");
    expect(listed![99]?.content).toBe("A105");
  });

  it("chat cascade delete & cross-thread delete: deleting meeting A deletes A's thread and any global pair citing A+B while keeping B and wiping bytes", async () => {
    const { db, dbPath, repo } = createChatHarness();
    const meetingA = repo.createMeeting({ source: "mic", language: "en", title: "Meeting A" });
    repo.insertSegment({
      meetingId: meetingA.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 2_000,
      text: "SecretAlphaToken inside A",
    });

    const meetingB = repo.createMeeting({ source: "mic", language: "en", title: "Meeting B" });
    repo.insertSegment({
      meetingId: meetingB.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 2_000,
      text: "Meeting B clean topic",
    });

    const chatSecretA = "UNIQUE_CHAT_SECRET_ALPHA_9988";
    const chatAnswerMixed = "UNIQUE_ANSWER_MIXED_A_AND_B_7766";

    // Per-meeting thread on A (with 0 sources, found: false)
    repo.saveChatPair({
      meetingId: meetingA.id,
      question: chatSecretA,
      assistantContent: ASK_NOT_FOUND_MESSAGE,
      mode: "ai",
      found: false,
      sources: [],
    });

    // Global thread pair citing BOTH A and B
    repo.saveChatPair({
      meetingId: null,
      question: `Question citing ${chatSecretA} and B`,
      assistantContent: chatAnswerMixed,
      mode: "ai",
      found: true,
      sources: [
        { meetingId: meetingA.id, sourceId: "S1", idx: 0 },
        { meetingId: meetingB.id, sourceId: "S2", idx: 0 },
      ],
    });

    // Global thread pair citing ONLY B
    repo.saveChatPair({
      meetingId: null,
      question: "Question only about B",
      assistantContent: "Answer only about B",
      mode: "ai",
      found: true,
      sources: [{ meetingId: meetingB.id, sourceId: "S1", idx: 0 }],
    });

    // Per-meeting thread on B
    repo.saveChatPair({
      meetingId: meetingB.id,
      question: "Local B question",
      assistantContent: "Local B answer",
      mode: "ai",
      found: true,
      sources: [{ meetingId: meetingB.id, sourceId: "S1", idx: 0 }],
    });

    const deleted = await repo.hardDeleteMeeting(meetingA.id);
    expect(deleted).toBe(true);

    // Zero chat rows or source rows remain mentioning A, mixed A+B pair is gone, and B chats stay intact.
    const allRemainingMessages = db.prepare("SELECT content FROM chat_messages").all() as Array<{
      content: string;
    }>;
    expect(allRemainingMessages.map((r) => r.content)).toEqual([
      "Question only about B",
      "Answer only about B",
      "Local B question",
      "Local B answer",
    ]);

    const leftoverSourcesForA = (
      db
        .prepare("SELECT COUNT(*) AS cnt FROM chat_message_sources WHERE meeting_id = ?")
        .get(meetingA.id) as { cnt: number }
    ).cnt;
    expect(leftoverSourcesForA).toBe(0);
    expect(repo.getMeeting(meetingB.id)).not.toBeNull();

    // Secure delete + wal_checkpoint(TRUNCATE) must wipe deleted chat bytes from SQLite file and WAL.
    db.close();
    const dbBytes = fs.readFileSync(dbPath);
    expect(dbBytes.includes(Buffer.from(chatSecretA, "utf8"))).toBe(false);
    expect(dbBytes.includes(Buffer.from(chatAnswerMixed, "utf8"))).toBe(false);
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath)) {
      expect(fs.readFileSync(walPath).includes(Buffer.from(chatSecretA, "utf8"))).toBe(false);
    }
  });

  it("exports exclude chat: Markdown, PDF, meeting detail, and shared views never include saved chat history", async () => {
    const { db, env, repo } = createChatHarness();
    const meeting = repo.createMeeting({ source: "mic", language: "en", title: "Privacy Meeting" });
    repo.insertSegment({
      meetingId: meeting.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 3_000,
      text: "Discussed weekly milestones.",
    });
    repo.setNotes(meeting.id, {
      title: "Privacy Meeting",
      summary: "Weekly milestones reviewed.",
      decisions: ["Ship milestone"],
      actionItems: [{ text: "Send notes" }],
      status: "done",
    });

    const privateQuestion = "SECRET_PRIVATE_CHAT_QUESTION_4422";
    const privateAnswer = "SECRET_PRIVATE_CHAT_ANSWER_5533";
    repo.saveChatPair({
      meetingId: meeting.id,
      question: privateQuestion,
      assistantContent: privateAnswer,
      mode: "ai",
      found: true,
      sources: [{ meetingId: meeting.id, sourceId: "S1", idx: 0 }],
    });

    const token = repo.createShareToken(meeting.id);
    expect(token).toBeTruthy();

    const app = await buildApp(env, { db, runStartupNotes: false });
    try {
      const mdRes = await app.inject({
        method: "GET",
        url: `/api/meetings/${meeting.id}/export.md`,
      });
      expect(mdRes.statusCode).toBe(200);
      expect(mdRes.body).not.toContain(privateQuestion);
      expect(mdRes.body).not.toContain(privateAnswer);

      const pdfRes = await app.inject({
        method: "GET",
        url: `/api/meetings/${meeting.id}/export.pdf`,
      });
      expect(pdfRes.statusCode).toBe(200);
      expect(pdfRes.rawPayload.includes(Buffer.from(privateQuestion, "utf8"))).toBe(false);
      expect(pdfRes.rawPayload.includes(Buffer.from(privateAnswer, "utf8"))).toBe(false);

      const sharedRes = await app.inject({
        method: "GET",
        url: `/api/shared/${token}`,
      });
      expect(sharedRes.statusCode).toBe(200);
      const sharedParsed = SharedMeetingViewSchema.parse(sharedRes.json());
      const sharedJson = JSON.stringify(sharedParsed);
      expect(sharedJson).not.toContain(privateQuestion);
      expect(sharedJson).not.toContain(privateAnswer);

      const detailRes = await app.inject({
        method: "GET",
        url: `/api/meetings/${meeting.id}`,
      });
      expect(detailRes.statusCode).toBe(200);
      expect(detailRes.body).not.toContain(privateQuestion);
      expect(detailRes.body).not.toContain(privateAnswer);
    } finally {
      await app.close();
    }
  });
});
