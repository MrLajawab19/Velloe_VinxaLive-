import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const OUTPUT_PATH = path.resolve(REPO_ROOT, "fixtures", "sample.wav");

const SAMPLE_RATE = 16000;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const DURATION_SECONDS = 10;
const TOTAL_SAMPLES = SAMPLE_RATE * DURATION_SECONDS;
const DATA_SIZE = TOTAL_SAMPLES * CHANNELS * (BITS_PER_SAMPLE / 8);

function createWavBuffer(): Buffer {
  const buffer = Buffer.alloc(44 + DATA_SIZE);

  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + DATA_SIZE, 4);
  buffer.write("WAVE", 8, "ascii");

  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16); // PCM fmt chunk size
  buffer.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  buffer.writeUInt16LE(CHANNELS, 22);
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(SAMPLE_RATE * CHANNELS * (BITS_PER_SAMPLE / 8), 28); // ByteRate
  buffer.writeUInt16LE(CHANNELS * (BITS_PER_SAMPLE / 8), 32); // BlockAlign
  buffer.writeUInt16LE(BITS_PER_SAMPLE, 34);

  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(DATA_SIZE, 40);

  // Subtle 440 Hz tone at low amplitude so the WAV file carries deterministic PCM16LE audio.
  for (let i = 0; i < TOTAL_SAMPLES; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE) * 1600);
    buffer.writeInt16LE(sample, 44 + i * 2);
  }

  return buffer;
}

fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
fs.writeFileSync(OUTPUT_PATH, createWavBuffer());
console.log(`Generated ${OUTPUT_PATH} (${DURATION_SECONDS}s, 16 kHz, mono, PCM16LE)`);
