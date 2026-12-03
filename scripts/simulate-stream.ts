import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CreateMeetingResponseSchema,
  MeetingDetailSchema,
  ServerWsMessageSchema,
} from "@vinxa/shared";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const EXPECTED_SAMPLE_RATE = 16000;
const EXPECTED_CHANNELS = 1;
const EXPECTED_BITS_PER_SAMPLE = 16;
const CHUNK_BYTES = 3200; // 100 ms of 16 kHz mono PCM16LE
const CHUNK_INTERVAL_MS = 100;

/**
 * Parses a WAV file by hand and enforces 16 kHz, mono, PCM16LE format.
 */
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
      if (chunkSize < 16) {
        throw new Error("Invalid WAV file: fmt chunk is too short.");
      }
      fmtFound = true;
      audioFormat = fileBuffer.readUInt16LE(dataStart);
      numChannels = fileBuffer.readUInt16LE(dataStart + 2);
      sampleRate = fileBuffer.readUInt32LE(dataStart + 4);
      bitsPerSample = fileBuffer.readUInt16LE(dataStart + 14);
    } else if (chunkId === "data") {
      pcmData = fileBuffer.subarray(dataStart, dataEnd);
    }

    // RIFF chunks are word-aligned (padded to even byte boundary).
    offset = dataEnd + (chunkSize % 2);
  }

  if (!fmtFound || !pcmData) {
    throw new Error("Invalid WAV file: missing fmt or data chunk.");
  }
  if (audioFormat !== 1) {
    throw new Error(`Unsupported WAV format (${audioFormat}): expected PCM (1).`);
  }
  if (numChannels !== EXPECTED_CHANNELS) {
    throw new Error(`Unsupported channel count (${numChannels}): expected mono (1).`);
  }
  if (sampleRate !== EXPECTED_SAMPLE_RATE) {
    throw new Error(`Unsupported sample rate (${sampleRate} Hz): expected 16000 Hz.`);
  }
  if (bitsPerSample !== EXPECTED_BITS_PER_SAMPLE) {
    throw new Error(`Unsupported bit depth (${bitsPerSample}-bit): expected 16-bit PCM.`);
  }
  if (pcmData.byteLength === 0) {
    throw new Error("Invalid WAV file: data chunk is empty.");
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

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const isDemo = rawArgs.includes("--demo");
  const argPath = rawArgs.find((arg) => !arg.startsWith("--"));
  const wavPath = argPath
    ? path.isAbsolute(argPath)
      ? argPath
      : path.resolve(REPO_ROOT, argPath)
    : path.resolve(REPO_ROOT, "fixtures", "sample.wav");

  if (!fs.existsSync(wavPath)) {
    throw new Error(`WAV file not found: ${wavPath}`);
  }

  const wavBytes = fs.readFileSync(wavPath);
  const pcmData = parsePcm16Mono16kWav(wavBytes);
  const baseUrl = getServerBaseUrl();

  console.log(
    `Loaded ${wavPath} (${pcmData.byteLength} PCM bytes, 16 kHz mono PCM16LE${isDemo ? ", demo=true" : ""})`,
  );

  const createRes = await fetch(`${baseUrl}/api/meetings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      consent: true,
      source: "mic",
      language: "en",
      ...(isDemo ? { demo: true } : {}),
    }),
  });

  if (!createRes.ok) {
    throw new Error(`POST /api/meetings failed (${createRes.status}): ${await createRes.text()}`);
  }

  const { id: meetingId } = CreateMeetingResponseSchema.parse(await createRes.json());
  const wsUrl = toWsUrl(baseUrl, meetingId);
  console.log(`Created meeting ${meetingId}; connecting to ${wsUrl}`);

  const ws = new WebSocket(wsUrl);
  ws.binaryType = "arraybuffer";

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
    const err = new Error("WebSocket error during stream simulation.");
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
    if (msg.type === "status") {
      console.log(`[status] ${msg.state}${msg.message ? `: ${msg.message}` : ""}`);
      if (msg.state === "live") {
        resolveLive();
      } else if (msg.state === "done") {
        resolveDone();
      } else if (msg.state === "error") {
        const err = new Error(msg.message ?? "Server returned stream error");
        rejectLive(err);
        rejectDone(err);
      }
      return;
    }

    if (msg.type === "partial") {
      console.log(`[partial] ${msg.speaker} (${msg.startMs}ms): ${msg.text}`);
      return;
    }

    if (msg.type === "final") {
      console.log(`[final]   ${msg.speaker} (${msg.startMs}ms-${msg.endMs}ms): ${msg.text}`);
    }
  });

  ws.addEventListener("close", () => {
    resolveDone();
  });

  try {
    await livePromise;

    // Stream 100 ms PCM16LE chunks in real time.
    for (let offset = 0; offset < pcmData.byteLength; offset += CHUNK_BYTES) {
      if (ws.readyState !== WebSocket.OPEN) {
        break;
      }
      const end = Math.min(offset + CHUNK_BYTES, pcmData.byteLength);
      const slice = pcmData.subarray(offset, end);
      ws.send(slice);
      await sleep(CHUNK_INTERVAL_MS);
    }

    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "stop" }));
    }

    await donePromise;
  } finally {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close(1000, "Simulator complete");
    }
    if (ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1000);
        if (typeof timer.unref === "function") {
          timer.unref();
        }
        ws.addEventListener("close", () => resolve(), { once: true });
      });
    }
  }

  // Poll GET /api/meetings/:id up to 60 seconds until background notes generation finishes.
  const pollDeadline = Date.now() + 60_000;
  let detail = null;
  while (Date.now() < pollDeadline) {
    const detailRes = await fetch(`${baseUrl}/api/meetings/${encodeURIComponent(meetingId)}`);
    if (!detailRes.ok) {
      throw new Error(`GET /api/meetings/${meetingId} failed (${detailRes.status})`);
    }
    const candidate = MeetingDetailSchema.parse(await detailRes.json());
    if (candidate.status === "done" || candidate.status === "notes_failed") {
      detail = candidate;
      break;
    }
    await sleep(500);
  }

  if (!detail) {
    throw new Error("Timed out after 60s waiting for meeting status to leave finalizing.");
  }
  if (detail.status !== "done") {
    throw new Error(
      `Expected final meeting status "done", got "${detail.status}" (${detail.lastNotesError ?? "unknown"})`,
    );
  }
  if (detail.segments.length === 0) {
    throw new Error("Expected at least 1 persisted segment, got 0.");
  }
  if (!detail.title.trim() || !detail.summary?.trim()) {
    throw new Error("Expected generated title and summary to be non-empty.");
  }

  let prevStartMs = -1;
  const speakers = new Set<string>();
  for (const seg of detail.segments) {
    if (!seg.speaker) {
      throw new Error(`Segment ${seg.id} is missing speaker label.`);
    }
    if (seg.startMs < prevStartMs) {
      throw new Error(
        `Timestamps not non-decreasing: segment ${seg.idx} startMs=${seg.startMs} < ${prevStartMs}`,
      );
    }
    prevStartMs = seg.startMs;
    speakers.add(seg.speaker);
  }

  console.log(
    `SIM PASS: meeting=${detail.id} demo=${String(detail.isDemo)} status=${detail.status} segments=${detail.segments.length} speakers=${Array.from(speakers).join(", ")}`,
  );
  console.log(`Title: ${detail.title}`);
  console.log(`Summary: ${detail.summary}`);
  console.log(`Decisions (${detail.decisions.length}):`);
  for (const d of detail.decisions) {
    console.log(`  - ${d.text}`);
  }
  console.log(`Action items (${detail.actionItems.length}):`);
  for (const a of detail.actionItems) {
    console.log(`  - ${a.text} [${a.owner ?? "Unassigned"}]`);
  }
}

main().catch((err: unknown) => {
  console.error(`SIM FAIL: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
