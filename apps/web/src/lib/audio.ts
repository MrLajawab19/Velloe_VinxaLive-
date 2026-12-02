import type { MeetingSource } from "@vinxa/shared";

export const TARGET_SAMPLE_RATE = 16000;
export const CHUNK_SAMPLES = 1600;
export const CHUNK_BYTES = CHUNK_SAMPLES * 2; // 3,200 bytes = 100 ms of 16 kHz mono PCM16LE

/**
 * Guard ensuring microphone or tab audio capture can never begin before explicit user consent.
 */
export function assertConsentGiven(consented: boolean): void {
  if (consented !== true) {
    throw new Error("Audio capture blocked: explicit user consent is required before capture.");
  }
}

/**
 * Checks whether the current browser supports getUserMedia and AudioWorklet capture.
 */
export function isBrowserCaptureSupported(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    return false;
  }
  const hasGetUserMedia = typeof navigator.mediaDevices?.getUserMedia === "function";
  const hasAudioWorklet =
    typeof window.AudioContext === "function" && typeof window.AudioWorkletNode === "function";
  return hasGetUserMedia && hasAudioWorklet;
}

/**
 * Checks whether the current browser supports getDisplayMedia for browser tab audio capture.
 */
export function isDisplayMediaSupported(): boolean {
  if (typeof navigator === "undefined") {
    return false;
  }
  return typeof navigator.mediaDevices?.getDisplayMedia === "function";
}

/**
 * Builds getDisplayMedia options with Chrome/MDN hints for browser tab audio capture.
 */
export function buildTabDisplayMediaOptions(): DisplayMediaStreamOptions {
  const supported =
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getSupportedConstraints === "function"
      ? (navigator.mediaDevices.getSupportedConstraints() as Record<string, boolean | undefined>)
      : {};

  const audioConstraints: Record<string, unknown> = {};
  if (supported.suppressLocalAudioPlayback) {
    audioConstraints.suppressLocalAudioPlayback = false;
  }
  if (supported.echoCancellation) {
    audioConstraints.echoCancellation = false;
  }
  if (supported.noiseSuppression) {
    audioConstraints.noiseSuppression = false;
  }
  if (supported.autoGainControl) {
    audioConstraints.autoGainControl = false;
  }

  const options: Record<string, unknown> = {
    video: {
      displaySurface: "browser",
    },
    audio: Object.keys(audioConstraints).length > 0 ? audioConstraints : true,
    systemAudio: "include",
    preferCurrentTab: false,
    selfBrowserSurface: "exclude",
  };

  return options as DisplayMediaStreamOptions;
}

/**
 * Converts a single normalized Float32 sample [-1, 1] to signed 16-bit integer [-32768, 32767].
 */
export function floatToPcm16Sample(sample: number): number {
  const clamped = Math.max(-1, Math.min(1, sample));
  const scaled = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
  return Math.max(-32768, Math.min(32767, scaled));
}

/**
 * Stateful linear-interpolation resampler converting mono Float32 audio to 16 kHz PCM16LE chunks.
 * Kept identical to WorkletPcm16Resampler in apps/web/public/audio-processor.js.
 */
export class Pcm16Resampler {
  private readonly ratio: number;
  private hasCarry = false;
  private carrySample = 0;
  private srcPos = 0;
  private chunkBuffer: ArrayBuffer;
  private chunkView: DataView;
  private chunkOffset = 0;

  constructor(
    inputSampleRate: number,
    private readonly targetSampleRate = TARGET_SAMPLE_RATE,
    private readonly chunkSamples = CHUNK_SAMPLES,
  ) {
    this.ratio = inputSampleRate / this.targetSampleRate;
    this.chunkBuffer = new ArrayBuffer(this.chunkSamples * 2);
    this.chunkView = new DataView(this.chunkBuffer);
  }

  processBlock(input: Float32Array): ArrayBuffer[] {
    const completedChunks: ArrayBuffer[] = [];
    if (input.length === 0) {
      return completedChunks;
    }

    const totalLen = input.length + (this.hasCarry ? 1 : 0);
    const getSample = (idx: number): number => {
      if (this.hasCarry) {
        return idx === 0 ? this.carrySample : (input[idx - 1] ?? 0);
      }
      return input[idx] ?? 0;
    };

    while (this.srcPos + 1 < totalLen) {
      const idx0 = Math.floor(this.srcPos);
      const frac = this.srcPos - idx0;
      const s0 = getSample(idx0);
      const s1 = getSample(idx0 + 1);
      const sample = s0 + (s1 - s0) * frac;
      const int16 = floatToPcm16Sample(sample);

      this.chunkView.setInt16(this.chunkOffset * 2, int16, true);
      this.chunkOffset += 1;

      if (this.chunkOffset >= this.chunkSamples) {
        completedChunks.push(this.chunkBuffer);
        this.chunkBuffer = new ArrayBuffer(this.chunkSamples * 2);
        this.chunkView = new DataView(this.chunkBuffer);
        this.chunkOffset = 0;
      }

      this.srcPos += this.ratio;
    }

    if (this.srcPos < totalLen) {
      this.carrySample = getSample(totalLen - 1);
      this.hasCarry = true;
      this.srcPos = this.srcPos - (totalLen - 1);
    } else {
      this.hasCarry = false;
      this.srcPos = this.srcPos - totalLen;
    }

    return completedChunks;
  }

  /**
   * Flushes any trailing buffered samples into a final shorter PCM16LE buffer.
   */
  flushPartial(): ArrayBuffer | null {
    if (this.chunkOffset === 0) {
      return null;
    }
    const partial = this.chunkBuffer.slice(0, this.chunkOffset * 2);
    this.chunkBuffer = new ArrayBuffer(this.chunkSamples * 2);
    this.chunkView = new DataView(this.chunkBuffer);
    this.chunkOffset = 0;
    return partial;
  }
}

/**
 * Pure helper downsampling mono Float32 samples into 16 kHz PCM16LE bytes (used in tests).
 */
export function downsampleAndConvertToPcm16(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate = TARGET_SAMPLE_RATE,
): Uint8Array {
  const resampler = new Pcm16Resampler(inputSampleRate, targetSampleRate, CHUNK_SAMPLES);
  const parts: Uint8Array[] = [];
  for (const chunk of resampler.processBlock(input)) {
    parts.push(new Uint8Array(chunk));
  }
  const tail = resampler.flushPartial();
  if (tail) {
    parts.push(new Uint8Array(tail));
  }

  const totalBytes = parts.reduce((acc, part) => acc + part.byteLength, 0);
  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

export interface CaptureController {
  stop: () => Promise<void>;
}

export interface SourceStatusChange {
  micActive: boolean;
  tabActive: boolean;
  notice: string;
}

function stopStreamTracks(stream: MediaStream | null): void {
  if (!stream) {
    return;
  }
  for (const track of stream.getTracks()) {
    track.onended = null;
    track.stop();
  }
}

/**
 * Requests microphone stream after verifying explicit user consent.
 */
export async function requestMicStream(consented: boolean): Promise<MediaStream> {
  assertConsentGiven(consented);
  if (!isBrowserCaptureSupported()) {
    throw new Error("Audio capture is not supported in this browser. Use desktop Chrome or Edge.");
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
    },
    video: false,
  });

  if (stream.getAudioTracks().length === 0) {
    stopStreamTracks(stream);
    throw new Error("No microphone audio track was found.");
  }
  return stream;
}

/**
 * Requests browser tab stream via getDisplayMedia after verifying explicit user consent.
 * Checks that at least one audio track exists; stops all tracks and throws otherwise.
 */
export async function requestTabStream(consented: boolean): Promise<MediaStream> {
  assertConsentGiven(consented);
  if (!isDisplayMediaSupported()) {
    throw new Error(
      "Browser tab capture is not supported in this browser. Use desktop Chrome or Edge.",
    );
  }

  const stream = await navigator.mediaDevices.getDisplayMedia(buildTabDisplayMediaOptions());
  if (stream.getAudioTracks().length === 0) {
    stopStreamTracks(stream);
    throw new Error(
      'No tab audio track was shared. Click "Try again", choose a Browser Tab, and make sure "Share tab audio" is checked.',
    );
  }

  return stream;
}

/**
 * Starts audio capture for "mic", "tab", or "both" using a single AudioContext and AudioWorklet.
 * Enforces explicit consent before calling getUserMedia or getDisplayMedia.
 */
export async function startAudioCapture(options: {
  source: MeetingSource;
  consented: boolean;
  onChunk: (pcm16Chunk: ArrayBuffer) => void;
  onSourceStatusChange?: (status: SourceStatusChange) => void;
  onAllSourcesEnded?: (reason: string) => void;
}): Promise<CaptureController> {
  assertConsentGiven(options.consented);

  if (!isBrowserCaptureSupported()) {
    throw new Error("Audio capture is not supported in this browser. Use desktop Chrome or Edge.");
  }

  const needsMic = options.source === "mic" || options.source === "both";
  const needsTab = options.source === "tab" || options.source === "both";

  let micStream: MediaStream | null = null;
  let tabStream: MediaStream | null = null;

  try {
    if (needsMic) {
      micStream = await requestMicStream(options.consented);
    }
    if (needsTab) {
      tabStream = await requestTabStream(options.consented);
    }
  } catch (err) {
    stopStreamTracks(micStream);
    stopStreamTracks(tabStream);
    throw err;
  }

  let audioContext: AudioContext | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let mixerNode: GainNode | null = null;
  let silentGain: GainNode | null = null;
  let micSource: MediaStreamAudioSourceNode | null = null;
  let tabSource: MediaStreamAudioSourceNode | null = null;
  let stopped = false;

  let micActive = Boolean(micStream);
  let tabActive = Boolean(tabStream);

  const stop = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    stopped = true;
    if (workletNode) {
      workletNode.port.onmessage = null;
      workletNode.disconnect();
    }
    if (micSource) {
      micSource.disconnect();
    }
    if (tabSource) {
      tabSource.disconnect();
    }
    if (mixerNode) {
      mixerNode.disconnect();
    }
    if (silentGain) {
      silentGain.disconnect();
    }
    stopStreamTracks(micStream);
    stopStreamTracks(tabStream);
    if (audioContext && audioContext.state !== "closed") {
      await audioContext.close();
    }
  };

  try {
    audioContext = new AudioContext();
    if (audioContext.state === "suspended") {
      await audioContext.resume();
    }

    await audioContext.audioWorklet.addModule("/audio-processor.js");

    mixerNode = audioContext.createGain();
    workletNode = new AudioWorkletNode(audioContext, "vinxa-pcm16-processor");
    silentGain = audioContext.createGain();
    silentGain.gain.value = 0;

    workletNode.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
      if (!stopped && event.data instanceof ArrayBuffer) {
        options.onChunk(event.data);
      }
    };

    if (micStream) {
      micSource = audioContext.createMediaStreamSource(micStream);
      micSource.connect(mixerNode);

      const handleMicEnded = () => {
        if (stopped || !micActive) {
          return;
        }
        micActive = false;
        micSource?.disconnect();
        stopStreamTracks(micStream);

        if (tabActive) {
          options.onSourceStatusChange?.({
            micActive: false,
            tabActive: true,
            notice: "Microphone disconnected — continuing with tab audio.",
          });
        } else {
          void stop().then(() => {
            options.onAllSourcesEnded?.(
              "Microphone disconnected. Any saved transcript segments have been kept.",
            );
          });
        }
      };

      for (const track of micStream.getAudioTracks()) {
        track.onended = handleMicEnded;
      }
    }

    if (tabStream) {
      // Connect only audio tracks from tabStream; keep video tracks unused so stopping them
      // cannot terminate tab audio capture on Chrome/Edge, while still listening for "ended".
      const tabAudioOnlyStream = new MediaStream(tabStream.getAudioTracks());
      tabSource = audioContext.createMediaStreamSource(tabAudioOnlyStream);
      tabSource.connect(mixerNode);

      const handleTabEnded = () => {
        if (stopped || !tabActive) {
          return;
        }
        tabActive = false;
        tabSource?.disconnect();
        stopStreamTracks(tabStream);

        if (micActive) {
          options.onSourceStatusChange?.({
            micActive: true,
            tabActive: false,
            notice: "Tab sharing stopped — continuing with microphone audio.",
          });
        } else {
          void stop().then(() => {
            options.onAllSourcesEnded?.(
              "Tab sharing stopped. Any saved transcript segments have been kept.",
            );
          });
        }
      };

      for (const track of tabStream.getTracks()) {
        track.onended = handleTabEnded;
      }
    }

    // Route through a zero-gain node so Chrome/Edge keep pulling render quanta without mic feedback.
    mixerNode.connect(workletNode);
    workletNode.connect(silentGain);
    silentGain.connect(audioContext.destination);

    return { stop };
  } catch (err) {
    await stop();
    throw err;
  }
}
