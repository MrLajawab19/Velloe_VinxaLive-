import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildMeetingMarkdown,
  isPdfNotesLanguageSupported,
  mapSpokenLanguageToProviderParams,
  NOTES_LANGUAGES,
  NotesLanguageSchema,
  SPOKEN_LANGUAGES,
  SpokenLanguageSchema,
} from "@vinxa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { openDatabase } from "../db/connection.js";
import { createMeetingRepository } from "../db/repository.js";
import { parseEnv, type ServerEnv } from "../env.js";
import { generateMeetingPdfBuffer, PdfUnsupportedLanguageError } from "../export/pdf.js";
import { buildChunkPrompts, buildMergePrompts, buildTranscriptPrompts } from "../notes/prompts.js";
import { buildDeepgramRefinementUrl } from "../providers/deepgram-refinement.js";
import { buildDeepgramListenUrl } from "../providers/deepgram-stt.js";
import type { LlmProvider } from "../providers/llm.js";

const tempDirs: string[] = [];

function createTempHarness(overrides: Record<string, string> = {}): {
  dbPath: string;
  audioDir: string;
  env: ServerEnv;
} {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinxa-lang-test-"));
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

async function waitForMeetingDone(
  app: Awaited<ReturnType<typeof buildApp>>,
  meetingId: string,
  expectedNotesLanguage?: string,
) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const res = await app.inject({ method: "GET", url: `/api/meetings/${meetingId}` });
    const body = res.json() as {
      status: string;
      summary: string | null;
      notesLanguage: string;
      lastNotesError: string | null;
      decisions: Array<{ text: string }>;
    };
    if (
      body.status === "done" &&
      (expectedNotesLanguage === undefined || body.notesLanguage === expectedNotesLanguage)
    ) {
      return body;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for meeting ${meetingId} to finish`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Stage 3 spoken language modes and notes languages", () => {
  it("validates fixed spoken and notes language enums and maps provider params cleanly", () => {
    expect(SPOKEN_LANGUAGES).toEqual(["en", "hi", "multi"]);
    expect(NOTES_LANGUAGES).toEqual([
      "en",
      "hi",
      "hi-latn",
      "es",
      "fr",
      "de",
      "pt",
      "ja",
      "ko",
      "ar",
      "bn",
      "ta",
      "te",
    ]);

    expect(SpokenLanguageSchema.safeParse("en").success).toBe(true);
    expect(SpokenLanguageSchema.safeParse("hi").success).toBe(true);
    expect(SpokenLanguageSchema.safeParse("multi").success).toBe(true);
    expect(SpokenLanguageSchema.safeParse("hinglish").success).toBe(false);
    expect(SpokenLanguageSchema.safeParse("es").success).toBe(false);

    expect(NotesLanguageSchema.safeParse("hi-latn").success).toBe(true);
    expect(NotesLanguageSchema.safeParse("zz").success).toBe(false);

    expect(mapSpokenLanguageToProviderParams("en", "deepgram")).toEqual({
      model: "nova-3",
      language: "en",
    });
    expect(mapSpokenLanguageToProviderParams("hi", "deepgram")).toEqual({
      model: "nova-3",
      language: "hi",
    });
    expect(mapSpokenLanguageToProviderParams("multi", "deepgram")).toEqual({
      model: "nova-3",
      language: "multi",
    });
    expect(mapSpokenLanguageToProviderParams("multi", "mock")).toEqual({
      model: "mock",
      language: "multi",
    });
    expect(() => mapSpokenLanguageToProviderParams("en", "unknown-stt")).toThrow();

    // Streaming and pre-recorded builders consume the same mapped model + language params.
    const streamUrl = new URL(buildDeepgramListenUrl({ language: "multi" }));
    expect(streamUrl.searchParams.get("model")).toBe("nova-3");
    expect(streamUrl.searchParams.get("language")).toBe("multi");

    const refineUrl = new URL(buildDeepgramRefinementUrl({ language: "hi" }));
    expect(refineUrl.searchParams.get("model")).toBe("nova-3");
    expect(refineUrl.searchParams.get("language")).toBe("hi");
  });

  it("rejects unsupported or disabled spoken language modes with HTTP 400 and exposes availability in GET /api/languages", async () => {
    const { env } = createTempHarness();
    const app = await buildApp(env, {
      disabledSpokenLanguages: {
        multi: "Provider rejected language=multi in verification check (HTTP 400)",
      },
    });

    try {
      const langRes = await app.inject({ method: "GET", url: "/api/languages" });
      expect(langRes.statusCode).toBe(200);
      const langBody = langRes.json() as {
        spokenLanguages: Array<{ code: string; label: string; enabled: boolean; reason?: string }>;
        notesLanguages: Array<{ code: string; label: string; pdfSupported: boolean }>;
      };
      expect(langBody.spokenLanguages.find((m) => m.code === "en")).toMatchObject({
        label: "English",
        enabled: true,
      });
      expect(langBody.spokenLanguages.find((m) => m.code === "multi")).toMatchObject({
        label: "Hindi + English (mixed)",
        enabled: false,
        reason: "Provider rejected language=multi in verification check (HTTP 400)",
      });
      expect(langBody.notesLanguages).toHaveLength(13);

      // Invalid enum value -> 400
      const invalidRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic", language: "hinglish" },
      });
      expect(invalidRes.statusCode).toBe(400);

      // Disabled mode -> 400
      const disabledRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic", language: "multi" },
      });
      expect(disabledRes.statusCode).toBe(400);

      // Enabled mode -> 201
      const validRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic", language: "hi", notesLanguage: "hi-latn" },
      });
      expect(validRes.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });

  it("injects constant language description and name/quote preservation rule into notes prompts", () => {
    const hinglish = buildTranscriptPrompts(
      "[00:00] Speaker 1: Let's ship Friday, Priya.",
      "hi-latn",
    );
    expect(hinglish.system).toContain(
      "Hindi written in Latin letters mixed naturally with English words",
    );
    expect(hinglish.system).toContain(
      'Keep every person\'s name (including action item "owner" values) exactly as spoken in the transcript, and do not translate quotes.',
    );

    const hindiChunk = buildChunkPrompts("[00:00] Speaker 1: टेस्ट", 0, 2, "hi");
    expect(hindiChunk.system).toContain("Hindi (Devanagari script)");
    expect(hindiChunk.system).toContain("do not translate quotes");

    const frenchMerge = buildMergePrompts(
      [{ title: "T", summary: "S", decisions: [], actionItems: [] }],
      "fr",
    );
    expect(frenchMerge.system).toContain("French");
    expect(frenchMerge.system).toContain("do not translate quotes");
  });

  it("regenerates notes in another notesLanguage on success, blocks pending refinement, and preserves old notesLanguage on failure", async () => {
    const { dbPath, audioDir, env } = createTempHarness();
    const seenSystems: string[] = [];
    let shouldFail = false;

    const fakeLlm: LlmProvider = {
      name: "gemini",
      async generateJson(req) {
        seenSystems.push(req.system);
        if (shouldFail) {
          throw new Error("Simulated LLM failure");
        }
        if (
          req.system.includes("Hindi written in Latin letters mixed naturally with English words")
        ) {
          return {
            title: "Release sync Hinglish summary",
            summary: "Team ne decide kiya ki launch Friday ko hoga aur Priya checks karegi.",
            decisions: ["Launch Friday ko lock rahega."],
            actionItems: [{ text: "Export test complete karna", owner: "Priya" }],
          };
        }
        return {
          title: "Release Sync",
          summary: "Team locked Friday launch and assigned checks to Priya.",
          decisions: ["Keep Friday launch date."],
          actionItems: [{ text: "Finish export checks", owner: "Priya" }],
        };
      },
    };

    const app = await buildApp(env, {
      createLlmProvider: () => fakeLlm,
    });

    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });
    const meeting = repo.createMeeting({
      source: "mic",
      language: "multi",
      notesLanguage: "en",
      title: "Original Sync",
    });
    repo.insertSegment({
      meetingId: meeting.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 2000,
      text: "Priya, let's lock Friday launch.",
    });
    repo.finalizeMeeting(meeting.id, {
      endedAt: new Date().toISOString(),
      durationMs: 2000,
      status: "done",
      speakerRefinement: "done",
    });
    repo.setNotes(meeting.id, {
      title: "Initial English Title",
      summary: "Initial English summary.",
      decisions: ["Initial decision."],
      actionItems: [{ text: "Initial task", owner: "Priya" }],
      status: "done",
      notesLanguage: "en",
    });
    db.close();

    try {
      // Invalid notesLanguage -> 400
      const badLang = await app.inject({
        method: "POST",
        url: `/api/meetings/${meeting.id}/regenerate`,
        payload: { notesLanguage: "xx" },
      });
      expect(badLang.statusCode).toBe(400);

      // Regenerate in Hinglish (hi-latn) -> 202, persists new notesLanguage only after completion
      const regenOk = await app.inject({
        method: "POST",
        url: `/api/meetings/${meeting.id}/regenerate`,
        payload: { notesLanguage: "hi-latn" },
      });
      expect(regenOk.statusCode).toBe(202);

      const updated = await waitForMeetingDone(app, meeting.id, "hi-latn");
      expect(updated.summary).toContain("Priya");
      expect(seenSystems.at(-1)).toContain(
        "Hindi written in Latin letters mixed naturally with English words",
      );

      // Export Markdown shows spoken mode label + Notes language line with English headings
      const mdRes = await app.inject({
        method: "GET",
        url: `/api/meetings/${meeting.id}/export.md`,
      });
      expect(mdRes.statusCode).toBe(200);
      expect(mdRes.body).toContain("- **Language:** Hindi + English (mixed)");
      expect(mdRes.body).toContain("- **Notes language:** Hinglish (Roman script)");
      expect(mdRes.body).toContain("## Summary");
      expect(mdRes.body).toContain("## Decisions");
      expect(mdRes.body).toContain("## Action items");
      expect(mdRes.body).toContain("## Transcript");

      // Regenerate failure in Spanish keeps Hinglish notes & notesLanguage intact
      shouldFail = true;
      const regenFail = await app.inject({
        method: "POST",
        url: `/api/meetings/${meeting.id}/regenerate`,
        payload: { notesLanguage: "es" },
      });
      expect(regenFail.statusCode).toBe(202);

      const deadline = Date.now() + 5000;
      let failedDetail: {
        status: string;
        notesLanguage: string;
        summary: string | null;
        lastNotesError: string | null;
      } | null = null;
      while (Date.now() < deadline) {
        const res = await app.inject({ method: "GET", url: `/api/meetings/${meeting.id}` });
        const body = res.json() as typeof failedDetail;
        if (body?.status === "done" && body.lastNotesError !== null) {
          failedDetail = body;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(failedDetail?.notesLanguage).toBe("hi-latn");
      expect(failedDetail?.summary).toContain("Team ne decide kiya");
      expect(failedDetail?.lastNotesError).toBe("Error");

      // Do not allow regenerate while speaker_refinement is pending -> 409
      const db2 = openDatabase(dbPath);
      const repo2 = createMeetingRepository(db2, { audioDir });
      const pendingMeeting = repo2.createMeeting({ source: "mic", language: "hi" });
      repo2.insertSegment({
        meetingId: pendingMeeting.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 1000,
        text: "Testing pending refinement lock",
      });
      repo2.finalizeMeeting(pendingMeeting.id, {
        endedAt: new Date().toISOString(),
        durationMs: 1000,
        status: "done",
        speakerRefinement: "pending",
      });
      db2.close();

      const blockedRes = await app.inject({
        method: "POST",
        url: `/api/meetings/${pendingMeeting.id}/regenerate`,
        payload: { notesLanguage: "hi" },
      });
      expect(blockedRes.statusCode).toBe(409);
    } finally {
      await app.close();
    }
  });

  it("handles PDF font script coverage honestly: supports Devanagari+Latin mixed and rejects unsupported script languages cleanly", async () => {
    const { dbPath, audioDir, env } = createTempHarness();
    const app = await buildApp(env);

    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });

    const mixedHindi = repo.createMeeting({
      source: "mic",
      language: "multi",
      notesLanguage: "hi",
      title: "रिलीज़ Review 2026",
    });
    repo.insertSegment({
      meetingId: mixedHindi.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 2000,
      text: "आज sprint review है with English words.",
    });
    repo.finalizeMeeting(mixedHindi.id, {
      endedAt: new Date().toISOString(),
      durationMs: 2000,
      status: "done",
    });
    repo.setNotes(mixedHindi.id, {
      title: "रिलीज़ Review 2026",
      summary: "टीम ने release checklist को approve किया.",
      decisions: ["शुक्रवार deploy तय हुआ."],
      actionItems: [{ text: "QA verify करना" }],
      status: "done",
      notesLanguage: "hi",
    });

    const japaneseMeeting = repo.createMeeting({
      source: "mic",
      language: "en",
      notesLanguage: "ja",
      title: "Japanese Summary Sync",
    });
    repo.insertSegment({
      meetingId: japaneseMeeting.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 2000,
      text: "We decided to launch Friday.",
    });
    repo.finalizeMeeting(japaneseMeeting.id, {
      endedAt: new Date().toISOString(),
      durationMs: 2000,
      status: "done",
    });
    repo.setNotes(japaneseMeeting.id, {
      title: "金曜日のリリース会議",
      summary: "金曜日にリリースすることを決定しました。",
      decisions: ["テストを完了する"],
      actionItems: [],
      status: "done",
      notesLanguage: "ja",
    });
    db.close();

    try {
      for (const code of ["ja", "ko", "ar", "bn", "ta", "te"] as const) {
        expect(isPdfNotesLanguageSupported(code)).toBe(false);
      }
      for (const code of ["en", "hi", "hi-latn", "es", "fr", "de", "pt"] as const) {
        expect(isPdfNotesLanguageSupported(code)).toBe(true);
      }

      // Mixed Devanagari + Latin PDF succeeds and renders both scripts + Notes language metadata
      const rendered: string[] = [];
      const dbRead = openDatabase(dbPath);
      const repoRead = createMeetingRepository(dbRead, { audioDir });
      const mixedDetail = repoRead.getMeeting(mixedHindi.id)!;
      const jaDetail = repoRead.getMeeting(japaneseMeeting.id)!;
      dbRead.close();

      const pdfBuf = await generateMeetingPdfBuffer(mixedDetail, {
        onRenderText: (t) => rendered.push(t),
      });
      expect(pdfBuf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
      expect(rendered.join(" ")).toContain("Notes language: Hindi");
      expect(rendered.join(" ")).toContain("sprint review");
      expect(rendered.join(" ")).toContain("रिलीज़");

      await expect(generateMeetingPdfBuffer(jaDetail)).rejects.toBeInstanceOf(
        PdfUnsupportedLanguageError,
      );

      // HTTP endpoint rejects unsupported PDF script cleanly with 400 while MD + GET stay 200
      const pdfJaRes = await app.inject({
        method: "GET",
        url: `/api/meetings/${japaneseMeeting.id}/export.pdf`,
      });
      expect(pdfJaRes.statusCode).toBe(400);
      expect((pdfJaRes.json() as { error: string; message: string }).error).toBe(
        "pdf_language_unsupported",
      );

      const mdJaRes = await app.inject({
        method: "GET",
        url: `/api/meetings/${japaneseMeeting.id}/export.md`,
      });
      expect(mdJaRes.statusCode).toBe(200);
      expect(mdJaRes.body).toContain("- **Notes language:** Japanese");
      expect(mdJaRes.body).toContain("金曜日にリリースすることを決定しました");

      const detailJaRes = await app.inject({
        method: "GET",
        url: `/api/meetings/${japaneseMeeting.id}`,
      });
      expect(detailJaRes.statusCode).toBe(200);

      // Also check Markdown works cleanly directly from shared builder for Hindi/Hinglish
      const builtMd = buildMeetingMarkdown(mixedDetail);
      expect(builtMd).toContain("- **Notes language:** Hindi");
    } finally {
      await app.close();
    }
  });

  it("answers Devanagari Hindi Ask queries when transcript contains matching Hindi segments", async () => {
    const { dbPath, audioDir, env } = createTempHarness();
    const app = await buildApp(env);

    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });
    const m = repo.createMeeting({ source: "mic", language: "hi", title: "रिलीज़ योजना" });
    repo.insertSegment({
      meetingId: m.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 3000,
      text: "अर्जुन ने कहा कि रिलीज़ शुक्रवार को होगी।",
    });
    repo.finalizeMeeting(m.id, {
      endedAt: new Date().toISOString(),
      durationMs: 3000,
      status: "done",
    });
    repo.setNotes(m.id, {
      title: "रिलीज़ योजना",
      summary: "शुक्रवार रिलीज़ की पुष्टि।",
      decisions: [],
      actionItems: [],
    });
    db.close();

    try {
      const askRes = await app.inject({
        method: "POST",
        url: "/api/ask",
        payload: { question: "रिलीज़ कब होगी" },
      });
      expect(askRes.statusCode).toBe(200);
      const body = askRes.json() as { found: boolean; sources: Array<{ text: string }> };
      expect(body.found).toBe(true);
      expect(body.sources[0]?.text).toContain("शुक्रवार");
    } finally {
      await app.close();
    }
  });
});
