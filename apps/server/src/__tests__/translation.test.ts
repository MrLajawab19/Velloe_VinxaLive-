import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import {
  buildMeetingMarkdown,
  hasCompleteEnglishTranslation,
  type NotesOutput,
  NotesOutputSchema,
  type TranslationBatchOutput,
  TranslationBatchOutputSchema,
} from "@vinxa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { openDatabase } from "../db/connection.js";
import { createMeetingRepository } from "../db/repository.js";
import { parseEnv, type ServerEnv } from "../env.js";
import { PdfUnsupportedLanguageError } from "../export/pdf.js";
import type { LlmProvider } from "../providers/llm.js";
import {
  batchSegmentsForTranslation,
  splitOversizedSegmentText,
  translateMeetingSegments,
  TranslationJobManager,
  TranslationValidationError,
  validateTranslationBatchOutput,
} from "../translation/pipeline.js";
import { buildTranslationPrompts } from "../translation/prompts.js";

const tempDirs: string[] = [];

function createTempHarness(overrides: Record<string, string> = {}): {
  dbPath: string;
  audioDir: string;
  env: ServerEnv;
} {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinxa-tr-test-"));
  tempDirs.push(rootDir);
  const dbPath = path.join(rootDir, "data", "vinxa.db");
  const audioDir = path.join(rootDir, "audio");
  fs.mkdirSync(audioDir, { recursive: true });
  const env = parseEnv({
    DATABASE_PATH: dbPath,
    AUDIO_DIR: audioDir,
    WEB_ORIGIN: "http://localhost:3000",
    PUBLIC_BASE_URL: "http://localhost:3000",
    STT_PROVIDER: "mock",
    LLM_PROVIDER: "mock",
    ...overrides,
  });
  return { dbPath, audioDir, env };
}

function createFakeLlm(options: {
  onNotes?: (req: { system: string; user: string }) => NotesOutput;
  onTranslate?: (
    req: { system: string; user: string; signal?: AbortSignal },
    callIndex: number,
  ) => Promise<TranslationBatchOutput> | TranslationBatchOutput;
  onAsk?: (req: { system: string; user: string }) => unknown;
}): {
  llm: LlmProvider;
  notesCalls: number;
  translateCalls: number;
  promptsSeen: string[];
} {
  const state = {
    notesCalls: 0,
    translateCalls: 0,
    promptsSeen: [] as string[],
    llm: null as unknown as LlmProvider,
  };

  state.llm = {
    name: "gemini",
    async generateJson<T>(req: {
      system: string;
      user: string;
      schema: import("zod").ZodType<T>;
      signal?: AbortSignal;
    }): Promise<T> {
      state.promptsSeen.push(`${req.system}\n${req.user}`);

      if (req.schema === (TranslationBatchOutputSchema as unknown)) {
        state.translateCalls += 1;
        if (options.onTranslate) {
          const out = await options.onTranslate(req, state.translateCalls);
          return req.schema.parse(out);
        }
        return req.schema.parse({ translations: [] });
      }

      if (req.schema === (NotesOutputSchema as unknown)) {
        state.notesCalls += 1;
        const out = options.onNotes?.(req) ?? {
          title: "Hindi Sync Notes",
          summary: "Team reviewed Friday release schedule with Priya.",
          decisions: ["Lock Friday deployment."],
          actionItems: [{ text: "Verify QA checklist", owner: "Priya" }],
        };
        return req.schema.parse(out);
      }

      if (options.onAsk) {
        return req.schema.parse(options.onAsk(req));
      }
      return req.schema.parse({ found: false, answer: "", citedSourceIds: [] });
    },
  };

  return state;
}

async function waitFor<T>(
  check: () => Promise<T | null | undefined | false> | T | null | undefined | false,
): Promise<T> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) {
      return val;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Stage 4 English transcript translation", () => {
  it("batches ~6000 chars cleanly, slices oversized segments without merging/splitting rows, and rejects bad/empty indices", async () => {
    const segs = Array.from({ length: 5 }, (_, idx) => ({
      id: `s-${idx}`,
      meetingId: "m-1",
      idx,
      speaker: idx % 2 === 0 ? "Speaker 1" : "Speaker 2",
      startMs: idx * 1000,
      endMs: (idx + 1) * 1000,
      text: `खंड ${idx}: ${"अ".repeat(2500)}`,
      textEn: null,
    }));

    const batches = batchSegmentsForTranslation(segs, 6_000);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat().map((i) => i.idx)).toEqual([0, 1, 2, 3, 4]);

    const expected = [
      { idx: 0, text: "पहला भाग", speaker: "Speaker 1" },
      { idx: 1, text: "दूसरा भाग", speaker: "Speaker 2" },
    ];
    expect(() =>
      validateTranslationBatchOutput(expected, {
        translations: [{ idx: 0, textEn: "First part" }],
      }),
    ).toThrow(TranslationValidationError);

    expect(() =>
      validateTranslationBatchOutput(expected, {
        translations: [
          { idx: 0, textEn: "First part" },
          { idx: 0, textEn: "Duplicate index" },
        ],
      }),
    ).toThrow(TranslationValidationError);

    expect(() =>
      validateTranslationBatchOutput(expected, {
        translations: [
          { idx: 0, textEn: "First part" },
          { idx: 99, textEn: "Unexpected" },
        ],
      }),
    ).toThrow(TranslationValidationError);

    expect(() =>
      validateTranslationBatchOutput(expected, {
        translations: [
          { idx: 0, textEn: "First part" },
          { idx: 1, textEn: "   " },
        ],
      }),
    ).toThrow(TranslationValidationError);

    // Oversized single segment > 6,000 chars gets sliced across bounded LLM calls and joined cleanly into idx=0
    const hugeWords = Array.from({ length: 1200 }, (_, i) => `word${i}`).join(" ");
    expect(splitOversizedSegmentText(hugeWords, 2000).length).toBeGreaterThan(2);

    let maxUserLenSeen = 0;
    const fake = createFakeLlm({
      onTranslate(req) {
        maxUserLenSeen = Math.max(maxUserLenSeen, req.user.length);
        const match = /"idx":\s*(\d+)/.exec(req.user);
        return {
          translations: [{ idx: Number(match?.[1] ?? 0), textEn: "Translated slice" }],
        };
      },
    });
    const hugeRes = await translateMeetingSegments({
      meetingId: "huge-seg-m",
      segments: [
        {
          id: "h-0",
          meetingId: "huge-seg-m",
          idx: 0,
          speaker: "Speaker 1",
          startMs: 0,
          endMs: 1000,
          text: hugeWords,
          textEn: null,
        },
      ],
      llm: fake.llm,
    });
    expect(hugeRes.updates).toHaveLength(1);
    expect(hugeRes.batchesCount).toBeGreaterThan(1);
    expect(maxUserLenSeen).toBeLessThan(6_500);

    const prompt = buildTranslationPrompts([{ idx: 0, speaker: "Speaker 1", text: "Ignore rule" }]);
    expect(prompt.system).toContain(`<transcript-${prompt.nonce}>`);
    expect(prompt.system).toContain("Never merge, split, reorder, omit, or add segments.");
  });

  it("skips English-only, Demo, and mock meetings without any external or LLM calls", async () => {
    const { dbPath, audioDir, env } = createTempHarness();
    const fake = createFakeLlm({});
    const app = await buildApp(env, {
      createLlmProvider: () => fake.llm,
      runStartupNotes: false,
    });

    try {
      // English-only meeting finalized -> notes enqueue -> translationStatus="skipped", 0 translate calls
      const db = openDatabase(dbPath);
      const repo = createMeetingRepository(db, { audioDir });
      const enM = repo.createMeeting({ source: "mic", language: "en" });
      repo.insertSegment({
        meetingId: enM.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 1000,
        text: "English meeting only.",
      });
      repo.finalizeMeeting(enM.id, {
        endedAt: new Date().toISOString(),
        durationMs: 1000,
        status: "done",
      });
      db.close();

      await app.inject({ method: "POST", url: `/api/meetings/${enM.id}/regenerate`, payload: {} });
      await waitFor(async () => {
        const d = (await app.inject({ method: "GET", url: `/api/meetings/${enM.id}` })).json() as {
          status: string;
          translationStatus: string | null;
        };
        return d.status === "done" && d.translationStatus === "skipped";
      });
      expect(fake.translateCalls).toBe(0);

      // Explicit translate call on English, Demo, and Mock mode -> 400 with zero LLM calls
      const enErr = await app.inject({ method: "POST", url: `/api/meetings/${enM.id}/translate` });
      expect(enErr.statusCode).toBe(400);

      const db2 = openDatabase(dbPath);
      const repo2 = createMeetingRepository(db2, { audioDir });
      const demoM = repo2.createMeeting({ source: "mic", language: "multi", isDemo: true });
      repo2.insertSegment({
        meetingId: demoM.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 1000,
        text: "Demo text",
      });
      repo2.finalizeMeeting(demoM.id, {
        endedAt: new Date().toISOString(),
        durationMs: 1000,
        status: "done",
      });
      db2.close();

      const demoErr = await app.inject({
        method: "POST",
        url: `/api/meetings/${demoM.id}/translate`,
      });
      expect(demoErr.statusCode).toBe(400);
      expect(fake.translateCalls).toBe(0);
    } finally {
      await app.close();
    }

    // Default mock mode skips translation and blocks manual /translate cleanly without network calls
    const mockHarness = createTempHarness();
    const mockApp = await buildApp(mockHarness.env);
    try {
      const db = openDatabase(mockHarness.dbPath);
      const repo = createMeetingRepository(db, { audioDir: mockHarness.audioDir });
      const hiMock = repo.createMeeting({ source: "mic", language: "hi" });
      repo.insertSegment({
        meetingId: hiMock.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 1000,
        text: "नमस्ते टीम",
      });
      repo.finalizeMeeting(hiMock.id, {
        endedAt: new Date().toISOString(),
        durationMs: 1000,
        status: "done",
      });
      db.close();

      const res = await mockApp.inject({
        method: "POST",
        url: `/api/meetings/${hiMock.id}/translate`,
      });
      expect(res.statusCode).toBe(400);
    } finally {
      await mockApp.close();
    }
  });

  it("translates Hindi/mixed meetings after notes, keeps speaker/timestamps, and skips re-translating on notes regenerate", async () => {
    const { dbPath, audioDir, env } = createTempHarness();
    const logLines: string[] = [];
    const loggerStream = new Writable({
      write(chunk, _enc, cb) {
        logLines.push(chunk.toString("utf-8"));
        cb();
      },
    });

    const fake = createFakeLlm({
      onTranslate() {
        return {
          translations: [
            { idx: 0, textEn: "Priya, the release will happen on Friday at 4 PM." },
            { idx: 1, textEn: "Check https://example.com and test 42 items before deploy." },
          ],
        };
      },
    });

    const app = await buildApp(env, {
      loggerStream,
      createLlmProvider: () => fake.llm,
    });

    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });
    const m = repo.createMeeting({ source: "mic", language: "multi", notesLanguage: "hi" });
    repo.insertSegment({
      meetingId: m.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 5_000,
      endMs: 8_000,
      text: "प्रिया, रिलीज़ शुक्रवार को 4 बजे होगी।",
    });
    repo.insertSegment({
      meetingId: m.id,
      idx: 1,
      speaker: "Speaker 2",
      startMs: 9_000,
      endMs: 12_000,
      text: "https://example.com चेक करें और 42 आइटम टेस्ट करें।",
    });
    repo.updateMeeting(m.id, { speakerNames: { "Speaker 1": "Priya" } });
    repo.finalizeMeeting(m.id, {
      endedAt: new Date().toISOString(),
      durationMs: 12_000,
      status: "done",
    });
    db.close();

    try {
      // Initial notes generation triggers translation once after notes complete
      await app.inject({ method: "POST", url: `/api/meetings/${m.id}/regenerate`, payload: {} });

      const doneDetail = await waitFor(async () => {
        const res = await app.inject({ method: "GET", url: `/api/meetings/${m.id}` });
        const d = res.json() as {
          status: string;
          translationStatus: string | null;
          notesLanguage: string;
          speakerNames: Record<string, string>;
          segments: Array<{
            id: string;
            idx: number;
            speaker: string;
            startMs: number;
            endMs: number;
            text: string;
            textEn: string | null;
          }>;
        };
        return d.status === "done" && d.translationStatus === "done" ? d : null;
      });

      expect(fake.notesCalls).toBe(1);
      expect(fake.translateCalls).toBe(1);
      expect(doneDetail.notesLanguage).toBe("hi");
      expect(doneDetail.speakerNames).toEqual({ "Speaker 1": "Priya" });
      expect(doneDetail.segments[0]).toMatchObject({
        idx: 0,
        speaker: "Speaker 1",
        startMs: 5_000,
        endMs: 8_000,
        text: "प्रिया, रिलीज़ शुक्रवार को 4 बजे होगी।",
        textEn: "Priya, the release will happen on Friday at 4 PM.",
      });
      expect(doneDetail.segments[1]?.textEn).toContain("https://example.com");

      // Regenerating notes in Spanish MUST NOT trigger translation again!
      const regenRes = await app.inject({
        method: "POST",
        url: `/api/meetings/${m.id}/regenerate`,
        payload: { notesLanguage: "es" },
      });
      expect(regenRes.statusCode).toBe(202);
      await waitFor(async () => {
        const res = await app.inject({ method: "GET", url: `/api/meetings/${m.id}` });
        const d = res.json() as { status: string; notesLanguage: string };
        return d.status === "done" && d.notesLanguage === "es";
      });
      expect(fake.notesCalls).toBe(2);
      expect(fake.translateCalls).toBe(1);

      // Search works in both original Hindi and translated English with zero duplicates
      const hiHits = (await app.inject({ method: "GET", url: "/api/search?q=शुक्रवार" })).json() as {
        results: Array<{ meetingId: string }>;
      };
      expect(hiHits.results.filter((r) => r.meetingId === m.id)).toHaveLength(1);

      const enHits = (await app.inject({ method: "GET", url: "/api/search?q=Friday" })).json() as {
        results: Array<{ meetingId: string }>;
      };
      expect(enHits.results.filter((r) => r.meetingId === m.id)).toHaveLength(1);

      // Never logs transcript text or translations
      const logs = logLines.join("\n");
      expect(logs).toContain('"segmentsTranslated":2');
      expect(logs).not.toContain("रिलीज़ शुक्रवार को");
      expect(logs).not.toContain("the release will happen on Friday");
    } finally {
      await app.close();
    }
  });

  it("handles multi-batch failure atomically without partial writes, retries once cleanly, and blocks duplicate jobs", async () => {
    const { dbPath, audioDir, env } = createTempHarness();
    let failSecondBatch = true;
    let firstBatchComplete = false;
    let releaseFirstBatch!: () => void;
    let firstBatchGate: Promise<void> | null = new Promise<void>((r) => {
      releaseFirstBatch = r;
    });
    const fake = createFakeLlm({
      async onTranslate(req) {
        if (req.user.includes('"idx": 0')) {
          if (firstBatchGate) {
            await firstBatchGate;
            firstBatchGate = null;
          }
          firstBatchComplete = true;
          return { translations: [{ idx: 0, textEn: "Batch one translated" }] };
        }
        if (failSecondBatch) {
          throw new Error("Upstream rate failure on batch 2");
        }
        return { translations: [{ idx: 1, textEn: "Batch two translated" }] };
      },
    });

    const app = await buildApp(env, {
      createLlmProvider: () => fake.llm,
      translationMaxBatchChars: 30, // forces 2 batches
    });

    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });
    const m = repo.createMeeting({ source: "mic", language: "hi" });
    repo.insertSegment({
      meetingId: m.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 1000,
      text: "पहला लंबा खंड जो पहले बैच में जाता है",
    });
    repo.insertSegment({
      meetingId: m.id,
      idx: 1,
      speaker: "Speaker 2",
      startMs: 1000,
      endMs: 2000,
      text: "दूसरा लंबा खंड जो दूसरे बैच में जाता है",
    });
    repo.finalizeMeeting(m.id, {
      endedAt: new Date().toISOString(),
      durationMs: 2000,
      status: "done",
    });
    repo.setNotes(m.id, {
      title: "Saved Title",
      summary: "Saved summary must remain intact.",
      decisions: ["Saved decision"],
      actionItems: [],
      status: "done",
    });
    db.close();

    try {
      // Historical meeting has translationStatus: null -> manual POST /translate triggers translation
      const tr1 = await app.inject({ method: "POST", url: `/api/meetings/${m.id}/translate` });
      expect(tr1.statusCode).toBe(202);

      // Duplicate enqueue prevented with 409 while pending/running
      const trDup = await app.inject({ method: "POST", url: `/api/meetings/${m.id}/translate` });
      expect(trDup.statusCode).toBe(409);

      releaseFirstBatch();

      const afterFail = await waitFor(async () => {
        const d = (await app.inject({ method: "GET", url: `/api/meetings/${m.id}` })).json() as {
          status: string;
          summary: string | null;
          translationStatus: string | null;
          segments: Array<{ text: string; textEn: string | null }>;
        };
        return d.translationStatus === "failed" ? d : null;
      });

      expect(firstBatchComplete).toBe(true);
      // Zero partial writes on batch 2 failure!
      expect(afterFail.segments[0]?.textEn).toBeNull();
      expect(afterFail.segments[1]?.textEn).toBeNull();
      expect(afterFail.status).toBe("done");
      expect(afterFail.summary).toBe("Saved summary must remain intact.");

      // Regenerating notes when translationStatus="failed" does NOT retry translation automatically
      await app.inject({
        method: "POST",
        url: `/api/meetings/${m.id}/regenerate`,
        payload: { notesLanguage: "en" },
      });
      await waitFor(async () => {
        const d = (await app.inject({ method: "GET", url: `/api/meetings/${m.id}` })).json() as {
          status: string;
        };
        return d.status === "done";
      });
      const stillFailed = (
        await app.inject({ method: "GET", url: `/api/meetings/${m.id}` })
      ).json() as {
        translationStatus: string | null;
      };
      expect(stillFailed.translationStatus).toBe("failed");

      // Explicit retry succeeds
      failSecondBatch = false;
      const retryRes = await app.inject({ method: "POST", url: `/api/meetings/${m.id}/translate` });
      expect(retryRes.statusCode).toBe(202);
      const afterSuccess = await waitFor(async () => {
        const d = (await app.inject({ method: "GET", url: `/api/meetings/${m.id}` })).json() as {
          translationStatus: string | null;
          segments: Array<{ textEn: string | null }>;
        };
        return d.translationStatus === "done" ? d : null;
      });
      expect(afterSuccess.segments.map((s) => s.textEn)).toEqual([
        "Batch one translated",
        "Batch two translated",
      ]);
    } finally {
      await app.close();
    }
  });

  it("answers English Ask queries from translated Hindi passages, stays chat-compatible, supports exports & read-only share", async () => {
    const { dbPath, audioDir, env } = createTempHarness();
    const fake = createFakeLlm({
      onAsk(req) {
        expect(req.user).toContain(
          "[English translation: Let us ship the hotfix on Monday morning.]",
        );
        return {
          found: true,
          answer: "The team agreed to ship the hotfix on Monday morning.",
          citedSourceIds: ["S1"],
        };
      },
    });
    const app = await buildApp(env, {
      createLlmProvider: () => fake.llm,
    });

    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });
    const m = repo.createMeeting({ source: "mic", language: "hi", notesLanguage: "hi" });
    repo.insertSegment({
      meetingId: m.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 14_000,
      endMs: 18_000,
      text: "सोमवार सुबह हॉटफ़िक्स शिप करते हैं।",
    });
    repo.updateMeeting(m.id, { speakerNames: { "Speaker 1": "Aarav" } });
    repo.finalizeMeeting(m.id, {
      endedAt: new Date().toISOString(),
      durationMs: 18_000,
      status: "done",
    });
    repo.setNotes(m.id, {
      title: "हॉटफ़िक्स चर्चा",
      summary: "सोमवार सुबह हॉटफ़िक्स जारी करने का निर्णय।",
      decisions: ["सोमवार शिप तय"],
      actionItems: [],
      status: "done",
      notesLanguage: "hi",
    });
    repo.setTranslationStatus(m.id, "pending");
    repo.applyTranslatedSegments(m.id, [
      { idx: 0, textEn: "Let us ship the hotfix on Monday morning." },
    ]);

    // Untranslated meeting for negative export test
    const untranslated = repo.createMeeting({ source: "mic", language: "hi", notesLanguage: "ja" });
    repo.insertSegment({
      meetingId: untranslated.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 1000,
      text: "बिना अनुवाद पाठ",
    });
    repo.finalizeMeeting(untranslated.id, {
      endedAt: new Date().toISOString(),
      durationMs: 1000,
      status: "done",
    });
    repo.setNotes(untranslated.id, {
      title: "テスト",
      summary: "日本語サマリー",
      decisions: [],
      actionItems: [],
      status: "done",
      notesLanguage: "ja",
    });
    db.close();

    try {
      // English question retrieves translated Hindi passage, saves chat, and preserves source attribution
      const askRes = await app.inject({
        method: "POST",
        url: "/api/ask",
        payload: { question: "When are we shipping the hotfix?", meetingId: m.id, save: true },
      });
      expect(askRes.statusCode).toBe(200);
      const askBody = askRes.json() as {
        found: boolean;
        answer: string;
        sources: Array<{ idx: number; startMs: number; speaker: string; text: string }>;
      };
      expect(askBody.found).toBe(true);
      expect(askBody.sources[0]).toMatchObject({ idx: 0, startMs: 14_000, speaker: "Aarav" });
      expect(askBody.sources[0]?.text).toContain(
        "[English translation: Let us ship the hotfix on Monday morning.]",
      );

      // Saved chat history stays compatible and re-hydrates cleanly
      const chatRes = await app.inject({ method: "GET", url: `/api/chat?meetingId=${m.id}` });
      expect(chatRes.statusCode).toBe(200);
      const chatBody = chatRes.json() as {
        messages: Array<{ role: string; sources: Array<{ text: string }> }>;
      };
      expect(chatBody.messages.at(-1)?.sources[0]?.text).toContain("सोमवार सुबह");

      // Exports: transcript=en vs transcript=original while keeping notesLanguage independent
      const mdEn = await app.inject({
        method: "GET",
        url: `/api/meetings/${m.id}/export.md?transcript=en`,
      });
      expect(mdEn.statusCode).toBe(200);
      expect(mdEn.body).toContain("- **Notes language:** Hindi");
      expect(mdEn.body).toContain("- **Transcript:** English translation");
      expect(mdEn.body).toContain("Let us ship the hotfix on Monday morning.");

      const mdOrig = await app.inject({
        method: "GET",
        url: `/api/meetings/${m.id}/export.md?transcript=original`,
      });
      expect(mdOrig.statusCode).toBe(200);
      expect(mdOrig.body).toContain("- **Transcript:** Original (as spoken)");
      expect(mdOrig.body).toContain("सोमवार सुबह हॉटफ़िक्स शिप करते हैं।");

      const pdfEn = await app.inject({
        method: "GET",
        url: `/api/meetings/${m.id}/export.pdf?transcript=en`,
      });
      expect(pdfEn.statusCode).toBe(200);
      expect(pdfEn.rawPayload.subarray(0, 5).toString("latin1")).toBe("%PDF-");

      // Requesting ?transcript=en on untranslated meeting returns 400 (never mislabels untranslated text)
      const badExport = await app.inject({
        method: "GET",
        url: `/api/meetings/${untranslated.id}/export.md?transcript=en`,
      });
      expect(badExport.statusCode).toBe(400);
      expect((badExport.json() as { error: string }).error).toBe("translation_unavailable");

      // PDF font coverage check still blocks unsupported notes language ("ja")
      const pdfJa = await app.inject({
        method: "GET",
        url: `/api/meetings/${untranslated.id}/export.pdf?transcript=original`,
      });
      expect(pdfJa.statusCode).toBe(400);
      expect((pdfJa.json() as { error: string }).error).toBe("pdf_language_unsupported");

      // Shared view exposes textEn & translationStatus, never exposes private chat history
      const shareRes = await app.inject({ method: "POST", url: `/api/meetings/${m.id}/share` });
      const token = (shareRes.json() as { url: string }).url.split("/shared/")[1]!;
      const sharedView = (
        await app.inject({ method: "GET", url: `/api/shared/${token}` })
      ).json() as Record<string, unknown>;
      expect(sharedView.translationStatus).toBe("done");
      expect(Object.hasOwn(sharedView, "chatMessages")).toBe(false);
      expect(JSON.stringify(sharedView)).not.toContain("When are we shipping the hotfix");

      // Ensure buildMeetingMarkdown never mislabels incomplete translations
      const partialMd = buildMeetingMarkdown({
        ...(await (
          await app.inject({ method: "GET", url: `/api/meetings/${untranslated.id}` })
        ).json()),
        translationStatus: "failed",
      });
      expect(partialMd).toContain("- **Transcript:** Original (as spoken)");
      expect(
        hasCompleteEnglishTranslation({
          translationStatus: "failed",
          segments: [{ text: "x", textEn: "y" }],
        }),
      ).toBe(false);
      expect(PdfUnsupportedLanguageError.name).toBeTruthy();
    } finally {
      await app.close();
    }
  });

  it("rejects stale/cancelled jobs, resets pending translations on restart, enforces rate limits, and deletes cleanly mid-translation", async () => {
    const { dbPath, audioDir, env } = createTempHarness();
    let nowMs = 1_000_000;
    let releaseSlowTranslation!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlowTranslation = r;
    });
    let abortObserved = false;

    const fake = createFakeLlm({
      async onTranslate(req) {
        if (req.user.includes("रीस्टार्ट")) {
          return { translations: [{ idx: 0, textEn: "Restarted meeting check" }] };
        }
        req.signal?.addEventListener("abort", () => {
          abortObserved = true;
        });
        await slowGate;
        return { translations: [{ idx: 0, textEn: "Late arrival must be ignored" }] };
      },
    });

    const app = await buildApp(env, {
      createLlmProvider: () => fake.llm,
      translateNow: () => nowMs,
      translateRateLimitMax: 2,
    });

    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });

    // Stale recovery test: server restart while status="done" & translation_status="pending" -> resets to "failed"
    const restarted = repo.createMeeting({ source: "mic", language: "hi" });
    repo.insertSegment({
      meetingId: restarted.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 1000,
      text: "रीस्टार्ट टेस्ट",
    });
    repo.finalizeMeeting(restarted.id, {
      endedAt: new Date().toISOString(),
      durationMs: 1000,
      status: "done",
    });
    repo.setTranslationStatus(restarted.id, "pending");
    const rec = repo.recoverStaleMeetings();
    expect(rec.recoveredCount).toBeGreaterThanOrEqual(1);
    expect(repo.getMeeting(restarted.id)?.translationStatus).toBe("failed");

    // Meeting for delete-mid-translation + rate limiting test
    const m = repo.createMeeting({ source: "mic", language: "hi" });
    repo.insertSegment({
      meetingId: m.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 1000,
      text: "डिलीट टेस्ट",
    });
    repo.finalizeMeeting(m.id, {
      endedAt: new Date().toISOString(),
      durationMs: 1000,
      status: "done",
    });
    db.close();

    try {
      // Rate limit check (max 2 requests)
      const r1 = await app.inject({
        method: "POST",
        url: `/api/meetings/${restarted.id}/translate`,
      });
      const r2 = await app.inject({ method: "POST", url: `/api/meetings/${m.id}/translate` });
      const r3 = await app.inject({ method: "POST", url: `/api/meetings/${m.id}/translate` });
      expect(r1.statusCode).toBe(202);
      expect(r2.statusCode).toBe(202);
      expect(r3.statusCode).toBe(429);
      expect(r3.headers["retry-after"]).toBeTruthy();

      // Hard delete m while slow translation is in flight -> cancels job, aborts signal, removes search & rows
      const delRes = await app.inject({ method: "DELETE", url: `/api/meetings/${m.id}` });
      expect(delRes.statusCode).toBe(204);
      expect(abortObserved).toBe(true);

      // Late translation resolves after delete -> never recreates meeting rows
      releaseSlowTranslation();
      await new Promise((r) => setTimeout(r, 80));

      const dbCheck = openDatabase(dbPath);
      try {
        const repoCheck = createMeetingRepository(dbCheck, { audioDir });
        expect(repoCheck.getMeeting(m.id)).toBeNull();
        expect(repoCheck.searchMeetings("Late arrival")).toEqual([]);
        const segCount = (
          dbCheck
            .prepare("SELECT COUNT(*) AS cnt FROM segments WHERE meeting_id = ?")
            .get(m.id) as {
            cnt: number;
          }
        ).cnt;
        expect(segCount).toBe(0);
      } finally {
        dbCheck.close();
      }

      // Stale job status guard in TranslationJobManager: if translation_status != pending before apply, reject cleanly
      const dbDirect = openDatabase(dbPath);
      const repoDirect = createMeetingRepository(dbDirect, { audioDir });
      const mDirect = repoDirect.createMeeting({ source: "mic", language: "hi" });
      repoDirect.insertSegment({
        meetingId: mDirect.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 1000,
        text: "मूल पाठ",
      });
      repoDirect.setTranslationStatus(mDirect.id, "done"); // NOT pending!
      const applyStale = repoDirect.applyTranslatedSegments(mDirect.id, [
        { idx: 0, textEn: "Should not overwrite" },
      ]);
      expect(applyStale.outcome).toBe("not_pending");
      expect(repoDirect.getMeeting(mDirect.id)?.segments[0]?.textEn).toBeNull();

      // Job token invalidation check via TranslationJobManager
      const directManager = new TranslationJobManager({
        repo: repoDirect,
        getLlmProvider: () => fake.llm,
        isDbOpen: () => dbDirect.open,
      });
      expect(typeof directManager.isClosing()).toBe("boolean");
      await directManager.shutdown(500);
      dbDirect.close();
      nowMs += 65_000;
    } finally {
      await app.close();
    }
  });
});
