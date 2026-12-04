import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MeetingDetail } from "@vinxa/shared";
import PDFDocument from "pdfkit";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { openDatabase } from "../db/connection.js";
import { createMeetingRepository } from "../db/repository.js";
import { parseEnv, type ServerEnv } from "../env.js";
import { generateMeetingPdfBuffer, getPdfFontPaths, splitTextByScriptRuns } from "../export/pdf.js";

const tempDirs: string[] = [];

function createHarness(): { dbPath: string; audioDir: string; env: ServerEnv } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinxa-export-test-"));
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

function makeMeetingDetail(overrides: Partial<MeetingDetail> = {}): MeetingDetail {
  return {
    id: "export-test-id",
    title: "Release Planning Sync",
    status: "done",
    source: "both",
    isDemo: false,
    language: "en",
    consentAt: "2026-12-03T10:00:00.000Z",
    startedAt: "2026-12-03T10:00:05.000Z",
    endedAt: "2026-12-03T10:02:05.000Z",
    durationMs: 120_000,
    summary: "Discussed Q4 shipping dates and assigned verification tasks.",
    lastNotesError: null,
    speakerRefinement: null,
    translationStatus: null,
    notesLanguage: "en",
    shareToken: null,
    audioPath: null,
    createdAt: "2026-12-03T10:00:00.000Z",
    segments: [
      {
        id: "seg-0",
        meetingId: "export-test-id",
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 3000,
        text: "Welcome everyone to the call.",
        textEn: null,
      },
    ],
    decisions: [{ id: "dec-0", meetingId: "export-test-id", text: "Freeze schema today." }],
    actionItems: [
      {
        id: "act-0",
        meetingId: "export-test-id",
        text: "Run export checks",
        owner: "Priya",
        due: null,
      },
    ],
    speakerNames: { "Speaker 1": "Priya" },
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Bundled OFL PDF fonts & script runs", () => {
  it("resolves all four OFL font files plus OFL.txt from REPO_ROOT and loads them into PDFKit", () => {
    const fonts = getPdfFontPaths();
    for (const filePath of Object.values(fonts)) {
      expect(fs.existsSync(filePath)).toBe(true);
      expect(fs.statSync(filePath).size).toBeGreaterThan(1000);
    }

    const doc = new PDFDocument();
    expect(() => {
      doc.registerFont("NotoSans", fonts.latinRegular);
      doc.registerFont("NotoSansBold", fonts.latinBold);
      doc.registerFont("NotoSansDevanagari", fonts.devanagariRegular);
      doc.registerFont("NotoSansDevanagariBold", fonts.devanagariBold);
    }).not.toThrow();
    doc.end();
  });

  it("keeps spaces, digits, punctuation, ZWNJ, and ZWJ attached inside Devanagari conjunct runs", () => {
    const sample = "क्ष, ज्ञ, श्री 2026 क्\u200Dष क्\u200Cष — English check";
    const runs = splitTextByScriptRuns(sample, true);

    expect(runs[0]?.script).toBe("devanagari");
    expect(runs[0]?.text).toContain("क्ष, ज्ञ, श्री 2026");
    expect(runs[0]?.text).toContain("क्\u200Dष");
    expect(runs[0]?.text).toContain("क्\u200Cष");
    expect(runs[1]?.script).toBe("latin");
    expect(runs[1]?.text).toContain("English check");
  });
});

describe("GET /api/meetings/:id/export.md and export.pdf", () => {
  it("exports Markdown in order with speaker names, filename sanitization, headers, CORS exposure, and injection neutralization", async () => {
    const { dbPath, audioDir, env } = createHarness();
    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });

    const doneMeeting = repo.createMeeting({
      source: "both",
      language: "en",
      title: '"Q4 / \\ Review" 🚀 हिंदी',
    });
    repo.insertSegment({
      meetingId: doneMeeting.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 5_000,
      endMs: 9_000,
      text: "\n# Heading [x](javascript:alert(1)) ![img](http://a/b.png) <img src=x onerror=alert(1)> | pipe",
    });
    repo.updateMeeting(doneMeeting.id, { speakerNames: { "Speaker 1": "Priya" } });
    repo.setNotes(doneMeeting.id, {
      title: '"Q4 / \\ Review" 🚀 हिंदी',
      summary: "Summary line.\n# Forged heading",
      decisions: ["Use OFL fonts."],
      actionItems: [{ text: "Test Chrome export", owner: "Priya" }],
    });
    db.close();

    const app = await buildApp(env);
    try {
      const res = await app.inject({
        method: "GET",
        url: `/api/meetings/${doneMeeting.id}/export.md`,
        headers: { origin: "http://localhost:3000" },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("text/markdown; charset=utf-8");
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(String(res.headers["access-control-expose-headers"])).toContain("Content-Disposition");

      const disposition = String(res.headers["content-disposition"]);
      expect(disposition).toMatch(/^attachment; filename="Q4-Review\.md"; filename\*=UTF-8''/);
      expect(disposition).not.toContain("\n");

      const body = res.body;
      expect(body.indexOf("## Summary")).toBeLessThan(body.indexOf("## Decisions"));
      expect(body.indexOf("## Decisions")).toBeLessThan(body.indexOf("## Action items"));
      expect(body.indexOf("## Action items")).toBeLessThan(body.indexOf("## Transcript"));

      expect(body).toContain("- [ ] Test Chrome export (Priya)");
      expect(body).toContain("**[00:05] Priya:** \\# Heading \\[x\\](javascript:alert(1))");
      expect(body).toContain("\\<img src=x onerror=alert(1)\\>");
      expect(body).not.toContain("\n# Heading");
      expect(body).not.toContain("\n# Forged heading");
      expect(body).not.toMatch(/(?<!\\)<img /);
      expect(body).not.toContain("![img]");
    } finally {
      await app.close();
      db.close();
    }
  });

  it("enforces 404, 409 for recording/finalizing, and notes_failed transcript-only export on both endpoints", async () => {
    const { dbPath, audioDir, env } = createHarness();
    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });

    const failedMeeting = repo.createMeeting({
      source: "mic",
      language: "en",
      title: "Failed Notes Meeting",
    });
    repo.insertSegment({
      meetingId: failedMeeting.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 2000,
      text: "Transcript survives notes failure.",
    });
    repo.setStatus(failedMeeting.id, "notes_failed");

    const app = await buildApp(env, { db });
    try {
      // Create active finalizing meeting after startup so startup recovery doesn't finalize it first.
      const finalizingMeeting = repo.createMeeting({ source: "mic", language: "en" });
      repo.setStatus(finalizingMeeting.id, "finalizing");
      // Missing -> 404
      expect(
        (await app.inject({ method: "GET", url: "/api/meetings/missing/export.md" })).statusCode,
      ).toBe(404);
      expect(
        (await app.inject({ method: "GET", url: "/api/meetings/missing/export.pdf" })).statusCode,
      ).toBe(404);

      // Active recording -> 409
      const liveCreate = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic" },
      });
      const { id: recordingId } = liveCreate.json() as { id: string };
      expect(
        (await app.inject({ method: "GET", url: `/api/meetings/${recordingId}/export.md` }))
          .statusCode,
      ).toBe(409);
      expect(
        (await app.inject({ method: "GET", url: `/api/meetings/${recordingId}/export.pdf` }))
          .statusCode,
      ).toBe(409);

      // Finalizing -> 409
      expect(
        (
          await app.inject({
            method: "GET",
            url: `/api/meetings/${finalizingMeeting.id}/export.md`,
          })
        ).statusCode,
      ).toBe(409);
      expect(
        (
          await app.inject({
            method: "GET",
            url: `/api/meetings/${finalizingMeeting.id}/export.pdf`,
          })
        ).statusCode,
      ).toBe(409);

      // notes_failed -> 200 with "Notes unavailable" + transcript
      const mdFailed = await app.inject({
        method: "GET",
        url: `/api/meetings/${failedMeeting.id}/export.md`,
      });
      expect(mdFailed.statusCode).toBe(200);
      expect(mdFailed.body).toContain("Notes unavailable.");
      expect(mdFailed.body).toContain("Transcript survives notes failure.");

      const pdfFailed = await app.inject({
        method: "GET",
        url: `/api/meetings/${failedMeeting.id}/export.pdf`,
      });
      expect(pdfFailed.statusCode).toBe(200);
      expect(pdfFailed.rawPayload.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    } finally {
      await app.close();
      db.close();
    }
  });

  it("renders Devanagari conjuncts (क्ष, ज्ञ, श्री) and embeds NotoSansDevanagari in generated PDFs", async () => {
    const meeting = makeMeetingDetail({
      title: "हिंदी समीक्षा — क्ष ज्ञ श्री",
      summary: "मुख्य निर्णय: क्ष, ज्ञ और श्री शब्दों का सही प्रतिपादन। 🚀",
      segments: [
        {
          id: "hindi-1",
          meetingId: "export-test-id",
          idx: 0,
          speaker: "Speaker 1",
          startMs: 0,
          endMs: 4000,
          text: "नमस्ते टीम, आज क्ष, ज्ञ, श्री और क्\u200Dष की जाँच कर रहे हैं।",
        },
      ],
    });

    const renderedRuns: Array<{ text: string; script: string }> = [];
    const pdf = await generateMeetingPdfBuffer(meeting, {
      onRenderText: (text, script) => {
        renderedRuns.push({ text, script });
      },
    });

    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    const pdfText = pdf.toString("latin1");
    expect(pdfText).toContain("NotoSansDevanagari");
    expect(pdfText).toContain("NotoSans");
    expect(
      renderedRuns.some((r) => r.script === "devanagari" && r.text.includes("क्ष, ज्ञ, श्री")),
    ).toBe(true);
  });

  it("handles 320+ transcript segments across multiple pages without dropping the final segment and writes metadata/footers", async () => {
    const segments = Array.from({ length: 320 }, (_, i) => ({
      id: `seg-${i}`,
      meetingId: "long-pdf-id",
      idx: i,
      speaker: i % 2 === 0 ? "Speaker 1" : "Speaker 2",
      startMs: i * 1000,
      endMs: (i + 1) * 1000,
      text: `Transcript item ${i}: checking multi-page wrapping and no-drop guarantee.`,
    }));

    const meeting = makeMeetingDetail({
      id: "long-pdf-id",
      title: "Marathon Transcript Export\nSingle Line",
      segments,
    });

    const renderedTexts: string[] = [];
    const footers: Array<{ page: number; total: number }> = [];
    const missingFontWarnings: Array<{ meetingId: string; errorClass: string }> = [];

    const pdf = await generateMeetingPdfBuffer(meeting, {
      compress: false,
      onRenderText: (text) => {
        renderedTexts.push(text);
      },
      onPageFooter: (page, total) => {
        footers.push({ page, total });
      },
    });

    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(pdf.byteLength).toBeGreaterThan(20_000);

    const pageMatches = pdf.toString("latin1").match(/\/Type\s*\/Page(?![s\w])/g) ?? [];
    expect(pageMatches.length).toBeGreaterThan(5);
    expect(footers).toHaveLength(pageMatches.length);
    expect(footers[0]).toEqual({ page: 1, total: pageMatches.length });
    expect(footers.at(-1)).toEqual({ page: pageMatches.length, total: pageMatches.length });

    const renderedAll = renderedTexts.join("\n");
    expect(renderedAll).toContain("Transcript item 319: checking multi-page wrapping");

    // Verify Helvetica uncompressed stream path + metadata + warning-only fallback when fontDir is missing
    const fallbackFooters: Array<{ page: number; total: number }> = [];
    const fallbackPdf = await generateMeetingPdfBuffer(
      makeMeetingDetail({
        id: "fallback-id",
        title: "Fallback Metadata Title",
        segments: [
          {
            id: "fb-1",
            meetingId: "fallback-id",
            idx: 0,
            speaker: "Speaker 1",
            startMs: 0,
            endMs: 1000,
            text: "Fallback body 🚀 हिंदी",
          },
        ],
      }),
      {
        fontDir: path.join(os.tmpdir(), "nonexistent-vinxa-fonts-dir"),
        compress: false,
        onPageFooter: (page, total) => {
          fallbackFooters.push({ page, total });
        },
        logger: {
          warn(obj) {
            missingFontWarnings.push({
              meetingId: String(obj.meetingId),
              errorClass: String(obj.errorClass),
            });
          },
        },
      },
    );

    const fallbackRaw = fallbackPdf.toString("latin1");
    expect(fallbackPdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    expect(fallbackRaw).toContain("Vinxa Live");
    expect(fallbackRaw).toContain("Fallback Metadata Title");
    expect(fallbackFooters).toEqual([{ page: 1, total: 1 }]);
    // Uncompressed Helvetica TJ hex encodes unsupported glyphs (emoji + Hindi) as "?" (0x3f).
    expect(fallbackRaw).toContain("3f203f3f3f3f3f");
    expect(missingFontWarnings).toEqual([{ meetingId: "fallback-id", errorClass: "Error" }]);
  });

  it("renders demo PDF banner with Simulated source and maps speaker display names onto action item owners", async () => {
    const renderedTexts: string[] = [];
    const demoMeeting = makeMeetingDetail({
      source: "mic",
      isDemo: true,
      speakerNames: { "Speaker 1": "Priya" },
      actionItems: [
        {
          id: "act-demo-1",
          meetingId: "export-test-id",
          text: "Review launch checklist",
          owner: "Speaker 1",
          due: null,
        },
      ],
    });

    const pdf = await generateMeetingPdfBuffer(demoMeeting, {
      compress: false,
      onRenderText: (text) => {
        renderedTexts.push(text);
      },
    });
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");

    const combined = renderedTexts.join("\n");
    expect(combined).toContain("Demo recording (simulated conversation)");
    expect(combined).toContain("Source: Simulated");
    expect(combined).not.toContain("Microphone");
    expect(combined).not.toContain("Browser tab");
    expect(combined).toContain("[ ] Review launch checklist (Priya)");
  });
});
