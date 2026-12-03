import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection.js";
import { createMeetingRepository } from "../db/repository.js";
import { SEED_MEETING_IDS, seedDemoMeetings } from "../db/seed.js";

const tempDirs: string[] = [];

function makeTempDb(): { databasePath: string; audioDir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vinxa-seed-test-"));
  tempDirs.push(dir);
  const databasePath = path.join(dir, "vinxa.db");
  const audioDir = path.join(dir, "audio");
  fs.mkdirSync(audioDir, { recursive: true });
  return { databasePath, audioDir };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Demo database seed script", () => {
  it("refuses to run when NODE_ENV=production", () => {
    const { databasePath, audioDir } = makeTempDb();
    expect(() => seedDemoMeetings({ databasePath, audioDir, nodeEnv: "production" })).toThrow(
      /production/i,
    );
  });

  it("seeds idempotently twice, preserves non-demo meetings, indexes Hindi+English text, and recreates deleted seeds", async () => {
    const { databasePath, audioDir } = makeTempDb();

    // Create a pre-existing non-demo meeting
    const dbPre = openDatabase(databasePath);
    const repoPre = createMeetingRepository(dbPre, { audioDir });
    const nonDemo = repoPre.createMeeting({
      source: "mic",
      language: "en",
      title: "User Real Meeting",
      isDemo: false,
    });
    repoPre.setStatus(nonDemo.id, "done");
    dbPre.close();

    // First run
    const first = seedDemoMeetings({ databasePath, audioDir, nodeEnv: "development" });
    expect(first.createdCount).toBe(SEED_MEETING_IDS.length);
    expect(first.skippedCount).toBe(0);
    expect(first.totalCount).toBe(SEED_MEETING_IDS.length + 1);

    // Second run is idempotent with zero new inserts
    const second = seedDemoMeetings({ databasePath, audioDir, nodeEnv: "development" });
    expect(second.createdCount).toBe(0);
    expect(second.skippedCount).toBe(SEED_MEETING_IDS.length);
    expect(second.totalCount).toBe(SEED_MEETING_IDS.length + 1);

    // Verify seeded flags, status, non-demo preservation, and Hindi/English search
    const dbCheck = openDatabase(databasePath);
    try {
      const repo = createMeetingRepository(dbCheck, { audioDir });
      const meetings = repo.listMeetings();
      expect(meetings).toHaveLength(SEED_MEETING_IDS.length + 1);

      const userRow = repo.getMeeting(nonDemo.id);
      expect(userRow?.isDemo).toBe(false);
      expect(userRow?.title).toBe("User Real Meeting");

      for (const id of SEED_MEETING_IDS) {
        const seeded = repo.getMeeting(id);
        expect(seeded?.isDemo).toBe(true);
        expect(seeded?.status).toBe("done");
        expect(seeded?.segments.length).toBeGreaterThan(0);
      }

      const hindiSearch = repo.searchMeetings("समीक्षा", 10);
      expect(hindiSearch.some((hit) => hit.meetingId === SEED_MEETING_IDS[1])).toBe(true);

      // Deleting one seeded meeting lets a subsequent seed recreate only that row
      await repo.hardDeleteMeeting(SEED_MEETING_IDS[0]);
    } finally {
      dbCheck.close();
    }

    const third = seedDemoMeetings({ databasePath, audioDir, nodeEnv: "development" });
    expect(third.createdCount).toBe(1);
    expect(third.skippedCount).toBe(SEED_MEETING_IDS.length - 1);
    expect(third.totalCount).toBe(SEED_MEETING_IDS.length + 1);
  });
});
