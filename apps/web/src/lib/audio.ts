export const TARGET_SAMPLE_RATE = 16000;
export const CHUNK_SAMPLES = 1600;
export const CHUNK_BYTES = CHUNK_SAMPLES * 2; // 3,200 bytes = 100 ms of 16 kHz mono PCM16LE

/**
 * Guard ensuring microphone/audio capture can never begin before explicit user consent.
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

export interface MicCaptureController {
  stop: () => Promise<void>;
}

/**
 * Starts microphone capture via getUserMedia + AudioWorklet and emits ~100 ms PCM16LE buffers.
 * Enforces explicit consent before accessing navigator.mediaDevices.getUserMedia.
 */
export async function startMicCapture(options: {
  consented: boolean;
  onChunk: (pcm16Chunk: ArrayBuffer) => void;
  onTrackEnded?: () => void;
}): Promise<MicCaptureController> {
  assertConsentGiven(options.consented);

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

  const audioTrack = stream.getAudioTracks()[0];
  if (!audioTrack) {
    for (const track of stream.getTracks()) {
      track.stop();
    }
    throw new Error("No microphone audio track was found.");
  }

  let audioContext: AudioContext | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let silentGain: GainNode | null = null;
  let stopped = false;

  const stop = async (): Promise<void> => {
    if (stopped) {
      return;
    }
    stopped = true;
    audioTrack.onended = null;
    if (workletNode) {
      workletNode.port.onmessage = null;
      workletNode.disconnect();
    }
    if (sourceNode) {
      sourceNode.disconnect();
    }
    if (silentGain) {
      silentGain.disconnect();
    }
    for (const track of stream.getTracks()) {
      track.stop();
    }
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

    sourceNode = audioContext.createMediaStreamSource(stream);
    workletNode = new AudioWorkletNode(audioContext, "vinxa-pcm16-processor");
    silentGain = audioContext.createGain();
    silentGain.gain.value = 0;

    workletNode.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
      if (!stopped && event.data instanceof ArrayBuffer) {
        options.onChunk(event.data);
      }
    };

    // Route through a zero-gain node so Chrome/Edge keep pulling render quanta without speaker feedback.
    sourceNode.connect(workletNode);
    workletNode.connect(silentGain);
    silentGain.connect(audioContext.destination);

    audioTrack.onended = () => {
      if (!stopped) {
        options.onTrackEnded?.();
      }
    };

    return { stop };
  } catch (err) {
    await stop();
    throw err;
  }
}
