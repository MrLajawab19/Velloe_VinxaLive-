import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  assertConsentGiven,
  CHUNK_BYTES,
  downsampleAndConvertToPcm16,
  floatToPcm16Sample,
  Pcm16Resampler,
} from "../audio";
import { formatTimestampMmSs } from "../format";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKLET_PATH = path.resolve(__dirname, "../../../public/audio-processor.js");

interface WorkletInstance {
  port: {
    postMessage: (msg: ArrayBuffer) => void;
  };
  process: (inputs: Float32Array[][]) => boolean;
}

function loadWorkletProcessor(inputSampleRate: number): {
  instance: WorkletInstance;
  chunks: Buffer[];
} {
  const code = fs.readFileSync(WORKLET_PATH, "utf-8");
  const chunks: Buffer[] = [];
  let RegisteredCtor: (new () => WorkletInstance) | null = null;

  class MockAudioWorkletProcessor {
    port = {
      postMessage: (msg: ArrayBuffer) => {
        chunks.push(Buffer.from(msg));
      },
    };
  }

  const context = vm.createContext({
    sampleRate: inputSampleRate,
    AudioWorkletProcessor: MockAudioWorkletProcessor,
    registerProcessor: (_name: string, ctor: new () => WorkletInstance) => {
      RegisteredCtor = ctor;
    },
    Float32Array,
    ArrayBuffer,
    DataView,
    Math,
  });

  vm.runInContext(code, context);
  if (!RegisteredCtor) {
    throw new Error("Worklet did not call registerProcessor");
  }
  const ProcessorClass = RegisteredCtor as new () => WorkletInstance;
  return { instance: new ProcessorClass(), chunks };
}

describe("audio resampling & PCM16 conversion", () => {
  it("converts known Float32 samples to clamped Int16 little-endian bytes", () => {
    expect(floatToPcm16Sample(0)).toBe(0);
    expect(floatToPcm16Sample(1)).toBe(32767);
    expect(floatToPcm16Sample(-1)).toBe(-32768);
    expect(floatToPcm16Sample(1.5)).toBe(32767);
    expect(floatToPcm16Sample(-1.5)).toBe(-32768);

    const input = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const bytes = downsampleAndConvertToPcm16(input, 16000, 16000);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(bytes.byteLength).toBe(8); // 4 samples before trailing carry sample
    expect(view.getInt16(0, true)).toBe(0);
    expect(view.getInt16(2, true)).toBe(16384);
    expect(view.getInt16(4, true)).toBe(-16384);
    expect(view.getInt16(6, true)).toBe(32767);
  });

  it("emits 3200-byte (100 ms) chunks from Pcm16Resampler", () => {
    const resampler = new Pcm16Resampler(48000, 16000, 1600);
    // 1 second of 48 kHz audio = 48000 samples -> 16000 output samples -> 10 chunks (last sample carries).
    const oneSecond = new Float32Array(48000);
    for (let i = 0; i < oneSecond.length; i += 1) {
      oneSecond[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
    }

    const chunks = resampler.processBlock(oneSecond);
    expect(chunks.length).toBeGreaterThanOrEqual(9);
    for (const chunk of chunks) {
      expect(chunk.byteLength).toBe(CHUNK_BYTES);
    }
  });

  it.each([
    { rate: 48000, label: "48 kHz (integer 3:1 ratio)" },
    { rate: 44100, label: "44.1 kHz (non-integer 2.75625:1 ratio)" },
    { rate: 22050, label: "22.05 kHz (non-integer 1.378125:1 ratio)" },
  ])(
    "produces byte-for-byte identical chunks between audio-processor.js and Pcm16Resampler at $label",
    ({ rate }) => {
      const { instance, chunks: workletChunks } = loadWorkletProcessor(rate);
      const tsResampler = new Pcm16Resampler(rate);
      const tsChunks: Buffer[] = [];

      // Simulate ~0.35s of Web Audio 128-sample render quanta so multiple 3200-byte chunks emit.
      const totalInputSamples = Math.ceil(rate * 0.35);
      const fullInput = new Float32Array(totalInputSamples);
      for (let i = 0; i < totalInputSamples; i += 1) {
        fullInput[i] = Math.sin((2 * Math.PI * 330 * i) / rate) * 0.7;
      }

      for (let offset = 0; offset < fullInput.length; offset += 128) {
        const block = fullInput.subarray(offset, Math.min(offset + 128, fullInput.length));
        const keepAlive = instance.process([[block]]);
        expect(keepAlive).toBe(true);
        for (const chunk of tsResampler.processBlock(block)) {
          tsChunks.push(Buffer.from(chunk));
        }
      }

      expect(workletChunks.length).toBeGreaterThanOrEqual(2);
      expect(workletChunks.length).toBe(tsChunks.length);

      for (let i = 0; i < workletChunks.length; i += 1) {
        expect(workletChunks[i]?.byteLength).toBe(CHUNK_BYTES);
        expect(workletChunks[i]?.equals(tsChunks[i]!)).toBe(true);
      }
    },
  );
});

describe("formatTimestampMmSs", () => {
  it("formats millisecond offsets to mm:ss", () => {
    expect(formatTimestampMmSs(0)).toBe("00:00");
    expect(formatTimestampMmSs(-500)).toBe("00:00");
    expect(formatTimestampMmSs(59000)).toBe("00:59");
    expect(formatTimestampMmSs(65000)).toBe("01:05");
    expect(formatTimestampMmSs(3661000)).toBe("61:01");
  });
});

describe("consent guard", () => {
  it("blocks audio capture unless consented === true", () => {
    expect(() => assertConsentGiven(false)).toThrow(/consent is required/i);
    expect(() => assertConsentGiven(true)).not.toThrow();
  });
});
