import type { SttResult } from "@vinxa/shared";
import { describe, expect, it } from "vitest";
import { MockSttProvider } from "../providers/mock-stt.js";

describe("MockSttProvider", () => {
  it("replays fixture utterances word by word, emitting partials then finals in order", async () => {
    const provider = new MockSttProvider({ wordDelayMs: 2, utteranceGapMs: 5 });
    const session = await provider.createSession({ language: "en" });

    const events: Array<{ kind: "partial" | "final"; result: SttResult }> = [];

    await new Promise<void>((resolve, reject) => {
      session.on("partial", (r) => events.push({ kind: "partial", result: r }));
      session.on("final", (r) => events.push({ kind: "final", result: r }));
      session.on("error", reject);
      session.on("close", () => resolve());
      session.sendAudio(Buffer.alloc(3200));
    });

    const partials = events.filter((e) => e.kind === "partial");
    const finals = events.filter((e) => e.kind === "final");

    expect(partials.length).toBeGreaterThan(finals.length);
    expect(finals.length).toBeGreaterThanOrEqual(3);

    // Verify multiple speakers exist in the fixture playback
    const speakers = new Set(finals.map((f) => f.result.speaker));
    expect(speakers.size).toBeGreaterThanOrEqual(2);

    // Verify timestamps are monotonic across finals and each final follows partials for its speaker
    let prevStartMs = -1;
    for (const finalEvent of finals) {
      expect(finalEvent.result.startMs).toBeGreaterThanOrEqual(prevStartMs);
      expect(finalEvent.result.endMs).toBeGreaterThan(finalEvent.result.startMs);
      prevStartMs = finalEvent.result.startMs;

      const finalIdx = events.indexOf(finalEvent);
      expect(finalIdx).toBeGreaterThan(0);
      const preceding = events[finalIdx - 1];
      expect(preceding?.kind).toBe("partial");
      expect(preceding?.result.speaker).toBe(finalEvent.result.speaker);
      expect(preceding?.result.text).toBe(finalEvent.result.text);
    }
  });

  it("stops emitting when closed early", async () => {
    const provider = new MockSttProvider({ wordDelayMs: 50, utteranceGapMs: 50 });
    const session = await provider.createSession({ language: "en" });

    let closed = false;
    session.on("close", () => {
      closed = true;
    });

    await session.close();
    expect(closed).toBe(true);
  });
});
