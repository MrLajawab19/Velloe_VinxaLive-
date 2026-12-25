import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { NotesOutputSchema, TranslationBatchOutputSchema } from "@vinxa/shared";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, getAppBotManager } from "../app.js";
import { RecallBotProvider } from "../bot/recall-bot.js";
import type { CreateRemoteBotInput, MeetingBotProvider, RemoteBotSnapshot } from "../bot/types.js";
import { buildWebhookIngressApp } from "../bot/webhook-ingress.js";
import {
  createStandardWebhookHeaders,
  verifyRecallWebhookSignature,
} from "../bot/webhook-security.js";
import { openDatabase } from "../db/connection.js";
import { createMeetingRepository } from "../db/repository.js";
import { parseEnv, type ServerEnv } from "../env.js";
import type { LlmProvider } from "../providers/llm.js";

const tempDirs: string[] = [];
const TEST_WEBHOOK_SECRET = "whsec_dmlueGFfdGVzdF9zZWNyZXRfa2V5XzMyYnl0ZXM=";

function createTempHarness(overrides: Record<string, string> = {}): {
  dbPath: string;
  audioDir: string;
  env: ServerEnv;
} {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinxa-bot-test-"));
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
    BOT_PROVIDER: "mock",
    ...overrides,
  });
  return { dbPath, audioDir, env };
}

async function waitFor<T>(
  check: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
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

describe("Phase 11 Vinxa Meeting Bot & Accurate Speaker Attribution", () => {
  it("runs mock bot end-to-end with 3 named speakers, overlapping speech, bypassed refinement, single notes generation, exports, search, Ask, and zero leaked secrets", async () => {
    const { env } = createTempHarness();
    const logLines: string[] = [];
    const loggerStream = new Writable({
      write(chunk, _enc, cb) {
        logLines.push(chunk.toString("utf8"));
        cb();
      },
    });

    let notesCalls = 0;
    const fakeLlm: LlmProvider = {
      name: "gemini",
      async generateJson(req) {
        if (req.schema === (NotesOutputSchema as unknown)) {
          notesCalls += 1;
          expect(req.user).toContain("Aarav Mehta:");
          expect(req.user).toContain("Priya Nair:");
          expect(req.user).toContain("Vikram Rao:");
          return req.schema.parse({
            title: "Q3 Onboarding Checklist Sync",
            summary:
              "Aarav Mehta opened the release checklist review. Priya Nair reported passing load tests while Vikram Rao agreed to verify staging.",
            decisions: ["Freeze schema changes today."],
            actionItems: [
              { text: "Verify staging deployment before 5 PM", owner: "Vikram Rao" },
              { text: "Publish release notes after sign-off", owner: "Priya Nair" },
            ],
          });
        }
        return req.schema.parse({
          found: true,
          answer: "Vikram Rao agreed to verify staging before 5 PM.",
          citedSourceIds: ["S1", "S2", "S3"],
        });
      },
      async generateText() {
        return "";
      },
    };

    const app = await buildApp(env, {
      loggerStream,
      createLlmProvider: () => fakeLlm,
      mockStepDelayMs: 5,
    });

    try {
      // Requires explicit consent and valid Google Meet link
      const badConsent = await app.inject({
        method: "POST",
        url: "/api/meetings/bot",
        payload: { consent: false, meetingUrl: "https://meet.google.com/abc-defg-hij" },
      });
      expect(badConsent.statusCode).toBe(400);

      const badUrl = await app.inject({
        method: "POST",
        url: "/api/meetings/bot",
        payload: { consent: true, meetingUrl: "https://evil.example.com/room" },
      });
      expect(badUrl.statusCode).toBe(400);

      const createRes = await app.inject({
        method: "POST",
        url: "/api/meetings/bot",
        payload: {
          consent: true,
          meetingUrl: "https://meet.google.com/abc-defg-hij?authuser=0",
          language: "en",
          notesLanguage: "en",
        },
      });
      expect(createRes.statusCode).toBe(201);
      const created = createRes.json() as {
        id: string;
        botProvider: string;
        botStatus: string;
        botRealtimeMode: boolean;
      };
      expect(created.botProvider).toBe("mock");
      expect(created.botRealtimeMode).toBe(false);

      // Browser WebSocket streaming is strictly refused for bot meetings
      const wsAttempt = await app.inject({
        method: "GET",
        url: `/ws/meetings/${created.id}/stream`,
      });
      expect(wsAttempt.statusCode).toBe(409);

      const finished = await waitFor(async () => {
        const res = await app.inject({ method: "GET", url: `/api/meetings/${created.id}` });
        const d = res.json() as {
          status: string;
          botStatus: string | null;
          botTranscriptStatus: string | null;
          speakerRefinement: string | null;
          summary: string | null;
          participants: Array<{
            platformParticipantId: string;
            speakerKey: string;
            displayName: string | null;
          }>;
          speakerNames: Record<string, string>;
          segments: Array<{
            id: string;
            idx: number;
            speaker: string;
            participantId: string | null;
            startMs: number;
            endMs: number;
            text: string;
          }>;
        };
        return d.status === "done" && d.botStatus === "done" && d.summary ? d : null;
      });

      expect(notesCalls).toBe(1);
      expect(finished.speakerRefinement).toBe("skipped");
      expect(finished.botTranscriptStatus).toBe("done");
      expect(finished.participants).toHaveLength(3);
      expect(finished.speakerNames).toEqual({
        "Speaker 1": "Aarav Mehta",
        "Speaker 2": "Priya Nair",
        "Speaker 3": "Vikram Rao",
      });

      // Overlapping speech timestamps preserved intact (Priya 3600..6500 overlaps Vikram 5200..8100)
      const priyaSeg = finished.segments.find((s) => s.participantId === "mock-p-102")!;
      const vikramSeg = finished.segments.find((s) => s.participantId === "mock-p-103")!;
      expect(priyaSeg.startMs).toBe(3600);
      expect(priyaSeg.endMs).toBe(6500);
      expect(vikramSeg.startMs).toBe(5200);
      expect(vikramSeg.endMs).toBe(8100);

      // Search, Ask, Exports, Share all use resolved participant display names
      const searchRes = (
        await app.inject({ method: "GET", url: "/api/search?q=staging" })
      ).json() as {
        results: Array<{ meetingId: string }>;
      };
      expect(searchRes.results.some((r) => r.meetingId === created.id)).toBe(true);

      const askRes = await app.inject({
        method: "POST",
        url: "/api/ask",
        payload: { question: "Who will verify staging?", meetingId: created.id, save: true },
      });
      expect(askRes.statusCode).toBe(200);
      const askBody = askRes.json() as {
        sources: Array<{ speaker: string; text: string }>;
      };
      expect(askBody.sources.map((s) => s.speaker)).toEqual([
        "Aarav Mehta",
        "Priya Nair",
        "Vikram Rao",
      ]);

      const chatRes = (
        await app.inject({ method: "GET", url: `/api/chat?meetingId=${created.id}` })
      ).json() as { messages: Array<{ sources: Array<{ speaker: string; text: string }> }> };
      expect(chatRes.messages.at(-1)?.sources.map((s) => s.speaker)).toEqual([
        "Aarav Mehta",
        "Priya Nair",
        "Vikram Rao",
      ]);

      const mdRes = await app.inject({
        method: "GET",
        url: `/api/meetings/${created.id}/export.md`,
      });
      expect(mdRes.statusCode).toBe(200);
      expect(mdRes.body).toContain("- **Source:** Google Meet Bot");
      expect(mdRes.body).toContain("**[00:05] Vikram Rao:**");

      const pdfRes = await app.inject({
        method: "GET",
        url: `/api/meetings/${created.id}/export.pdf`,
      });
      expect(pdfRes.statusCode).toBe(200);
      expect(pdfRes.rawPayload.subarray(0, 5).toString("latin1")).toBe("%PDF-");

      const shareRes = await app.inject({
        method: "POST",
        url: `/api/meetings/${created.id}/share`,
      });
      const token = (shareRes.json() as { url: string }).url.split("/shared/")[1]!;
      const sharedRes = (
        await app.inject({ method: "GET", url: `/api/shared/${token}` })
      ).json() as {
        speakerNames: Record<string, string>;
      };
      expect(sharedRes.speakerNames["Speaker 3"]).toBe("Vikram Rao");

      // Never log complete Google Meet URL, access code, or transcript text
      const logs = logLines.join("\n");
      expect(logs).not.toContain("abc-defg-hij");
      expect(logs).not.toContain("Q3 onboarding release checklist");
    } finally {
      await app.close();
    }
  }, 15_000);

  it("handles duplicate display names, missing names, rejoining, name changes, manual overrides, and skips refinement cleanly", async () => {
    const { dbPath, audioDir } = createTempHarness();
    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });

    const m = repo.reserveBotMeeting({
      language: "en",
      botProvider: "recall",
      botRealtimeMode: true,
    });
    expect(m.outcome).toBe("reserved");
    if (m.outcome !== "reserved") throw new Error("Expected reserved");
    const meetingId = m.meeting.id;

    // Duplicate display names ("Priya" + "Priya") + missing display name (null)
    repo.upsertBotParticipant(meetingId, {
      platformParticipantId: "gm-1",
      displayName: "Priya",
      isHost: true,
      joinedAt: "2026-12-04T10:00:00Z",
    });
    repo.upsertBotParticipant(meetingId, {
      platformParticipantId: "gm-2",
      displayName: "Priya",
      isHost: false,
      joinedAt: "2026-12-04T10:01:00Z",
    });
    repo.upsertBotParticipant(meetingId, {
      platformParticipantId: "gm-3",
      displayName: null,
      isHost: false,
    });

    // Leave & rejoin keeps stable speakerKey and handles platform name change
    repo.upsertBotParticipant(meetingId, {
      platformParticipantId: "gm-2",
      leftAt: "2026-12-04T10:05:00Z",
    });
    const rejoined = repo.upsertBotParticipant(meetingId, {
      platformParticipantId: "gm-2",
      displayName: "Priya",
      clearLeftAt: true,
    });
    expect(rejoined?.speakerKey).toBe("Speaker 2");
    expect(rejoined?.leftAt).toBeNull();

    const seg1 = repo.appendBotTranscriptSegment({
      meetingId,
      platformParticipantId: "gm-1",
      displayName: "Priya",
      text: "First Priya speaking.",
      startMs: 1000,
      endMs: 2500,
      providerEventKey: "ev-1",
    });
    expect(seg1?.speaker).toBe("Speaker 1");

    // Attempted mixed-audio refinement must never overwrite bot participant identities
    const refAttempt = repo.applyRefinedSpeakers(meetingId, [
      { id: seg1!.id, speaker: "Speaker 99" },
    ]);
    expect(refAttempt.outcome).toBe("not_pending");

    const beforeOverride = repo.getMeeting(meetingId)!;
    expect(beforeOverride.speakerNames).toEqual({
      "Speaker 1": "Priya (Speaker 1)",
      "Speaker 2": "Priya (Speaker 2)",
      "Speaker 3": "Unidentified (Speaker 3)",
    });

    // Manual override overrides provider name; participant mid-call rename does NOT clobber manual override
    repo.updateMeeting(meetingId, { speakerNames: { "Speaker 1": "Priya Sharma" } });
    repo.upsertBotParticipant(meetingId, {
      platformParticipantId: "gm-1",
      displayName: "Priya Updated On Meet",
    });

    const afterOverride = repo.getMeeting(meetingId)!;
    expect(afterOverride.speakerNames).toEqual({
      "Speaker 1": "Priya Sharma",
      "Speaker 2": "Priya",
      "Speaker 3": "Unidentified (Speaker 3)",
    });

    db.close();
  });

  it("verifies raw-body Standard Webhooks / Svix signatures, enforces replay protection, and restricts public webhook ingress to POST /api/webhooks/recall", async () => {
    const { env } = createTempHarness();
    const app = await buildApp(env);
    const botManager = getAppBotManager(app)!;

    let nowSec = 1_750_000_000;
    const ingress = await buildWebhookIngressApp({
      botManager,
      webhookSecret: TEST_WEBHOOK_SECRET,
      nowSec: () => nowSec,
      maxSkewSec: 300,
    });

    try {
      // All private routes MUST return 404 through the public webhook ingress
      for (const req of [
        { method: "GET" as const, url: "/api/meetings" },
        { method: "GET" as const, url: "/api/search?q=test" },
        { method: "POST" as const, url: "/api/ask" },
        { method: "GET" as const, url: "/api/chat" },
        { method: "GET" as const, url: "/api/health" },
        { method: "GET" as const, url: "/api/meetings/123/export.md" },
        { method: "GET" as const, url: "/api/shared/tok" },
      ]) {
        const res = await ingress.inject({ method: req.method, url: req.url });
        expect(res.statusCode).toBe(404);
      }

      const rawJson = Buffer.from(
        JSON.stringify({ event: "bot.in_call_recording", data: { bot: { id: "unknown-bot" } } }),
        "utf8",
      );
      const validHeaders = createStandardWebhookHeaders({
        secret: TEST_WEBHOOK_SECRET,
        rawBody: rawJson,
        eventId: "msg_evt_1",
        timestampSec: nowSec,
      });

      // Raw body whitespace tamper must fail even though parsed JSON would be identical
      const tamperedRaw = Buffer.from(`${rawJson.toString("utf8")}   `, "utf8");
      const tamperedRes = await ingress.inject({
        method: "POST",
        url: "/api/webhooks/recall",
        headers: { "content-type": "application/json", ...validHeaders },
        payload: tamperedRaw,
      });
      expect(tamperedRes.statusCode).toBe(401);

      // Expired timestamp (> 300s skew) rejected
      nowSec += 400;
      const expiredRes = await ingress.inject({
        method: "POST",
        url: "/api/webhooks/recall",
        headers: { "content-type": "application/json", ...validHeaders },
        payload: rawJson,
      });
      expect(expiredRes.statusCode).toBe(401);
      nowSec = 1_750_000_000;

      // Missing headers rejected
      const missingRes = await ingress.inject({
        method: "POST",
        url: "/api/webhooks/recall",
        headers: { "content-type": "application/json" },
        payload: rawJson,
      });
      expect(missingRes.statusCode).toBe(401);

      // Oversized payload rejected with 413
      const hugeRes = await ingress.inject({
        method: "POST",
        url: "/api/webhooks/recall",
        headers: { "content-type": "application/json", ...validHeaders },
        payload: Buffer.alloc(300 * 1024, 97),
      });
      expect(hugeRes.statusCode).toBe(413);

      // Legacy svix-* verification also supported cleanly
      const legacyHeaders = {
        "svix-id": validHeaders["webhook-id"],
        "svix-timestamp": validHeaders["webhook-timestamp"],
        "svix-signature": validHeaders["webhook-signature"],
      };
      expect(
        verifyRecallWebhookSignature({
          headers: legacyHeaders,
          rawBody: rawJson,
          secret: TEST_WEBHOOK_SECRET,
          nowSec,
        }).ok,
      ).toBe(true);

      // Valid signed webhook accepted -> 200 (unknown bot ignored safely without throwing)
      const okRes = await ingress.inject({
        method: "POST",
        url: "/api/webhooks/recall",
        headers: { "content-type": "application/json", ...validHeaders },
        payload: rawJson,
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json()).toEqual({ ok: true, duplicate: false });
    } finally {
      await ingress.close();
      await app.close();
    }
  });

  it("handles partial, duplicate, and out-of-order events, durable dedup across restart, reconciliation without duplicates, single notes job, translation, and unfinished guards", async () => {
    const { dbPath, env } = createTempHarness({
      BOT_PROVIDER: "recall",
      RECALL_API_KEY: "test-recall-key",
      RECALL_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      PUBLIC_WEBHOOK_URL: "https://hooks.vinxa.test",
      RECALL_TRANSCRIPTION_PROVIDER: "deepgram_streaming",
    });

    const sentCreateBodies: Array<Record<string, unknown>> = [];
    const deletedMediaBotIds: string[] = [];
    const presignedAuthHeadersSeen: Array<string | null> = [];
    let getBotSnapshotMode: "processing" | "done" | "incomplete_fail" = "processing";

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/v1/bot/") && init?.method === "POST") {
        sentCreateBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({ id: "recall-bot-42", status_changes: [{ code: "joining_call" }] }),
          { status: 201 },
        );
      }
      if (url.endsWith("/api/v1/bot/recall-bot-42/") && init?.method === "GET") {
        return new Response(
          JSON.stringify({
            id: "recall-bot-42",
            status_changes: [{ code: getBotSnapshotMode === "processing" ? "call_ended" : "done" }],
            recordings: [
              {
                started_at: "2026-12-04T11:00:00Z",
                completed_at: "2026-12-04T11:02:00Z",
                media_shortcuts: {
                  transcript: {
                    status: {
                      code:
                        getBotSnapshotMode === "done"
                          ? "done"
                          : getBotSnapshotMode === "incomplete_fail"
                            ? "failed"
                            : "processing",
                    },
                    data:
                      getBotSnapshotMode === "done"
                        ? { download_url: "https://cdn.recall-storage.example.com/tr-42.json" }
                        : null,
                  },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://cdn.recall-storage.example.com/tr-42.json") {
        const hdrs = new Headers(init?.headers);
        presignedAuthHeadersSeen.push(hdrs.get("authorization"));
        return new Response(
          JSON.stringify([
            {
              participant: { id: 2, name: "Priya", is_host: false },
              words: [
                {
                  text: "पहला",
                  start_timestamp: { relative: 2.0 },
                  end_timestamp: { relative: 2.4 },
                },
                {
                  text: "वाक्य",
                  start_timestamp: { relative: 2.5 },
                  end_timestamp: { relative: 2.9 },
                },
              ],
            },
            {
              participant: { id: 1, name: "Aarav", is_host: true },
              words: [
                {
                  text: "नमस्ते",
                  start_timestamp: { relative: 0.5 },
                  end_timestamp: { relative: 0.9 },
                },
                {
                  text: "टीम",
                  start_timestamp: { relative: 1.0 },
                  end_timestamp: { relative: 1.4 },
                },
              ],
            },
            {
              participant: { id: 3, name: "Vikram", is_host: false },
              words: [
                {
                  text: "Overlapping",
                  start_timestamp: { relative: 2.2 },
                  end_timestamp: { relative: 3.1 },
                },
              ],
            },
          ]),
          { status: 200 },
        );
      }
      if (url.endsWith("/delete_media/")) {
        deletedMediaBotIds.push("recall-bot-42");
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/leave_call/")) {
        return new Response(null, { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const recallProvider = new RecallBotProvider({
      apiKey: "test-recall-key",
      region: "us-west-2",
      transcriptionProvider: "deepgram_streaming",
      fetchFn: fakeFetch,
    });

    let notesCount = 0;
    let translateCount = 0;
    const fakeLlm: LlmProvider = {
      name: "gemini",
      async generateJson(req) {
        if (req.schema === (NotesOutputSchema as unknown)) {
          notesCount += 1;
          return req.schema.parse({
            title: "Hindi Bot Call",
            summary: "Aarav and Priya reviewed release items while Vikram spoke concurrently.",
            decisions: [],
            actionItems: [],
          });
        }
        if (req.schema === (TranslationBatchOutputSchema as unknown)) {
          translateCount += 1;
          return req.schema.parse({
            translations: [
              { idx: 0, textEn: "Hello team" },
              { idx: 1, textEn: "First sentence" },
              { idx: 2, textEn: "Overlapping" },
            ],
          });
        }
        return req.schema.parse({ found: false, answer: "", citedSourceIds: [] });
      },
      async generateText() {
        return "";
      },
    };

    let app1 = await buildApp(env, {
      createBotProvider: () => recallProvider,
      createLlmProvider: () => fakeLlm,
      startBotPolling: false,
      botReconcileRetryDelayMs: 5,
    });
    let ingress1 = await buildWebhookIngressApp({
      botManager: getAppBotManager(app1)!,
      webhookSecret: TEST_WEBHOOK_SECRET,
    });

    let meetingId!: string;
    const sendSignedWebhook = async (
      targetIngress: Awaited<ReturnType<typeof buildWebhookIngressApp>>,
      eventId: string,
      payload: Record<string, unknown>,
    ) => {
      const raw = Buffer.from(JSON.stringify(payload), "utf8");
      const headers = createStandardWebhookHeaders({
        secret: TEST_WEBHOOK_SECRET,
        rawBody: raw,
        eventId,
      });
      return targetIngress.inject({
        method: "POST",
        url: "/api/webhooks/recall",
        headers: { "content-type": "application/json", ...headers },
        payload: raw,
      });
    };

    try {
      const created = await app1.inject({
        method: "POST",
        url: "/api/meetings/bot",
        payload: {
          consent: true,
          meetingUrl: "https://meet.google.com/xyz-abcd-efg",
          language: "hi",
          notesLanguage: "en",
        },
      });
      expect(created.statusCode).toBe(201);
      meetingId = (created.json() as { id: string }).id;

      // Verify Recall Create Bot configuration (audio-only, Perfect Diarization, visible name)
      expect(sentCreateBodies[0]).toMatchObject({
        bot_name: "Vinxa Bot",
        recording_config: {
          video_mixed_mp4: null,
          transcript: {
            diarization: { use_separate_streams_when_available: true },
            provider: { deepgram_streaming: { model: "nova-3", language: "hi" } },
          },
        },
      });

      // Partial transcript event is NOT stored in segments
      await sendSignedWebhook(ingress1, "evt_partial_1", {
        event: "transcript.partial_data",
        data: {
          bot: { id: "recall-bot-42" },
          data: {
            participant: { id: 1, name: "Aarav", is_host: true },
            words: [{ text: "नम...", start_timestamp: { relative: 0.5 } }],
          },
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      const afterPartial = (
        await app1.inject({ method: "GET", url: `/api/meetings/${meetingId}` })
      ).json() as {
        segments: unknown[];
      };
      expect(afterPartial.segments).toHaveLength(0);

      // Out-of-order final live utterance (Priya 2.0s arrives before Aarav 0.5s)
      await sendSignedWebhook(ingress1, "evt_final_priya", {
        event: "transcript.data",
        data: {
          bot: { id: "recall-bot-42" },
          data: {
            participant: { id: 2, name: "Priya", is_host: false },
            words: [
              {
                text: "पहला",
                start_timestamp: { relative: 2.0 },
                end_timestamp: { relative: 2.4 },
              },
              {
                text: "वाक्य",
                start_timestamp: { relative: 2.5 },
                end_timestamp: { relative: 2.9 },
              },
            ],
          },
        },
      });
      await sendSignedWebhook(ingress1, "evt_call_ended", {
        event: "bot.call_ended",
        data: { bot: { id: "recall-bot-42" }, data: { code: "call_ended" } },
      });

      await waitFor(async () => {
        const d = (
          await app1.inject({ method: "GET", url: `/api/meetings/${meetingId}` })
        ).json() as {
          botStatus: string;
        };
        return d.botStatus === "call_ended" ? d : null;
      });

      // call_ended MUST NOT trigger notes yet, and Ask / Export / Share MUST be blocked!
      expect(notesCount).toBe(0);
      expect(
        (
          await app1.inject({
            method: "POST",
            url: "/api/ask",
            payload: { question: "What happened?", meetingId },
          })
        ).statusCode,
      ).toBe(409);
      expect(
        (await app1.inject({ method: "GET", url: `/api/meetings/${meetingId}/export.md` }))
          .statusCode,
      ).toBe(409);
      expect(
        (await app1.inject({ method: "POST", url: `/api/meetings/${meetingId}/share` })).statusCode,
      ).toBe(409);

      // Simulate server restart BEFORE reconciliation completes!
      await ingress1.close();
      await app1.close();

      app1 = await buildApp(env, {
        createBotProvider: () => recallProvider,
        createLlmProvider: () => fakeLlm,
        startBotPolling: false,
        botReconcileRetryDelayMs: 5,
      });
      ingress1 = await buildWebhookIngressApp({
        botManager: getAppBotManager(app1)!,
        webhookSecret: TEST_WEBHOOK_SECRET,
      });

      // Active Recall bot stays non-done across restart for polling/webhook reconciliation
      const postRestart = (
        await app1.inject({ method: "GET", url: `/api/meetings/${meetingId}` })
      ).json() as {
        botStatus: string;
        status: string;
      };
      expect(postRestart.botStatus).toBe("call_ended");

      // Replaying evt_final_priya after server restart MUST be durably deduplicated
      const dupRes = await sendSignedWebhook(ingress1, "evt_final_priya", {
        event: "transcript.data",
        data: {
          bot: { id: "recall-bot-42" },
          data: {
            participant: { id: 2, name: "Priya", is_host: false },
            words: [
              {
                text: "पहला",
                start_timestamp: { relative: 2.0 },
                end_timestamp: { relative: 2.9 },
              },
            ],
          },
        },
      });
      expect(dupRes.json()).toEqual({ ok: true, duplicate: true });

      // Trigger transcript.done -> authoritative reconciliation sorts chronologically, generates notes ONCE, runs translation, deletes media!
      getBotSnapshotMode = "done";
      await sendSignedWebhook(ingress1, "evt_tr_done", {
        event: "transcript.done",
        data: { bot: { id: "recall-bot-42" }, data: { code: "done" } },
      });

      const completed = await waitFor(async () => {
        const d = (
          await app1.inject({ method: "GET", url: `/api/meetings/${meetingId}` })
        ).json() as {
          status: string;
          botStatus: string;
          botTranscriptStatus: string;
          botMediaDeletionStatus: string;
          translationStatus: string | null;
          segments: Array<{
            idx: number;
            startMs: number;
            speaker: string;
            text: string;
            textEn: string | null;
          }>;
        };
        return d.status === "done" &&
          d.translationStatus === "done" &&
          d.botMediaDeletionStatus === "deleted"
          ? d
          : null;
      });

      // Verify chronological sorting (Aarav 500ms, Priya 2000ms, Vikram 2200ms) without duplicates or auth leak
      expect(completed.segments.map((s) => s.startMs)).toEqual([500, 2000, 2200]);
      expect(completed.segments).toHaveLength(3);
      expect(notesCount).toBe(1);
      expect(translateCount).toBe(1);
      expect(presignedAuthHeadersSeen).toEqual([null]); // Authorization header NEVER sent to presigned URL
      expect(deletedMediaBotIds).toEqual(["recall-bot-42"]);

      // Test incomplete transcript preservation on transcript.failed
      const dbDirect = openDatabase(dbPath);
      const repoDirect = createMeetingRepository(dbDirect, { audioDir: env.AUDIO_DIR });
      const res2 = repoDirect.reserveBotMeeting({
        language: "en",
        botProvider: "recall",
        botRealtimeMode: true,
      });
      expect(res2.outcome).toBe("reserved");
      if (res2.outcome === "reserved") {
        repoDirect.attachRemoteBotId(res2.meeting.id, "recall-bot-inc", "recording");
        repoDirect.appendBotTranscriptSegment({
          meetingId: res2.meeting.id,
          platformParticipantId: "99",
          displayName: "Aarav",
          text: "Preserved live segment",
          startMs: 400,
          endMs: 1200,
          providerEventKey: "live-99",
        });
      }
      dbDirect.close();

      await sendSignedWebhook(ingress1, "evt_tr_failed", {
        event: "transcript.failed",
        data: { bot: { id: "recall-bot-inc" }, data: { code: "failed", sub_code: "provider_err" } },
      });

      if (res2.outcome === "reserved") {
        const inc = await waitFor(async () => {
          const d = (
            await app1.inject({ method: "GET", url: `/api/meetings/${res2.meeting.id}` })
          ).json() as {
            botStatus: string;
            botTranscriptStatus: string;
            segments: Array<{ text: string }>;
          };
          return d.botStatus === "done" ? d : null;
        });
        expect(inc.botTranscriptStatus).toBe("incomplete");
        expect(inc.segments[0]?.text).toBe("Preserved live segment");
      }
    } finally {
      await ingress1.close();
      await app1.close();
    }
  });

  it("enforces max 1 active real bot, rate limits, waiting-room/ambiguous failure handling, restart polling recovery, media delete retry, SSRF check, and hard delete safety", async () => {
    const { env } = createTempHarness({
      BOT_PROVIDER: "recall",
      RECALL_API_KEY: "test-recall-key",
      RECALL_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
      BOT_AUTO_DELETE_MEDIA: "true",
    });

    let nowMs = 1_000_000;
    let mode: "ok" | "ambiguous_network" | "waiting_room_reject" | "delete_fail" = "ok";
    let failDeleteFirstTime = true;
    let createCallsCount = 0;
    const leaveCalls: string[] = [];
    const deleteCalls: string[] = [];
    let pollStep = 0;

    const fakeProvider: MeetingBotProvider = {
      name: "recall",
      async createBot(_input: CreateRemoteBotInput) {
        createCallsCount += 1;
        if (mode === "ambiguous_network") {
          throw new Error("Socket hang up"); // simulate unexpected failure -> marked failed without retry
        }
        return { botId: `remote-bot-${createCallsCount}`, status: "joining" };
      },
      async getBot(botId: string): Promise<RemoteBotSnapshot> {
        pollStep += 1;
        if (mode === "waiting_room_reject") {
          return {
            botId,
            status: "failed",
            subCode: "waiting_room_timeout",
            transcriptStatus: null,
            transcriptDownloadUrl: null,
            startedAt: null,
            endedAt: null,
          };
        }
        if (pollStep === 1) {
          return {
            botId,
            status: "recording",
            subCode: null,
            transcriptStatus: "pending",
            transcriptDownloadUrl: null,
            startedAt: "2026-12-04T12:00:00Z",
            endedAt: null,
          };
        }
        return {
          botId,
          status: "done",
          subCode: null,
          transcriptStatus: "done",
          transcriptDownloadUrl: "https://cdn.example.com/poll-transcript.json",
          startedAt: "2026-12-04T12:00:00Z",
          endedAt: "2026-12-04T12:01:00Z",
        };
      },
      async fetchFinalTranscript() {
        return {
          participants: [{ platformParticipantId: "1", displayName: "Aarav", isHost: true }],
          segments: [
            {
              platformParticipantId: "1",
              displayName: "Aarav",
              isHost: true,
              text: "Polled transcript line after missed webhook.",
              startMs: 500,
              endMs: 1800,
              providerEventKey: "poll-1",
            },
          ],
        };
      },
      async leaveBot(botId: string) {
        leaveCalls.push(botId);
      },
      async deleteBotMedia(botId: string) {
        deleteCalls.push(botId);
        if (mode === "delete_fail" && failDeleteFirstTime) {
          failDeleteFirstTime = false;
          throw new Error("Simulated Recall delete_media 500");
        }
      },
    };

    // SSRF guard & presigned URL checks on real RecallBotProvider
    const recallHttp = new RecallBotProvider({
      apiKey: "secret-key",
      region: "us-west-2",
      transcriptionProvider: "recallai_streaming",
    });
    await expect(
      recallHttp.fetchFinalTranscript("http://cdn.example.com/file.json"),
    ).rejects.toThrow(/https/);
    await expect(recallHttp.fetchFinalTranscript("https://127.0.0.1/secret")).rejects.toThrow(
      /internal/,
    );
    await expect(recallHttp.fetchFinalTranscript("https://169.254.169.254/latest")).rejects.toThrow(
      /internal/,
    );
    await expect(
      recallHttp.createBot({
        meetingId: "m1",
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        botName: "Vinxa Bot",
        language: "hi",
        realtimeWebhookUrl: null,
        waitingRoomTimeoutSec: 600,
        nooneJoinedTimeoutSec: 300,
        inactivityTimeoutSec: 600,
      }),
    ).rejects.toThrow(/not supported/i);

    const app = await buildApp(env, {
      createBotProvider: () => fakeProvider,
      botRateLimitMax: 4,
      botNow: () => nowMs,
      startBotPolling: false,
      botReconcileRetryDelayMs: 5,
    });
    const botManager = getAppBotManager(app)!;

    try {
      // Check capabilities accurately disable hi/multi on recallai_streaming and show post-meeting mode
      const caps = (await app.inject({ method: "GET", url: "/api/bot/capabilities" })).json() as {
        realtimeWebhooksEnabled: boolean;
        spokenLanguages: Array<{ code: string; enabled: boolean }>;
      };
      expect(caps.realtimeWebhooksEnabled).toBe(false);
      expect(caps.spokenLanguages.find((l) => l.code === "en")?.enabled).toBe(true);
      expect(caps.spokenLanguages.find((l) => l.code === "hi")?.enabled).toBe(false);
      expect(caps.spokenLanguages.find((l) => l.code === "multi")?.enabled).toBe(false);

      // Concurrent bot creation: atomic max-1 cap allows one and rejects second with 409
      const [rA, rB] = await Promise.all([
        app.inject({
          method: "POST",
          url: "/api/meetings/bot",
          payload: { consent: true, meetingUrl: "https://meet.google.com/aaa-bbbb-ccc" },
        }),
        app.inject({
          method: "POST",
          url: "/api/meetings/bot",
          payload: { consent: true, meetingUrl: "https://meet.google.com/ddd-eeee-fff" },
        }),
      ]);
      const statuses = [rA.statusCode, rB.statusCode].sort();
      expect(statuses).toEqual([201, 409]);

      const activeId = (rA.statusCode === 201 ? rA.json() : rB.json()).id as string;

      // Hard delete while active bot is running -> calls leave + delete_media and wipes meeting
      const delRes = await app.inject({ method: "DELETE", url: `/api/meetings/${activeId}` });
      expect(delRes.statusCode).toBe(204);
      expect(leaveCalls.length).toBeGreaterThanOrEqual(1);
      expect(deleteCalls.length).toBeGreaterThanOrEqual(1);
      expect(
        (await app.inject({ method: "GET", url: `/api/meetings/${activeId}` })).statusCode,
      ).toBe(404);

      // Late webhook event after hard-delete must never recreate the deleted meeting
      const lateIngress = await buildWebhookIngressApp({
        botManager,
        webhookSecret: TEST_WEBHOOK_SECRET,
      });
      try {
        const deletedBotId = `remote-bot-${createCallsCount}`;
        const lateRaw = Buffer.from(
          JSON.stringify({
            event: "transcript.data",
            data: {
              bot: { id: deletedBotId },
              data: {
                participant: { id: 1, name: "Aarav", is_host: true },
                words: [{ text: "Late ghost segment", start_timestamp: { relative: 1.0 } }],
              },
            },
          }),
          "utf8",
        );
        const lateHeaders = createStandardWebhookHeaders({
          secret: TEST_WEBHOOK_SECRET,
          rawBody: lateRaw,
          eventId: "msg_late_after_delete",
        });
        await lateIngress.inject({
          method: "POST",
          url: "/api/webhooks/recall",
          headers: { "content-type": "application/json", ...lateHeaders },
          payload: lateRaw,
        });
        await new Promise((r) => setTimeout(r, 40));
        expect(
          (await app.inject({ method: "GET", url: `/api/meetings/${activeId}` })).statusCode,
        ).toBe(404);
      } finally {
        await lateIngress.close();
      }

      // Polling fallback recovers & reconciles a bot whose webhooks were missed, and handles delete_media failure + retry
      mode = "delete_fail";
      const created2 = await app.inject({
        method: "POST",
        url: "/api/meetings/bot",
        payload: { consent: true, meetingUrl: "https://meet.google.com/ggg-hhhh-iii" },
      });
      expect(created2.statusCode).toBe(201);
      const m2Id = (created2.json() as { id: string }).id;

      await botManager.pollActiveBotsOnce(); // step 1 -> recording
      await botManager.pollActiveBotsOnce(); // step 2 -> done + delete_media fails once

      const afterPoll = (
        await app.inject({ method: "GET", url: `/api/meetings/${m2Id}` })
      ).json() as {
        botStatus: string;
        botMediaDeletionStatus: string;
        segments: Array<{ text: string }>;
      };
      expect(afterPoll.botStatus).toBe("done");
      expect(afterPoll.botMediaDeletionStatus).toBe("failed");
      expect(afterPoll.segments[0]?.text).toBe("Polled transcript line after missed webhook.");

      // Explicit retry succeeds
      const retryDel = await app.inject({
        method: "POST",
        url: `/api/meetings/${m2Id}/bot/retry-media-delete`,
      });
      expect(retryDel.statusCode).toBe(200);
      expect((retryDel.json() as { botMediaDeletionStatus: string }).botMediaDeletionStatus).toBe(
        "deleted",
      );

      // Waiting-room rejection via poll updates failed status cleanly
      mode = "waiting_room_reject";
      const created3 = await app.inject({
        method: "POST",
        url: "/api/meetings/bot",
        payload: { consent: true, meetingUrl: "https://meet.google.com/jjj-kkkk-lll" },
      });
      expect(created3.statusCode).toBe(201);
      const m3Id = (created3.json() as { id: string }).id;

      // Exceed rate limit on next attempt
      const rateLimited = await app.inject({
        method: "POST",
        url: "/api/meetings/bot",
        payload: { consent: true, meetingUrl: "https://meet.google.com/mmm-nnnn-ooo" },
      });
      expect(rateLimited.statusCode).toBe(429);
      expect(rateLimited.headers["retry-after"]).toBeTruthy();

      await botManager.pollActiveBotsOnce();
      const failedWait = (
        await app.inject({ method: "GET", url: `/api/meetings/${m3Id}` })
      ).json() as {
        botStatus: string;
        botErrorCode: string | null;
      };
      expect(failedWait.botStatus).toBe("failed");
      expect(failedWait.botErrorCode).toBe("waiting_room_timeout");

      // Ambiguous Create Bot failure does NOT retry creating another paid bot
      nowMs += 65_000;
      const callsBeforeAmbiguous = createCallsCount;
      mode = "ambiguous_network";
      const ambRes = await app.inject({
        method: "POST",
        url: "/api/meetings/bot",
        payload: { consent: true, meetingUrl: "https://meet.google.com/ppp-qqqq-rrr" },
      });
      expect(ambRes.statusCode).toBe(500);
      expect(createCallsCount).toBe(callsBeforeAmbiguous + 1);
    } finally {
      await app.close();
    }
  });
});
