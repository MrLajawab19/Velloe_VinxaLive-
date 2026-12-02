const TARGET_SAMPLE_RATE = 16000;
const CHUNK_SAMPLES = 1600; // 100 ms at 16 kHz (3,200 bytes PCM16LE)

/**
 * Stateful linear-interpolation resampler converting mono Float32 audio to 16 kHz PCM16LE chunks.
 * Kept identical to Pcm16Resampler in apps/web/src/lib/audio.ts (verified by parity tests).
 */
class WorkletPcm16Resampler {
  constructor(
    inputSampleRate,
    targetSampleRate = TARGET_SAMPLE_RATE,
    chunkSamples = CHUNK_SAMPLES,
  ) {
    this.inputSampleRate = inputSampleRate;
    this.targetSampleRate = targetSampleRate;
    this.chunkSamples = chunkSamples;
    this.ratio = inputSampleRate / targetSampleRate;
    this.hasCarry = false;
    this.carrySample = 0;
    this.srcPos = 0;
    this.chunkBuffer = new ArrayBuffer(chunkSamples * 2);
    this.chunkView = new DataView(this.chunkBuffer);
    this.chunkOffset = 0;
  }

  processBlock(input) {
    const completedChunks = [];
    if (!input || input.length === 0) {
      return completedChunks;
    }

    const totalLen = input.length + (this.hasCarry ? 1 : 0);
    const getSample = (idx) => {
      if (this.hasCarry) {
        return idx === 0 ? this.carrySample : input[idx - 1];
      }
      return input[idx];
    };

    while (this.srcPos + 1 < totalLen) {
      const idx0 = Math.floor(this.srcPos);
      const frac = this.srcPos - idx0;
      const s0 = getSample(idx0);
      const s1 = getSample(idx0 + 1);
      const sample = s0 + (s1 - s0) * frac;
      const clamped = Math.max(-1, Math.min(1, sample));
      const scaled = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
      const int16 = Math.max(-32768, Math.min(32767, scaled));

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
}

class VinxaPcm16Processor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.resampler = new WorkletPcm16Resampler(sampleRate, TARGET_SAMPLE_RATE, CHUNK_SAMPLES);
  }

  process(inputs) {
    const inputChannels = inputs[0];
    if (!inputChannels || inputChannels.length === 0) {
      return true;
    }

    // Mix down to mono if more than one channel is provided.
    const channelCount = inputChannels.length;
    const frameLength = inputChannels[0].length;
    let mono;
    if (channelCount === 1) {
      mono = inputChannels[0];
    } else {
      mono = new Float32Array(frameLength);
      for (let i = 0; i < frameLength; i += 1) {
        let sum = 0;
        for (let ch = 0; ch < channelCount; ch += 1) {
          sum += inputChannels[ch][i];
        }
        mono[i] = sum / channelCount;
      }
    }

    const chunks = this.resampler.processBlock(mono);
    for (const chunk of chunks) {
      this.port.postMessage(chunk, [chunk]);
    }

    return true;
  }
}

registerProcessor("vinxa-pcm16-processor", VinxaPcm16Processor);
