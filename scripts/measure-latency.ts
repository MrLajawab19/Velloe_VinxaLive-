import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeLagMs,
  CreateMeetingResponseSchema,
  RollingLatencyTracker,
  ServerWsMessageSchema,
} from "@vinxa/shared";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const EXPECTED_SAMPLE_RATE = 16000;
const EXPECTED_CHANNELS = 1;
const EXPECTED_BITS_PER_SAMPLE = 16;
const CHUNK_BYTES = 3200;
const CHUNK_INTERVAL_MS = 100;

function parsePcm16Mono16kWav(fileBuffer: Buffer): Buffer {
  if (fileBuffer.byteLength < 44) {
    throw new Error("Invalid WAV file: smaller than 44-byte header.");
  }
  if (
    fileBuffer.toString("ascii", 0, 4) !== "RIFF" ||
    fileBuffer.toString("ascii", 8, 12) !== "WAVE"
  ) {
    throw new Error("Invalid WAV file: missing RIFF/WAVE header.");
  }

  let offset = 12;
  let fmtFound = false;
  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let pcmData: Buffer | null = null;

  while (offset + 8 <= fileBuffer.byteLength) {
    const chunkId = fileBuffer.toString("ascii", offset, offset + 4);
    const chunkSize = fileBuffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkSize;
    if (dataEnd > fileBuffer.byteLength) {
      throw new Error(`Invalid WAV file: chunk "${chunkId}" extends past EOF.`);
    }

    if (chunkId === "fmt ") {
      fmtFound = true;
      audioFormat = fileBuffer.readUInt16LE(dataStart);
      numChannels = fileBuffer.readUInt16LE(dataStart + 2);
      sampleRate = fileBuffer.readUInt32LE(dataStart + 4);
      bitsPerSample = fileBuffer.readUInt16LE(dataStart + 14);
    } else if (chunkId === "data") {
      pcmData = fileBuffer.subarray(dataStart, dataEnd);
    }

    offset = dataEnd + (chunkSize % 2);
  }

  if (!fmtFound || !pcmData) {
    throw new Error("Invalid WAV file: missing fmt or data chunk.");
  }
  if (
    audioFormat !== 1 ||
    numChannels !== EXPECTED_CHANNELS ||
    sampleRate !== EXPECTED_SAMPLE_RATE ||
    bitsPerSample !== EXPECTED_BITS_PER_SAMPLE
  ) {
    throw new Error("WAV must be 16 kHz, mono, 16-bit PCM.");
  }
  return pcmData;
}

function getServerBaseUrl(): string {
  const raw =
    process.env.API_BASE_URL ?? process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";
  return raw.replace(/\/+$/, "");
}

function toWsUrl(httpBase: string, meetingId: string): string {
  const url = new URL(httpBase);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `/ws/meetings/${encodeURIComponent(meetingId)}/stream`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function closeWsCleanly(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) {
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(finish, 1000);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    ws.addEventListener("close", finish, { once: true });
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close(1000, "Latency check complete");
    }
  });
}

function appendLatencyReport(args: {
  timestamp: string;
  provider: string;
  wavName: string;
  samples: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}): void {
  const reportPath = path.resolve(REPO_ROOT, "docs", "LATENCY.md");
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });

  if (!fs.existsSync(reportPath)) {
    fs.writeFileSync(
      reportPath,
      [
        "# Transcription Latency Measurements",
        "",
        "Lag is measured as `wallClockElapsedMs - transcriptEndMs` from first audio chunk sent.",
        "",
        "| Timestamp | Provider | Fixture | Samples | p50 (ms) | p95 (ms) | Max (ms) | Notes |",
        "| --- | --- | --- | ---: | ---: | ---: | ---: | --- |",
        "",
      ].join("\n"),
    );
  }

  const fmt = (v: number | null) => (v === null ? "n/a" : String(Math.round(v)));
  const note =
    args.provider === "mock"
      ? "Mock fixture replay (synthetic timeline, not real speech lag)"
      : "Real-time stream measurement";
  const line = `| ${args.timestamp} | ${args.provider} | ${args.wavName} | ${args.samples} | ${fmt(args.p50Ms)} | ${fmt(args.p95Ms)} | ${fmt(args.maxMs)} | ${note} |\n`;
  fs.appendFileSync(reportPath, line, "utf-8");
}

async function main(): Promise<void> {
  const argPath = process.argv[2];
  const wavPath = argPath
    ? path.isAbsolute(argPath)
      ? argPath
      : path.resolve(REPO_ROOT, argPath)
    : path.resolve(REPO_ROOT, "fixtures", "sample.wav");

  if (!fs.existsSync(wavPath)) {
    throw new Error(`WAV file not found: ${wavPath}`);
  }

  const pcmData = parsePcm16Mono16kWav(fs.readFileSync(wavPath));
  const baseUrl = getServerBaseUrl();

  const createRes = await fetch(`${baseUrl}/api/meetings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ consent: true, source: "mic", language: "en" }),
  });
  if (!createRes.ok) {
    throw new Error(`POST /api/meetings failed (${createRes.status})`);
  }

  const { id: meetingId } = CreateMeetingResponseSchema.parse(await createRes.json());
  const ws = new WebSocket(toWsUrl(baseUrl, meetingId));
  ws.binaryType = "arraybuffer";

  let provider = "unknown";
  let firstAudioSentAt: number | null = null;
  const tracker = new RollingLatencyTracker(500);

  let resolveLive!: () => void;
  let rejectLive!: (err: Error) => void;
  const livePromise = new Promise<void>((res, rej) => {
    resolveLive = res;
    rejectLive = rej;
  });

  let resolveDone!: () => void;
  let rejectDone!: (err: Error) => void;
  const donePromise = new Promise<void>((res, rej) => {
    resolveDone = res;
    rejectDone = rej;
  });

  ws.addEventListener("open", () => {
    ws.send(JSON.stringify({ type: "start", language: "en" }));
  });

  ws.addEventListener("error", () => {
    const err = new Error("WebSocket error during latency measurement");
    rejectLive(err);
    rejectDone(err);
  });

  ws.addEventListener("message", (event) => {
    if (typeof event.data !== "string") {
      return;
    }
    const parsed = ServerWsMessageSchema.safeParse(JSON.parse(event.data));
    if (!parsed.success) {
      return;
    }

    const msg = parsed.data;
    if (msg.type === "ready") {
      provider = msg.provider ?? "unknown";
      return;
    }
    if (msg.type === "status") {
      if (msg.state === "live") {
        resolveLive();
      } else if (msg.state === "done") {
        resolveDone();
      } else if (msg.state === "error") {
        const err = new Error(msg.message ?? "Stream error");
        rejectLive(err);
        rejectDone(err);
      }
      return;
    }
    if ((msg.type === "partial" || msg.type === "final") && firstAudioSentAt !== null) {
      const lagMs = computeLagMs(performance.now() - firstAudioSentAt, msg.endMs);
      tracker.push(lagMs);
    }
  });

  ws.addEventListener("close", () => {
    resolveDone();
  });

  try {
    await livePromise;

    if (provider === "mock") {
      console.warn(
        'WARNING: STT provider is "mock". Mock replays a fixed timeline unrelated to real audio; lag values reflect fixture offsets rather than live speech latency.',
      );
    }

    for (let offset = 0; offset < pcmData.byteLength; offset += CHUNK_BYTES) {
      if (ws.readyState !== WebSocket.OPEN) {
        break;
      }
      const end = Math.min(offset + CHUNK_BYTES, pcmData.byteLength);
      if (firstAudioSentAt === null) {
        firstAudioSentAt = performance.now();
      }
      ws.send(pcmData.subarray(offset, end));
      await sleep(CHUNK_INTERVAL_MS);
    }

    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "stop" }));
    }

    await donePromise;
  } finally {
    await closeWsCleanly(ws);
  }

  const stats = tracker.snapshot();
  console.log(
    `Latency (${provider}): samples=${stats.count} p50=${stats.p50Ms !== null ? Math.round(stats.p50Ms) : "n/a"}ms p95=${stats.p95Ms !== null ? Math.round(stats.p95Ms) : "n/a"}ms max=${stats.maxMs !== null ? Math.round(stats.maxMs) : "n/a"}ms`,
  );

  appendLatencyReport({
    timestamp: new Date().toISOString(),
    provider,
    wavName: path.basename(wavPath),
    samples: stats.count,
    p50Ms: stats.p50Ms,
    p95Ms: stats.p95Ms,
    maxMs: stats.maxMs,
  });
}

main().catch((err: unknown) => {
  console.error(`MEASURE-LATENCY FAIL: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
