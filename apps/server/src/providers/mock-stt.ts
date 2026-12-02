import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { REPO_ROOT } from "../env.js";
import type { SttProvider, SttResult, SttSession } from "./stt.js";

const FixtureUtteranceSchema = z.object({
  speaker: z.string().min(1),
  startMs: z.number().nonnegative(),
  endMs: z.number().nonnegative(),
  text: z.string().min(1),
});

const FixtureTranscriptSchema = z.array(FixtureUtteranceSchema).min(1);
type FixtureUtterance = z.infer<typeof FixtureUtteranceSchema>;

export interface MockSttOptions {
  fixturePath?: string;
  wordDelayMs?: number;
  utteranceGapMs?: number;
}

class MockSttSession implements SttSession {
  private readonly emitter = new EventEmitter();
  private readonly utterances: FixtureUtterance[];
  private readonly wordDelayMs: number;
  private readonly utteranceGapMs: number;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(utterances: FixtureUtterance[], wordDelayMs: number, utteranceGapMs: number) {
    this.utterances = utterances;
    this.wordDelayMs = wordDelayMs;
    this.utteranceGapMs = utteranceGapMs;

    // Schedule playback on the next tick so callers can attach listeners immediately after createSession().
    this.scheduleNext(0, 0, this.wordDelayMs);
  }

  sendAudio(_chunk: Buffer): void {
    // Mock STT replays the deterministic fixture timeline regardless of incoming PCM bytes.
  }

  on(event: "partial", cb: (r: SttResult) => void): void;
  on(event: "final", cb: (r: SttResult) => void): void;
  on(event: "error", cb: (e: Error) => void): void;
  on(event: "close", cb: () => void): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, cb: (...args: any[]) => void): void {
    this.emitter.on(event, cb);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.emitter.emit("close");
  }

  private scheduleNext(utteranceIdx: number, wordIdx: number, delayMs: number): void {
    if (this.closed) {
      return;
    }
    this.timer = setTimeout(() => {
      this.step(utteranceIdx, wordIdx);
    }, delayMs);
  }

  private step(utteranceIdx: number, wordIdx: number): void {
    if (this.closed) {
      return;
    }
    const utterance = this.utterances[utteranceIdx];
    if (!utterance) {
      void this.close();
      return;
    }

    const words = utterance.text.trim().split(/\s+/);
    const totalWords = words.length;
    const isLastWord = wordIdx >= totalWords - 1;
    const partialText = words.slice(0, wordIdx + 1).join(" ");
    const progress = (wordIdx + 1) / totalWords;
    const currentEndMs = Math.round(
      utterance.startMs + (utterance.endMs - utterance.startMs) * progress,
    );

    this.emitter.emit("partial", {
      text: partialText,
      startMs: utterance.startMs,
      endMs: currentEndMs,
      speaker: utterance.speaker,
      confidence: 0.92,
    } satisfies SttResult);

    if (isLastWord) {
      this.emitter.emit("final", {
        text: utterance.text,
        startMs: utterance.startMs,
        endMs: utterance.endMs,
        speaker: utterance.speaker,
        confidence: 0.98,
      } satisfies SttResult);

      if (utteranceIdx + 1 < this.utterances.length) {
        this.scheduleNext(utteranceIdx + 1, 0, this.utteranceGapMs);
      } else {
        void this.close();
      }
      return;
    }

    this.scheduleNext(utteranceIdx, wordIdx + 1, this.wordDelayMs);
  }
}

/**
 * Mock STT provider that replays fixtures/sample-transcript.json word by word.
 */
export class MockSttProvider implements SttProvider {
  public readonly name = "mock";
  public readonly supportsDiarization = true;
  private readonly fixturePath: string;
  private readonly wordDelayMs: number;
  private readonly utteranceGapMs: number;

  constructor(options: MockSttOptions = {}) {
    this.fixturePath =
      options.fixturePath ?? path.resolve(REPO_ROOT, "fixtures", "sample-transcript.json");
    this.wordDelayMs = options.wordDelayMs ?? 120;
    this.utteranceGapMs = options.utteranceGapMs ?? 300;
  }

  async createSession(_opts: { language: string }): Promise<SttSession> {
    const raw = await fs.promises.readFile(this.fixturePath, "utf-8");
    const utterances = FixtureTranscriptSchema.parse(JSON.parse(raw));
    return new MockSttSession(utterances, this.wordDelayMs, this.utteranceGapMs);
  }
}
