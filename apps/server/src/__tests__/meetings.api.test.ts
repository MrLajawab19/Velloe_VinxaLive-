import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { openDatabase } from "../db/connection.js";
import { createMeetingRepository } from "../db/repository.js";
import { parseEnv, type ServerEnv } from "../env.js";

interface TestHarness {
  rootDir: string;
  dbPath: string;
  audioDir: string;
  env: ServerEnv;
}

const tempDirs: string[] = [];

function makeTestHarness(): TestHarness {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinxa-api-test-"));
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
  return { rootDir, dbPath, audioDir, env };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Meetings & share REST API", () => {
  it("enforces boolean true consent and server-side consent_at on POST /api/meetings", async () => {
    const { env } = makeTestHarness();
    const app = await buildApp(env);

    try {
      const invalidPayloads: Array<{
        payload?: Record<string, unknown>;
        withContentType: boolean;
      }> = [
        { payload: { source: "mic" }, withContentType: true },
        { payload: { consent: false, source: "mic" }, withContentType: true },
        { payload: { consent: "true", source: "mic" }, withContentType: true },
        {
          payload: { consent: true, source: "mic", consent_at: "2020-01-01T00:00:00.000Z" },
          withContentType: true,
        },
        {
          payload: { consent: true, source: "mic", consentAt: "2020-01-01T00:00:00.000Z" },
          withContentType: true,
        },
        { withContentType: false },
        { withContentType: true },
      ];

      for (const item of invalidPayloads) {
        const res = await app.inject({
          method: "POST",
          url: "/api/meetings",
          ...(item.withContentType ? { headers: { "content-type": "application/json" } } : {}),
          ...(item.payload !== undefined ? { payload: item.payload } : {}),
        });
        expect(res.statusCode).toBe(400);
        const body = res.json();
        expect(typeof body.error).toBe("string");
        expect(typeof body.message).toBe("string");
      }

      const beforeMs = Date.now() - 1000;
      const createRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic" },
      });
      const afterMs = Date.now() + 1000;

      expect(createRes.statusCode).toBe(201);
      const { id } = createRes.json() as { id: string };
      expect(id).toBeTruthy();

      const getRes = await app.inject({ method: "GET", url: `/api/meetings/${id}` });
      expect(getRes.statusCode).toBe(200);
      const detail = getRes.json();
      expect(detail.status).toBe("recording");
      expect(detail.language).toBe("en");
      const consentMs = Date.parse(detail.consentAt as string);
      expect(consentMs).toBeGreaterThanOrEqual(beforeMs);
      expect(consentMs).toBeLessThanOrEqual(afterMs);
    } finally {
      await app.close();
    }
  });

  it("supports list (newest first), detail, and strict PATCH updates", async () => {
    const { dbPath, audioDir, env } = makeTestHarness();
    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });
    const app = await buildApp(env, { db });

    try {
      const first = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic", language: "en" },
      });
      await new Promise((r) => setTimeout(r, 15));
      const second = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "tab", language: "en" },
      });

      const firstId = (first.json() as { id: string }).id;
      const secondId = (second.json() as { id: string }).id;

      repo.insertSegment({
        meetingId: firstId,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 1000,
        text: "Hello",
      });
      repo.insertSegment({
        meetingId: firstId,
        idx: 1,
        speaker: "Speaker 2",
        startMs: 1100,
        endMs: 2100,
        text: "World",
      });

      const listRes = await app.inject({ method: "GET", url: "/api/meetings" });
      expect(listRes.statusCode).toBe(200);
      const listedIds = (listRes.json() as { meetings: Array<{ id: string }> }).meetings.map(
        (m) => m.id,
      );
      expect(listedIds).toEqual([secondId, firstId]);

      const badPatch = await app.inject({
        method: "PATCH",
        url: `/api/meetings/${firstId}`,
        payload: { title: "Updated", status: "done" },
      });
      expect(badPatch.statusCode).toBe(400);

      const patchRes = await app.inject({
        method: "PATCH",
        url: `/api/meetings/${firstId}`,
        payload: {
          title: "Architecture Review",
          speakerNames: { "Speaker 1": "Priya", "Speaker 2": "Arjun" },
        },
      });
      expect(patchRes.statusCode).toBe(200);
      const patched = patchRes.json();
      expect(patched.title).toBe("Architecture Review");
      expect(patched.speakerNames).toEqual({ "Speaker 1": "Priya", "Speaker 2": "Arjun" });

      const missingRes = await app.inject({ method: "GET", url: "/api/meetings/missing-id" });
      expect(missingRes.statusCode).toBe(404);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("enforces share-token read-only isolation, security headers, revocation, and re-sharing", async () => {
    const { env } = makeTestHarness();
    const app = await buildApp(env);

    try {
      const createRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "both", language: "en" },
      });
      const { id } = createRes.json() as { id: string };

      const shareRes1 = await app.inject({
        method: "POST",
        url: `/api/meetings/${id}/share`,
        headers: { "content-type": "application/x-www-form-urlencoded" },
      });
      expect(shareRes1.statusCode).toBe(200);
      const url1 = (shareRes1.json() as { url: string }).url;
      expect(url1.startsWith("http://localhost:3000/shared/")).toBe(true);
      const token1 = url1.split("/shared/")[1] ?? "";
      expect(Buffer.from(token1, "base64url").byteLength).toBeGreaterThanOrEqual(32);

      // Calling share again returns the existing token.
      const shareRes2 = await app.inject({ method: "POST", url: `/api/meetings/${id}/share` });
      expect((shareRes2.json() as { url: string }).url).toBe(url1);

      // Shared endpoint returns read-only JSON without internal/sensitive fields.
      const sharedGet = await app.inject({ method: "GET", url: `/api/shared/${token1}` });
      expect(sharedGet.statusCode).toBe(200);
      expect(sharedGet.headers["cache-control"]).toBe("no-store");
      expect(sharedGet.headers["referrer-policy"]).toBe("no-referrer");
      const sharedBody = sharedGet.json() as Record<string, unknown>;
      expect(sharedBody).not.toHaveProperty("audioPath");
      expect(sharedBody).not.toHaveProperty("shareToken");
      expect(sharedBody).not.toHaveProperty("consentAt");
      expect(sharedBody).not.toHaveProperty("audio_path");
      expect(sharedBody).not.toHaveProperty("share_token");
      expect(sharedBody).not.toHaveProperty("consent_at");

      // Share token cannot be used for writes in place of meeting id or via /api/shared/:token.
      expect(
        (
          await app.inject({
            method: "PATCH",
            url: `/api/meetings/${token1}`,
            payload: { title: "Hijack" },
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (await app.inject({ method: "DELETE", url: `/api/meetings/${token1}` })).statusCode,
      ).toBe(404);
      expect(
        (await app.inject({ method: "POST", url: `/api/meetings/${token1}/share` })).statusCode,
      ).toBe(404);
      expect(
        (
          await app.inject({
            method: "PATCH",
            url: `/api/shared/${token1}`,
            payload: { title: "Hijack" },
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (await app.inject({ method: "DELETE", url: `/api/shared/${token1}` })).statusCode,
      ).toBe(404);

      // Revoking makes the old token 404; re-sharing creates a brand-new token.
      const revokeRes = await app.inject({ method: "DELETE", url: `/api/meetings/${id}/share` });
      expect(revokeRes.statusCode).toBe(204);
      expect((await app.inject({ method: "GET", url: `/api/shared/${token1}` })).statusCode).toBe(
        404,
      );

      const shareRes3 = await app.inject({ method: "POST", url: `/api/meetings/${id}/share` });
      const url3 = (shareRes3.json() as { url: string }).url;
      const token3 = url3.split("/shared/")[1] ?? "";
      expect(token3).not.toBe(token1);
      expect((await app.inject({ method: "GET", url: `/api/shared/${token1}` })).statusCode).toBe(
        404,
      );
      expect((await app.inject({ method: "GET", url: `/api/shared/${token3}` })).statusCode).toBe(
        200,
      );
    } finally {
      await app.close();
    }
  });

  it("hard deletes every table row, FTS entry, audio file, and share link while keeping other meetings intact", async () => {
    const { dbPath, audioDir, env } = makeTestHarness();
    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });
    const app = await buildApp(env, { db });

    try {
      const meetingA = repo.createMeeting({
        source: "mic",
        language: "en",
        title: "Meeting Alpha",
        audioPath: "alpha.webm",
      });
      const meetingB = repo.createMeeting({
        source: "tab",
        language: "en",
        title: "Meeting Beta",
        audioPath: "beta.webm",
      });

      const audioPathA = path.join(audioDir, "alpha.webm");
      const audioPathB = path.join(audioDir, "beta.webm");
      fs.writeFileSync(audioPathA, "audio-alpha");
      fs.writeFileSync(audioPathB, "audio-beta");

      repo.insertSegment({
        meetingId: meetingA.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 1500,
        text: "UniqueAlphaKeyword in transcript",
      });
      repo.setNotes(meetingA.id, {
        title: "Meeting Alpha",
        summary: "Alpha summary",
        decisions: ["Alpha decision"],
        actionItems: [{ text: "Alpha action", owner: "Priya" }],
      });
      db.prepare("INSERT INTO highlights (id, meeting_id, at_ms, label) VALUES (?, ?, ?, ?)").run(
        crypto.randomUUID(),
        meetingA.id,
        500,
        "Alpha highlight",
      );
      repo.updateMeeting(meetingA.id, { speakerNames: { "Speaker 1": "Priya" } });
      repo.indexMeeting(meetingA.id);
      const tokenA = repo.createShareToken(meetingA.id);
      expect(tokenA).toBeTruthy();

      repo.insertSegment({
        meetingId: meetingB.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 1500,
        text: "UniqueBetaKeyword stays intact",
      });
      repo.indexMeeting(meetingB.id);
      const tokenB = repo.createShareToken(meetingB.id);

      const delRes = await app.inject({
        method: "DELETE",
        url: `/api/meetings/${meetingA.id}`,
      });
      expect(delRes.statusCode).toBe(204);

      for (const table of [
        "meetings",
        "segments",
        "decisions",
        "action_items",
        "highlights",
        "speaker_names",
        "search_idx",
      ]) {
        const col = table === "meetings" ? "id" : "meeting_id";
        const row = db
          .prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE ${col} = ?`)
          .get(meetingA.id) as { cnt: number };
        expect(row.cnt).toBe(0);
      }

      expect(repo.searchMeetings("UniqueAlphaKeyword")).toEqual([]);
      expect(fs.existsSync(audioPathA)).toBe(false);
      expect((await app.inject({ method: "GET", url: `/api/shared/${tokenA}` })).statusCode).toBe(
        404,
      );

      // Meeting B remains intact.
      expect(repo.getMeeting(meetingB.id)).not.toBeNull();
      expect(repo.searchMeetings("UniqueBetaKeyword")).toHaveLength(1);
      expect(fs.existsSync(audioPathB)).toBe(true);
      expect((await app.inject({ method: "GET", url: `/api/shared/${tokenB}` })).statusCode).toBe(
        200,
      );

      // Deleting a nonexistent meeting returns 404.
      expect(
        (await app.inject({ method: "DELETE", url: "/api/meetings/does-not-exist" })).statusCode,
      ).toBe(404);
    } finally {
      await app.close();
      db.close();
    }
  });

  it("never exposes share tokens in Fastify request logs", async () => {
    const { env } = makeTestHarness();
    const chunks: string[] = [];
    const loggerStream = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString("utf-8"));
        callback();
      },
    });

    const app = await buildApp(env, { loggerStream });

    try {
      const createRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic" },
      });
      const { id } = createRes.json() as { id: string };
      const shareRes = await app.inject({ method: "POST", url: `/api/meetings/${id}/share` });
      const { url } = shareRes.json() as { url: string };
      const token = url.split("/shared/")[1] ?? "";
      expect(token.length).toBeGreaterThan(20);

      const okRes = await app.inject({ method: "GET", url: `/api/shared/${token}` });
      expect(okRes.statusCode).toBe(200);

      const unknownSecretToken = "super-secret-unknown-share-token-xyz";
      const missingRes = await app.inject({
        method: "GET",
        url: `/api/shared/${unknownSecretToken}`,
      });
      expect(missingRes.statusCode).toBe(404);

      const allLogs = chunks.join("");
      expect(allLogs).toContain("/api/shared/[REDACTED]");
      expect(allLogs).not.toContain(token);
      expect(allLogs).not.toContain(unknownSecretToken);
    } finally {
      await app.close();
    }
  });

  it("validates POST /api/meetings/:id/regenerate errors, non-destructive failure, and clearing lastNotesError", async () => {
    const { dbPath, audioDir, env } = makeTestHarness();
    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });

    const zeroSegMeeting = repo.createMeeting({ source: "mic", language: "en" });
    repo.setStatus(zeroSegMeeting.id, "done");

    const doneMeeting = repo.createMeeting({ source: "mic", language: "en" });
    repo.insertSegment({
      meetingId: doneMeeting.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 2500,
      text: "Priya will coordinate the Friday launch checklist.",
    });
    repo.setNotes(doneMeeting.id, {
      title: "Original Good Title",
      summary: "Original good summary that must survive a failed regenerate.",
      decisions: ["Keep existing checklist"],
      actionItems: [{ text: "Coordinate launch", owner: "Priya" }],
    });
    repo.setStatus(doneMeeting.id, "done");
    const shareToken = repo.createShareToken(doneMeeting.id);

    const failedOnceMeeting = repo.createMeeting({ source: "mic", language: "en" });
    repo.insertSegment({
      meetingId: failedOnceMeeting.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 2500,
      text: "Priya confirmed the staging milestone.",
    });
    repo.setStatus(failedOnceMeeting.id, "notes_failed");
    db.close();

    let mode: "fail" | "succeed" = "fail";
    let releaseSecondRun: (() => void) | undefined;

    const app = await buildApp(env, {
      createLlmProvider: () => ({
        name: "fake-regen-llm",
        async generateJson() {
          if (mode === "fail") {
            throw new SyntaxError("RAW_MODEL_OUTPUT_MUST_NOT_LEAK_XYZ");
          }
          if (releaseSecondRun) {
            await new Promise<void>((resolve) => {
              const release = releaseSecondRun;
              releaseSecondRun = undefined;
              setTimeout(() => {
                release?.();
                resolve();
              }, 35);
            });
          }
          return {
            title: "Updated Good Title",
            summary: "Fresh regenerated summary.",
            decisions: ["Launch Friday morning"],
            actionItems: [{ text: "Verify staging", owner: "Priya" }],
          } as never;
        },
        async generateText() {
          return "";
        },
      }),
    });

    try {
      // 404 for unknown meeting
      expect(
        (await app.inject({ method: "POST", url: "/api/meetings/missing/regenerate" })).statusCode,
      ).toBe(404);

      // Create an active recording meeting after startup so recovery doesn't finalize it first.
      const createLiveRes = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic" },
      });
      const recordingMeeting = createLiveRes.json() as { id: string };

      // 409 while still recording
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/meetings/${recordingMeeting.id}/regenerate`,
          })
        ).statusCode,
      ).toBe(409);

      // 400 when 0 segments exist
      expect(
        (await app.inject({ method: "POST", url: `/api/meetings/${zeroSegMeeting.id}/regenerate` }))
          .statusCode,
      ).toBe(400);

      // Non-destructive failure on a meeting that already had good notes -> keeps status "done" + old notes, sets lastNotesError
      const failRegen = await app.inject({
        method: "POST",
        url: `/api/meetings/${doneMeeting.id}/regenerate`,
      });
      expect(failRegen.statusCode).toBe(202);
      expect(failRegen.json()).toEqual({ id: doneMeeting.id, status: "finalizing" });

      let afterFail = (
        await app.inject({ method: "GET", url: `/api/meetings/${doneMeeting.id}` })
      ).json();
      for (let i = 0; i < 40 && afterFail.status === "finalizing"; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        afterFail = (
          await app.inject({ method: "GET", url: `/api/meetings/${doneMeeting.id}` })
        ).json();
      }
      expect(afterFail.status).toBe("done");
      expect(afterFail.title).toBe("Original Good Title");
      expect(afterFail.summary).toBe(
        "Original good summary that must survive a failed regenerate.",
      );
      expect(afterFail.decisions).toEqual([
        {
          id: expect.any(String),
          meetingId: doneMeeting.id,
          text: "Keep existing checklist",
        },
      ]);
      expect(afterFail.lastNotesError).toBe("SyntaxError");
      expect(afterFail.lastNotesError).not.toContain("RAW_MODEL_OUTPUT_MUST_NOT_LEAK_XYZ");

      // Shared view omits internal lastNotesError field
      const sharedRes = await app.inject({ method: "GET", url: `/api/shared/${shareToken}` });
      expect(sharedRes.statusCode).toBe(200);
      expect(Object.hasOwn(sharedRes.json(), "lastNotesError")).toBe(false);

      // Successful regenerate clears lastNotesError and updates notes; concurrent click gets 409
      mode = "succeed";
      releaseSecondRun = () => {};
      const okRegen = await app.inject({
        method: "POST",
        url: `/api/meetings/${doneMeeting.id}/regenerate`,
      });
      expect(okRegen.statusCode).toBe(202);

      const concurrentRegen = await app.inject({
        method: "POST",
        url: `/api/meetings/${doneMeeting.id}/regenerate`,
      });
      expect(concurrentRegen.statusCode).toBe(409);

      let afterOk = (
        await app.inject({ method: "GET", url: `/api/meetings/${doneMeeting.id}` })
      ).json();
      for (let i = 0; i < 40 && afterOk.status === "finalizing"; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        afterOk = (
          await app.inject({ method: "GET", url: `/api/meetings/${doneMeeting.id}` })
        ).json();
      }
      expect(afterOk.status).toBe("done");
      expect(afterOk.title).toBe("Updated Good Title");
      expect(afterOk.lastNotesError).toBeNull();

      // Retry from notes_failed succeeds -> transitions to done with generated notes
      const retryFailed = await app.inject({
        method: "POST",
        url: `/api/meetings/${failedOnceMeeting.id}/regenerate`,
      });
      expect(retryFailed.statusCode).toBe(202);
      let recovered = (
        await app.inject({ method: "GET", url: `/api/meetings/${failedOnceMeeting.id}` })
      ).json();
      for (let i = 0; i < 40 && recovered.status === "finalizing"; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        recovered = (
          await app.inject({ method: "GET", url: `/api/meetings/${failedOnceMeeting.id}` })
        ).json();
      }
      expect(recovered.status).toBe("done");
      expect(recovered.title).toBe("Updated Good Title");
    } finally {
      await app.close();
    }
  });

  it("returns 404 for share link and exports and empty search after DELETE /api/meetings/:id", async () => {
    const { dbPath, audioDir, env } = makeTestHarness();
    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });

    const meeting = repo.createMeeting({
      source: "mic",
      language: "en",
      title: "DeleteCascadeCheck",
    });
    repo.insertSegment({
      meetingId: meeting.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 1200,
      text: "UniqueDeleteCascadeTerm in transcript",
    });
    repo.setNotes(meeting.id, {
      title: "DeleteCascadeCheck",
      summary: "Notes before delete.",
      decisions: [],
      actionItems: [],
    });
    const shareToken = repo.createShareToken(meeting.id);
    db.close();

    const app = await buildApp(env);
    try {
      expect(
        (await app.inject({ method: "GET", url: `/api/shared/${shareToken}` })).statusCode,
      ).toBe(200);
      expect(
        (await app.inject({ method: "GET", url: `/api/meetings/${meeting.id}/export.md` }))
          .statusCode,
      ).toBe(200);
      expect(
        (await app.inject({ method: "GET", url: `/api/meetings/${meeting.id}/export.pdf` }))
          .statusCode,
      ).toBe(200);
      expect(
        (await app.inject({ method: "GET", url: "/api/search?q=UniqueDeleteCascadeTerm" })).json()
          .results,
      ).toHaveLength(1);

      expect(
        (await app.inject({ method: "DELETE", url: `/api/meetings/${meeting.id}` })).statusCode,
      ).toBe(204);

      expect(
        (await app.inject({ method: "GET", url: `/api/shared/${shareToken}` })).statusCode,
      ).toBe(404);
      expect(
        (await app.inject({ method: "GET", url: `/api/meetings/${meeting.id}/export.md` }))
          .statusCode,
      ).toBe(404);
      expect(
        (await app.inject({ method: "GET", url: `/api/meetings/${meeting.id}/export.pdf` }))
          .statusCode,
      ).toBe(404);
      const afterSearch = await app.inject({
        method: "GET",
        url: "/api/search?q=UniqueDeleteCascadeTerm",
      });
      expect(afterSearch.statusCode).toBe(200);
      expect(afterSearch.json().results).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("supports demo flag, title updates with FTS re-index, and safe speaker renames across responses & exports", async () => {
    const { dbPath, audioDir, env } = makeTestHarness();
    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir });

    const created = repo.createMeeting({
      source: "mic",
      language: "en",
      title: "Initial Phase 6 Sync",
      isDemo: true,
    });
    repo.insertSegment({
      meetingId: created.id,
      idx: 0,
      speaker: "Speaker 1",
      startMs: 0,
      endMs: 2500,
      text: "Opening checklist item",
    });
    repo.insertSegment({
      meetingId: created.id,
      idx: 1,
      speaker: "Speaker 2",
      startMs: 3000,
      endMs: 5500,
      text: "Confirmed deploy target",
    });
    repo.setNotes(created.id, {
      title: "Initial Phase 6 Sync",
      summary: "Speaker 1 and Speaker 2 confirmed deploy target.",
      decisions: ["Deploy Friday"],
      actionItems: [{ text: "Send notes", owner: "Speaker 1" }],
      status: "done",
    });
    const token = repo.createShareToken(created.id);
    db.close();

    const app = await buildApp(env);
    try {
      // Demo flag exposed on create, list, detail, and shared view
      const postDemo = await app.inject({
        method: "POST",
        url: "/api/meetings",
        payload: { consent: true, source: "mic", demo: true },
      });
      expect(postDemo.statusCode).toBe(201);
      const createdApiId = postDemo.json().id as string;
      const apiDetail = await app.inject({
        method: "GET",
        url: `/api/meetings/${createdApiId}`,
      });
      expect(apiDetail.json().isDemo).toBe(true);

      const listRes = await app.inject({ method: "GET", url: "/api/meetings" });
      expect(listRes.statusCode).toBe(200);
      expect(listRes.json().meetings.find((m: { id: string }) => m.id === created.id).isDemo).toBe(
        true,
      );

      const sharedBefore = await app.inject({ method: "GET", url: `/api/shared/${token}` });
      expect(sharedBefore.statusCode).toBe(200);
      expect(sharedBefore.json().isDemo).toBe(true);

      // Update title with sanitization + FTS update
      const renameTitle = await app.inject({
        method: "PATCH",
        url: `/api/meetings/${created.id}`,
        payload: { title: "  \u202ERenamed Phase6 Boardroom\u200B  " },
      });
      expect(renameTitle.statusCode).toBe(200);
      expect(renameTitle.json().title).toBe("Renamed Phase6 Boardroom");

      const searchNew = await app.inject({
        method: "GET",
        url: "/api/search?q=Boardroom",
      });
      expect(searchNew.statusCode).toBe(200);
      expect(searchNew.json().results).toHaveLength(1);

      // Reject prototype-pollution keys, unknown speakers, conflicts, and empty titles
      const protoRes = await app.inject({
        method: "PATCH",
        url: `/api/meetings/${created.id}`,
        payload: JSON.parse('{"speakerNames":{"constructor":"Bad","__proto__":"Bad"}}'),
      });
      expect(protoRes.statusCode).toBe(400);

      const unknownSpeakerRes = await app.inject({
        method: "PATCH",
        url: `/api/meetings/${created.id}`,
        payload: { speakerNames: { "Speaker 99": "Ghost" } },
      });
      expect(unknownSpeakerRes.statusCode).toBe(400);

      const conflictDefaultRes = await app.inject({
        method: "PATCH",
        url: `/api/meetings/${created.id}`,
        payload: { speakerNames: { "Speaker 1": "speaker 2" } },
      });
      expect(conflictDefaultRes.statusCode).toBe(400);

      const emptyTitleRes = await app.inject({
        method: "PATCH",
        url: `/api/meetings/${created.id}`,
        payload: { title: "\u202E\u200B  " },
      });
      expect(emptyTitleRes.statusCode).toBe(400);

      // Rename Speaker 1 -> "Alice *Lead*" and verify duplicate check against Alice
      const renameSpk = await app.inject({
        method: "PATCH",
        url: `/api/meetings/${created.id}`,
        payload: { speakerNames: { "Speaker 1": "Alice *Lead*" } },
      });
      expect(renameSpk.statusCode).toBe(200);
      expect(renameSpk.json().speakerNames).toEqual({ "Speaker 1": "Alice *Lead*" });

      const dupCaseRes = await app.inject({
        method: "PATCH",
        url: `/api/meetings/${created.id}`,
        payload: { speakerNames: { "Speaker 2": "alice *lead*" } },
      });
      expect(dupCaseRes.statusCode).toBe(400);

      // Markdown export reflects Demo source ("Simulated"), renamed speaker in transcript & action item owner
      const mdRes = await app.inject({
        method: "GET",
        url: `/api/meetings/${created.id}/export.md`,
      });
      expect(mdRes.statusCode).toBe(200);
      expect(mdRes.body.startsWith("Demo recording (simulated conversation)\n")).toBe(true);
      expect(mdRes.body).toContain("- **Source:** Simulated");
      expect(mdRes.body).not.toContain("Microphone");
      expect(mdRes.body).toContain("- [ ] Send notes (Alice \\*Lead\\*)");
      expect(mdRes.body).toContain("**[00:00] Alice \\*Lead\\*:** Opening checklist item");

      // Null resets custom speaker name back to default
      const resetRes = await app.inject({
        method: "PATCH",
        url: `/api/meetings/${created.id}`,
        payload: { speakerNames: { "Speaker 1": null } },
      });
      expect(resetRes.statusCode).toBe(200);
      expect(resetRes.json().speakerNames).toEqual({});
    } finally {
      await app.close();
    }
  });
});
