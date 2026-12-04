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
  isBrowserCaptureSupported,
  isDisplayMediaSupported,
  Pcm16Resampler,
  requestMicStream,
  requestTabStream,
  startAudioCapture,
} from "../audio";
import {
  formatActiveSourceLabel,
  formatTimestampMmSs,
  getConsentCopy,
  getLatencyBadgeTone,
} from "../format";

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

describe("consent guard & capture copy", () => {
  it("blocks mic, tab (getDisplayMedia), and mixed audio capture unless consented === true", async () => {
    expect(() => assertConsentGiven(false)).toThrow(/consent is required/i);
    expect(() => assertConsentGiven(true)).not.toThrow();

    let getUserMediaCalled = false;
    let getDisplayMediaCalled = false;
    const originalNavigator = globalThis.navigator;

    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: async () => {
            getUserMediaCalled = true;
            throw new Error("Should not call getUserMedia");
          },
          getDisplayMedia: async () => {
            getDisplayMediaCalled = true;
            throw new Error("Should not call getDisplayMedia");
          },
        },
      },
    });

    try {
      await expect(requestMicStream(false)).rejects.toThrow(/consent is required/i);
      await expect(requestTabStream(false)).rejects.toThrow(/consent is required/i);
      await expect(
        startAudioCapture({
          source: "both",
          consented: false,
          onChunk: () => {},
        }),
      ).rejects.toThrow(/consent is required/i);
      expect(getUserMediaCalled).toBe(false);
      expect(getDisplayMediaCalled).toBe(false);
    } finally {
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: originalNavigator,
      });
    }
  });

  it("renders source-specific consent copy mentioning shared browser tab audio when tab or both is selected", () => {
    const micCopy = getConsentCopy("mic");
    const tabCopy = getConsentCopy("tab");
    const bothCopy = getConsentCopy("both");

    expect(micCopy).toContain("microphone");
    expect(micCopy).not.toContain("shared browser tab");

    expect(tabCopy).toContain("shared browser tab");
    expect(tabCopy).toContain("other participants' voices");

    expect(bothCopy).toContain("microphone");
    expect(bothCopy).toContain("shared browser tab");
    expect(bothCopy).toContain("other participants' voices");
  });

  it("includes plain-language post-recording speaker refinement consent copy for every capture source", () => {
    for (const source of ["mic", "tab", "both"] as const) {
      const copy = getConsentCopy(source);
      expect(copy).toContain("sent to the speech provider a second time after Stop");
      expect(copy).toContain("only in server memory");
      expect(copy).toContain("never stored");
    }
  });

  it("formats active source labels and p95 latency badge tones", () => {
    expect(formatActiveSourceLabel("mic")).toBe("Microphone");
    expect(formatActiveSourceLabel("tab")).toBe("Tab");
    expect(formatActiveSourceLabel("both")).toBe("Mic + Tab");
    expect(formatActiveSourceLabel("both", { mic: false, tab: true })).toBe("Tab");
    expect(formatActiveSourceLabel("both", { mic: true, tab: false })).toBe("Microphone");

    expect(getLatencyBadgeTone(1199)).toBe("green");
    expect(getLatencyBadgeTone(1200)).toBe("amber");
    expect(getLatencyBadgeTone(2000)).toBe("amber");
    expect(getLatencyBadgeTone(2001)).toBe("red");
  });

  it("checks browser capture and display media capability safely with mocked globals", () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

    try {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {
          AudioContext: function MockAudioContext() {},
          AudioWorkletNode: function MockAudioWorkletNode() {},
        },
      });
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          mediaDevices: {
            getUserMedia: async () => ({}),
            getDisplayMedia: async () => ({}),
          },
        },
      });

      expect(isBrowserCaptureSupported()).toBe(true);
      expect(isDisplayMediaSupported()).toBe(true);

      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          mediaDevices: {
            getUserMedia: async () => ({}),
          },
        },
      });
      expect(isBrowserCaptureSupported()).toBe(true);
      expect(isDisplayMediaSupported()).toBe(false);

      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {},
      });
      expect(isBrowserCaptureSupported()).toBe(false);
    } finally {
      if (originalWindow) {
        Object.defineProperty(globalThis, "window", originalWindow);
      } else {
        Reflect.deleteProperty(globalThis, "window");
      }
      if (originalNavigator) {
        Object.defineProperty(globalThis, "navigator", originalNavigator);
      } else {
        Reflect.deleteProperty(globalThis, "navigator");
      }
    }
  });

  it("contains zero dangerouslySetInnerHTML usages in apps/web source files", () => {
    const webSrcRoot = path.resolve(__dirname, "../..");
    const files: string[] = [];

    function walk(dir: string): void {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "__tests__" && entry.name !== "node_modules") {
            walk(full);
          }
        } else if (/\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) {
          files.push(full);
        }
      }
    }

    walk(webSrcRoot);
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const content = fs.readFileSync(file, "utf-8");
      expect(content).not.toContain("dangerouslySetInnerHTML");
    }
  });
});
