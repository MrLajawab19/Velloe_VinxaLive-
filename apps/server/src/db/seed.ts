import path from "node:path";
import { loadEnv, REPO_ROOT } from "../env.js";
import { openDatabase } from "./connection.js";
import { createMeetingRepository } from "./repository.js";

export const SEED_MEETING_IDS = [
  "00000000-0000-4000-8000-000000000001",
  "00000000-0000-4000-8000-000000000002",
  "00000000-0000-4000-8000-000000000003",
] as const;

interface SeedFixture {
  id: string;
  title: string;
  language: string;
  consentAt: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  createdAt: string;
  summary: string;
  decisions: string[];
  actionItems: Array<{ text: string; owner?: string }>;
  segments: Array<{
    idx: number;
    speaker: string;
    startMs: number;
    endMs: number;
    text: string;
  }>;
}

const SEED_FIXTURES: readonly SeedFixture[] = [
  {
    id: SEED_MEETING_IDS[0],
    title: "Q4 Product Launch Readiness Review",
    language: "en",
    consentAt: "2026-12-01T09:00:00.000Z",
    startedAt: "2026-12-01T09:00:05.000Z",
    endedAt: "2026-12-01T09:04:35.000Z",
    durationMs: 270_000,
    createdAt: "2026-12-01T09:00:00.000Z",
    summary:
      "The team confirmed the beta telemetry milestone, reviewed mobile layout readiness, and agreed to freeze UI copy ahead of the Friday launch window.",
    decisions: [
      "Ship beta telemetry dashboard on Tuesday morning",
      "Freeze onboarding UI copy after QA sign-off",
    ],
    actionItems: [
      { text: "Verify smoke suite on clean clone", owner: "Speaker 1" },
      { text: "Publish updated partner onboarding guide", owner: "Speaker 2" },
    ],
    segments: [
      {
        idx: 0,
        speaker: "Speaker 1",
        startMs: 1200,
        endMs: 5400,
        text: "Welcome everyone. Let us review the launch readiness checklist for Friday.",
      },
      {
        idx: 1,
        speaker: "Speaker 2",
        startMs: 6200,
        endMs: 11800,
        text: "Telemetry events are passing schema validation and staging latency looks healthy.",
      },
      {
        idx: 2,
        speaker: "Speaker 1",
        startMs: 12500,
        endMs: 17900,
        text: "Great. We will ship the beta telemetry dashboard on Tuesday morning and freeze onboarding copy after QA sign-off.",
      },
      {
        idx: 3,
        speaker: "Speaker 2",
        startMs: 18600,
        endMs: 24000,
        text: "I will publish the updated partner onboarding guide right after today's review.",
      },
    ],
  },
  {
    id: SEED_MEETING_IDS[1],
    title: "Sprint Sync — हिंदी और English समीक्षा",
    language: "hi-en",
    consentAt: "2026-12-02T11:30:00.000Z",
    startedAt: "2026-12-02T11:30:04.000Z",
    endedAt: "2026-12-02T11:33:50.000Z",
    durationMs: 226_000,
    createdAt: "2026-12-02T11:30:00.000Z",
    summary:
      "Mixed Hindi and English engineering sync covering customer feedback, PDF Devanagari rendering verification, and priority bug fixes for the upcoming release.",
    decisions: [
      "Keep PDF Noto Sans Devanagari fonts pinned locally",
      "Prioritize WebSocket reconnect regression tests before tagging release",
    ],
    actionItems: [
      { text: "Inspect exported Hindi PDF conjuncts in viewer", owner: "Speaker 1" },
      { text: "Share updated latency benchmark numbers", owner: "Speaker 3" },
    ],
    segments: [
      {
        idx: 0,
        speaker: "Speaker 1",
        startMs: 900,
        endMs: 6100,
        text: "नमस्ते टीम, आज की समीक्षा में हम प्रोजेक्ट लॉन्च की प्राथमिकता पर बात करेंगे।",
      },
      {
        idx: 1,
        speaker: "Speaker 2",
        startMs: 6800,
        endMs: 12400,
        text: "PDF export में क्ष, ज्ञ और श्री जैसे conjuncts अब बिल्कुल साफ दिख रहे हैं।",
      },
      {
        idx: 2,
        speaker: "Speaker 3",
        startMs: 13200,
        endMs: 18900,
        text: "I ran the reconnect benchmark script and p95 latency stays well within budget.",
      },
      {
        idx: 3,
        speaker: "Speaker 1",
        startMs: 19700,
        endMs: 25100,
        text: "बहुत बढ़िया, तो हम आज ही staging build को final कर देते हैं।",
      },
    ],
  },
  {
    id: SEED_MEETING_IDS[2],
    title: "Customer Onboarding & Reliability Check-in",
    language: "en",
    consentAt: "2026-12-03T07:15:00.000Z",
    startedAt: "2026-12-03T07:15:03.000Z",
    endedAt: "2026-12-03T07:18:20.000Z",
    durationMs: 197_000,
    createdAt: "2026-12-03T07:15:00.000Z",
    summary:
      "Reviewed enterprise customer onboarding steps, offline-friendly fallback modes, and local SQLite persistence guarantees.",
    decisions: ["Keep consent confirmation explicit before microphone or demo playback starts"],
    actionItems: [
      { text: "Update onboarding FAQ with tab audio instructions", owner: "Speaker 2" },
    ],
    segments: [
      {
        idx: 0,
        speaker: "Speaker 1",
        startMs: 1000,
        endMs: 5800,
        text: "Let us walk through the onboarding flow for new Windows and Mac laptop users.",
      },
      {
        idx: 1,
        speaker: "Speaker 2",
        startMs: 6500,
        endMs: 12000,
        text: "Browser tab audio capture instructions helped reduce setup questions by half.",
      },
    ],
  },
];

export interface SeedResult {
  createdCount: number;
  skippedCount: number;
  totalCount: number;
}

/**
 * Seeds idempotent demo meetings (`isDemo = true`, `status = "done"`) into SQLite.
 * Refuses to run when NODE_ENV === "production".
 */
export function seedDemoMeetings(options?: {
  databasePath?: string;
  audioDir?: string;
  nodeEnv?: string;
}): SeedResult {
  const nodeEnv = options?.nodeEnv ?? process.env.NODE_ENV;
  if (nodeEnv === "production") {
    throw new Error("Refusing to run demo seed when NODE_ENV=production.");
  }

  let databasePath = options?.databasePath;
  let audioDir = options?.audioDir;
  if (!databasePath || !audioDir) {
    const env = loadEnv();
    databasePath = databasePath ?? env.DATABASE_PATH;
    audioDir = audioDir ?? env.AUDIO_DIR;
  }

  const resolvedDbPath = path.isAbsolute(databasePath)
    ? databasePath
    : path.resolve(REPO_ROOT, databasePath);
  const resolvedAudioDir = path.isAbsolute(audioDir) ? audioDir : path.resolve(REPO_ROOT, audioDir);

  const db = openDatabase(resolvedDbPath);
  try {
    const repo = createMeetingRepository(db, { audioDir: resolvedAudioDir });
    let createdCount = 0;
    let skippedCount = 0;

    for (const fixture of SEED_FIXTURES) {
      if (repo.getMeeting(fixture.id)) {
        skippedCount += 1;
        continue;
      }

      repo.createMeeting({
        id: fixture.id,
        source: "mic",
        language: fixture.language,
        title: fixture.title,
        isDemo: true,
        consentAt: fixture.consentAt,
        startedAt: fixture.startedAt,
        createdAt: fixture.createdAt,
      });

      for (const seg of fixture.segments) {
        repo.insertSegment({
          meetingId: fixture.id,
          idx: seg.idx,
          speaker: seg.speaker,
          startMs: seg.startMs,
          endMs: seg.endMs,
          text: seg.text,
        });
      }

      repo.finalizeMeeting(fixture.id, {
        endedAt: fixture.endedAt,
        durationMs: fixture.durationMs,
        status: "finalizing",
      });

      repo.setNotes(fixture.id, {
        title: fixture.title,
        summary: fixture.summary,
        decisions: fixture.decisions,
        actionItems: fixture.actionItems,
        status: "done",
      });

      createdCount += 1;
    }

    const totalCount = repo.listMeetings().length;
    return { createdCount, skippedCount, totalCount };
  } finally {
    if (db.open) {
      db.close();
    }
  }
}
