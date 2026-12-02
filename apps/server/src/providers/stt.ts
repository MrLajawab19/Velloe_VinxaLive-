import type { SttResult } from "@vinxa/shared";

export type { SttResult };

export interface SttSession {
  sendAudio(chunk: Buffer): void; // 16 kHz, mono, PCM16 little-endian
  on(event: "partial", cb: (r: SttResult) => void): void; // interim text, may change
  on(event: "final", cb: (r: SttResult) => void): void; // committed text
  on(event: "error", cb: (e: Error) => void): void;
  on(event: "close", cb: () => void): void;
  close(): Promise<void>;
}

export interface SttProvider {
  name: string;
  supportsDiarization: boolean;
  createSession(opts: { language: string }): Promise<SttSession>;
}
