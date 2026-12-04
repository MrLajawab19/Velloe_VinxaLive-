import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildMeetingMarkdown,
  formatDurationHuman,
  formatMeetingSourceDisplay,
  formatTranscriptLine,
  formatTranscriptLineParts,
  neutralizeMarkdownText,
  parseContentDispositionFilename,
  sanitizeExportFilename,
  UNKNOWN_PARTIAL_SPEAKER_LABEL,
} from "../export.js";
import {
  sanitizeSingleLineInput,
  UpdateMeetingBodySchema,
  type MeetingDetail,
} from "../meeting.js";

function makeSampleMeeting(overrides: Partial<MeetingDetail> = {}): MeetingDetail {
  return {
    id: "m-1",
    title: "Weekly Product Sync",
    status: "done",
    source: "both",
    isDemo: false,
    language: "en",
    consentAt: "2026-12-03T10:00:00.000Z",
    startedAt: "2026-12-03T10:00:05.000Z",
    endedAt: "2026-12-03T10:05:10.000Z",
    durationMs: 305_000,
    summary: "Reviewed milestones and assigned launch checks.",
    lastNotesError: null,
    speakerRefinement: null,
    translationStatus: null,
    notesLanguage: "en",
    shareToken: null,
    audioPath: null,
    createdAt: "2026-12-03T10:00:00.000Z",
    segments: [
      {
        id: "seg-1",
        meetingId: "m-1",
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 4000,
        text: "Welcome everyone to the sync.",
        textEn: null,
      },
      {
        id: "seg-2",
        meetingId: "m-1",
        idx: 1,
        speaker: "Speaker 2",
        startMs: 65_000,
        endMs: 70_000,
        text: "Release checklist is ready.",
        textEn: null,
      },
    ],
    decisions: [{ id: "d-1", meetingId: "m-1", text: "Ship Friday morning." }],
    actionItems: [
      { id: "a-1", meetingId: "m-1", text: "Verify smoke tests", owner: "Priya", due: null },
      { id: "a-2", meetingId: "m-1", text: "Update docs", owner: null, due: null },
    ],
    speakerNames: { "Speaker 1": "Priya" },
    ...overrides,
  };
}

describe("Export helpers", () => {
  it("formats durations cleanly", () => {
    expect(formatDurationHuman(null)).toBe("0s");
    expect(formatDurationHuman(0)).toBe("0s");
    expect(formatDurationHuman(42_000)).toBe("42s");
    expect(formatDurationHuman(125_000)).toBe("2m 05s");
    expect(formatDurationHuman(3_665_000)).toBe("1h 01m 05s");
  });

  it("sanitizes filenames across quotes, path separators, Windows chars, emoji, Hindi, and excessive length", () => {
    const dirty = '  "Q4 / \\ Plan": <Launch>? *| 🚀 हिंदी समीक्षा \u0007\n  ';
    const result = sanitizeExportFilename(dirty, "md");

    expect(result.asciiFilename).toMatch(/^[A-Za-z0-9._-]+\.md$/);
    expect(result.asciiFilename).not.toContain("/");
    expect(result.asciiFilename).not.toContain("\\");
    expect(result.asciiFilename).not.toContain('"');
    expect(result.utf8Filename).toContain("हिंदी");
    expect(result.utf8Filename).toContain("🚀");
    expect(result.utf8Filename).not.toContain("\u0007");
    expect(result.utf8Filename).not.toMatch(/[/\\<>:"|?*]/);
    expect(result.contentDisposition).toContain(`attachment; filename="${result.asciiFilename}"`);
    expect(result.contentDisposition).toContain("filename*=UTF-8''");

    const parsed = parseContentDispositionFilename(result.contentDisposition, "fallback.md");
    expect(parsed).toBe(result.utf8Filename);

    const empty = sanitizeExportFilename('///\\..::""??', "pdf");
    expect(empty.asciiFilename).toBe("meeting-notes.pdf");
    expect(empty.utf8Filename).toBe("meeting-notes.pdf");

    const reserved = sanitizeExportFilename("CON", "md");
    expect(reserved.asciiFilename).toBe("CON-notes.md");

    const longTitle = "🚀".repeat(120);
    const capped = sanitizeExportFilename(longTitle, "pdf");
    expect(Array.from(capped.utf8Filename).length).toBeLessThanOrEqual(84);
  });

  it("neutralizes Markdown blocks, links, images, HTML, backticks, and pipes", () => {
    expect(neutralizeMarkdownText("\n# Heading")).toBe("\\# Heading");
    expect(neutralizeMarkdownText("- bullet")).toBe("\\- bullet");
    expect(neutralizeMarkdownText("+ bullet")).toBe("\\+ bullet");
    expect(neutralizeMarkdownText("1. ordered")).toBe("1\\. ordered");
    expect(neutralizeMarkdownText("[x](javascript:alert(1))")).toBe("\\[x\\](javascript:alert(1))");
    expect(neutralizeMarkdownText("![img](http://a/b.png)")).toBe("\\!\\[img\\](http://a/b.png)");
    expect(neutralizeMarkdownText("<img src=x onerror=alert(1)>")).toBe(
      "\\<img src=x onerror=alert(1)\\>",
    );
    expect(neutralizeMarkdownText("a | b | c\n`code` ~tilde~ _em_ *b* \\slash")).toBe(
      "a \\| b \\| c \\`code\\` \\~tilde\\~ \\_em\\_ \\*b\\* \\\\slash",
    );
  });

  it("builds Markdown export in required section order with speaker display names and neutralized content", () => {
    const meeting = makeSampleMeeting({
      title: "Line 1\n# Injected Heading",
      segments: [
        {
          id: "s1",
          meetingId: "m-1",
          idx: 0,
          speaker: "Speaker 1",
          startMs: 5_000,
          endMs: 9_000,
          text: "\n# Heading [x](javascript:alert(1)) ![img](http://a/b.png) <img src=x onerror=alert(1)> | col",
        },
      ],
    });

    const md = buildMeetingMarkdown(meeting);
    const lines = md.split("\n");

    expect(lines[0]).toBe("# Line 1 # Injected Heading");
    expect(md).toContain("- **Language:** English");
    expect(md).toContain("- **Notes language:** English");
    expect(md.indexOf("## Summary")).toBeLessThan(md.indexOf("## Decisions"));
    expect(md.indexOf("## Decisions")).toBeLessThan(md.indexOf("## Action items"));
    expect(md.indexOf("## Action items")).toBeLessThan(md.indexOf("## Transcript"));

    expect(md).toContain("- [ ] Verify smoke tests (Priya)");
    expect(md).toContain("- [ ] Update docs (Unassigned)");
    expect(md).toContain("**[00:05] Priya:** \\# Heading \\[x\\](javascript:alert(1))");
    expect(md).not.toContain("\n# Heading");
    expect(md).not.toContain("\n# Injected Heading");
    expect(md).not.toMatch(/(?<!\\)<img /);
    expect(md).not.toContain("![img]");
  });

  it("outputs Notes unavailable for notes_failed status while preserving full transcript", () => {
    const failedMeeting = makeSampleMeeting({
      status: "notes_failed",
      summary: null,
      decisions: [],
      actionItems: [],
    });

    const md = buildMeetingMarkdown(failedMeeting);
    expect(md).toContain("## Summary\n\nNotes unavailable.");
    expect(md).toContain("## Decisions\n\nNotes unavailable.");
    expect(md).toContain("## Action items\n\nNotes unavailable.");
    expect(md).toContain("**[00:00] Priya:** Welcome everyone to the sync.");
    expect(md).toContain("**[01:05] Speaker 2:** Release checklist is ready.");
  });

  it("marks demo meetings clearly and never shows Microphone, Browser tab, or Mic + Tab", () => {
    const demoMeeting = makeSampleMeeting({
      source: "mic",
      isDemo: true,
    });

    expect(formatMeetingSourceDisplay("mic", true)).toBe("Simulated");
    expect(formatMeetingSourceDisplay("tab", true)).toBe("Simulated");
    expect(formatMeetingSourceDisplay("both", true)).toBe("Simulated");

    const md = buildMeetingMarkdown(demoMeeting);
    expect(md.startsWith("Demo recording (simulated conversation)\n")).toBe(true);
    expect(md).toContain("- **Source:** Simulated");
    expect(md).not.toContain("Microphone");
    expect(md).not.toContain("Browser tab");
    expect(md).not.toContain("Mic + Tab");
  });

  it("maps Speaker N action item owners and neutralizes Markdown/HTML in speaker display names", () => {
    const meeting = makeSampleMeeting({
      speakerNames: {
        "Speaker 1": "*Alice* <script>alert(1)</script> [lead]",
      },
      actionItems: [
        { id: "a-1", meetingId: "m-1", text: "Deploy release", owner: "Speaker 1", due: null },
      ],
    });

    const md = buildMeetingMarkdown(meeting);
    expect(md).toContain(
      "- [ ] Deploy release (\\*Alice\\* \\<script\\>alert(1)\\</script\\> \\[lead\\])",
    );
    expect(md).toContain("**[00:00] \\*Alice\\* \\<script\\>alert(1)\\</script\\> \\[lead\\]:**");
    expect(md).not.toContain("<script>");
  });

  it("strips control chars, Bidi overrides, BOM/ZWSP, and stray ZWNJ/ZWJ while keeping Devanagari joiners", () => {
    expect(sanitizeSingleLineInput("  Alice\u202E\u2066\uFEFF\u200B\u0007\u200D  ")).toBe("Alice");
    expect(sanitizeSingleLineInput("क्\u200Dष और अ\u200Cर")).toBe("क्\u200Dष और अ\u200Cर");

    const parsedProto = UpdateMeetingBodySchema.safeParse({
      speakerNames: JSON.parse('{"constructor": "Alice"}'),
    });
    expect(parsedProto.success).toBe(false);

    const parsedNullReset = UpdateMeetingBodySchema.safeParse({
      speakerNames: { "Speaker 1": null },
    });
    expect(parsedNullReset.success).toBe(true);
  });

  it("formats finalized and partial transcript lines consistently with display names or Speaker ?", () => {
    expect(
      formatTranscriptLine({
        startMs: 65_000,
        speaker: "Speaker 1",
        speakerNames: { "Speaker 1": "Priya" },
        text: "Let's finalize this.",
      }),
    ).toBe("[01:05] Priya: Let's finalize this.");

    expect(
      formatTranscriptLine({
        startMs: 5_000,
        speaker: "Speaker 2",
        text: "Unmapped speaker stays numbered.",
      }),
    ).toBe("[00:05] Speaker 2: Unmapped speaker stays numbered.");

    expect(
      formatTranscriptLineParts({
        startMs: 12_000,
        speaker: undefined,
        text: "Live words...",
        isPartial: true,
      }),
    ).toEqual({
      timestamp: "[00:12]",
      speaker: UNKNOWN_PARTIAL_SPEAKER_LABEL,
      text: "Live words...",
    });

    expect(
      formatTranscriptLineParts({
        startMs: 12_000,
        speaker: "Speaker 2",
        text: "Live words...",
        isPartial: true,
      }),
    ).toEqual({
      timestamp: "[00:12]",
      speaker: "Speaker 2",
      text: "Live words...",
    });
  });

  it("uses shared transcript line formatter in all seven transcript rendering and export places", () => {
    const repoRoot = path.resolve(__dirname, "../../../..");
    const transcriptFiles = [
      "apps/web/src/app/record/page.tsx",
      "apps/web/src/app/meetings/[id]/page.tsx",
      "apps/web/src/components/SharedTranscriptView.tsx",
      "packages/shared/src/export.ts",
      "apps/server/src/export/pdf.ts",
      "apps/server/src/ask/ask.ts",
      "apps/server/src/db/repository.ts",
      "apps/server/src/notes/pipeline.ts",
    ];

    for (const relPath of transcriptFiles) {
      const content = fs.readFileSync(path.join(repoRoot, relPath), "utf8");
      expect(
        /formatTranscriptLine(?:Parts)?\s*\(/.test(content),
        `Expected ${relPath} to call formatTranscriptLine or formatTranscriptLineParts`,
      ).toBe(true);
    }
  });
});
