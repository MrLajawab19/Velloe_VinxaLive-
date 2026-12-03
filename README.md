# Vinxa Live

Browser-based AI meeting notetaker built for **Escape Velocity Hackathon 2.0**.

> Phase 6: Demo mode fallback, deterministic seeding (`npm run seed`), inline title & speaker renaming, server health gate, accessibility, and demo runbook.

## Prerequisites

- **Node.js** 22+ (tested on Node `v24.13.1`)
- **npm** 10+

## Setup

1. Install dependencies from the repository root:

   ```bash
   npm install
   ```

2. Create a local environment file from `.env.example`:

   **PowerShell:**

   ```powershell
   Copy-Item .env.example .env
   ```

   **cmd / bash:**

   ```bash
   cp .env.example .env
   ```

   By default `STT_PROVIDER=mock` and `LLM_PROVIDER=mock`, so no external API keys are required.

## Run

Start both the Fastify server (`http://localhost:4000`) and Next.js web app (`http://localhost:3000`):

```bash
npm run dev
```

- Server health check: `http://localhost:4000/api/health` → `{"status":"ok"}`
- Web app: `http://localhost:3000` (displays `Server connected` when the API is reachable)

## Sharing & Same-Wi-Fi LAN Demo Setup

By default `PUBLIC_BASE_URL=http://localhost:3000` generates links that only resolve on the same machine. To share read-only notes with another device (phone or judge laptop) on the same Wi-Fi network, or via a tunnel/hosted URL:

1. Find your machine's LAN IP address (for example `192.168.1.42`) or hosted HTTPS domain.
2. Set both `WEB_ORIGIN` and `PUBLIC_BASE_URL` (and `NEXT_PUBLIC_API_URL` if viewers/tabs load from another origin, though `/shared/[token]` fetches server-side via `API_INTERNAL_URL`) in `.env`:
   ```env
   WEB_ORIGIN=http://192.168.1.42:3000
   PUBLIC_BASE_URL=http://192.168.1.42:3000
   API_INTERNAL_URL=http://127.0.0.1:4000
   ```
3. Start the apps bound to `0.0.0.0`:
   ```bash
   npm run dev:lan
   ```

> **Secure context note:** Browsers require a secure context (`http://localhost` or `https://...`) for `navigator.mediaDevices.getUserMedia` / `getDisplayMedia`. Perform live recording on `http://localhost:3000` (or behind an HTTPS tunnel), while the **read-only `/shared/[token]` page** works cleanly over plain LAN HTTP on any device on the same Wi-Fi.

## Workspace Scripts

| Script                    | Description                                                             |
| ------------------------- | ----------------------------------------------------------------------- |
| `npm run dev`             | Build `@vinxa/shared` and start server + web in watch mode              |
| `npm run dev:lan`         | Build `@vinxa/shared` and bind server + web on `0.0.0.0` for LAN access |
| `npm run typecheck`       | Typecheck `packages/shared`, `apps/server`, and `apps/web`              |
| `npm run lint`            | Run ESLint across the monorepo                                          |
| `npm test`                | Run Vitest across all workspace projects                                |
| `npm run build`           | Build `packages/shared`, `apps/server`, and `apps/web`                  |
| `npm run sim`             | Stream `fixtures/sample.wav` over WebSocket and verify DB               |
| `npm run check:providers` | Smoke-check configured cloud STT and LLM credentials                    |
| `npm run measure-latency` | Stream a WAV over WebSocket and append p50/p95/max to `docs/LATENCY.md` |
| `npm run seed`            | Idempotently seed 3 `Demo (simulated)` meetings (refuses production)    |

To seed demo data (or re-create any deleted seed meeting):

```bash
npm run seed
```

To simulate a `demo=true` WebSocket session via CLI:

```bash
npm run sim -- --demo
```

## Stream Simulator & Latency Measurement

With `npm run dev` running in one terminal, stream the 10-second 16 kHz mono PCM16 fixture over the live WebSocket path:

```bash
npm run sim
```

You can also pass a custom 16 kHz mono PCM16 WAV file:

```bash
npm run sim -- fixtures/sample.wav
```

To measure transcription lag (`wallClockElapsedMs - transcriptEndMs`) and append `p50`, `p95`, and `max` to `docs/LATENCY.md`:

```bash
npm run measure-latency -- fixtures/sample.wav
```

To convert any audio clip (for example an MP3 or M4A recording) into a 16 kHz mono PCM16 WAV file in `fixtures/private/` (gitignored) for real-speech latency testing:

```bash
ffmpeg -i input.mp3 -ar 16000 -ac 1 -c:a pcm_s16le fixtures/private/speech-sample.wav
```

## Real Providers

By default Vinxa Live runs with `STT_PROVIDER=mock` and `LLM_PROVIDER=mock` so everything works offline with zero API keys. When switching to cloud providers:

1. **Configure `.env`:**
   - Speech-to-text: set `STT_PROVIDER=deepgram` and `STT_API_KEY=<your key>`.
   - Notes generation: set `LLM_PROVIDER` to `gemini`, `openai`, or `anthropic`, set `LLM_API_KEY=<your key>`, and set `LLM_MODEL=<current fast model from your provider's docs>` (required; optional `LLM_ENDPOINT` overrides the vendor base URL).
   - Optional credit-safety limit: `MAX_RECORDING_MINUTES=120` (1–600; automatically finalizes a stream when reached).
2. **Verify credentials safely before recording:**
   ```bash
   npm run check:providers
   ```
   Unconfigured mock providers print `mock (skipped)`; active cloud providers print `OK` or `FAIL (<errorClass>)` without exposing keys, prompts, or outputs.
3. **Switch back to offline mock mode anytime:** set `STT_PROVIDER=mock` and `LLM_PROVIDER=mock` (or leave them blank in `.env`).
4. **What data leaves the machine:** live 16 kHz mono audio chunks stream over TLS WebSocket to the configured STT provider, and assembled transcript text is sent over HTTPS to the configured LLM provider. See [docs/PRIVACY.md](file:///D:/Velloe/docs/PRIVACY.md).

## Notes Status Flow

Vinxa Live decouples transcript persistence from LLM notes generation so stopping a recording is instantaneous:

1. **WebSocket `done` (`{ type: "status", state: "done" }`):** Sent immediately after all final transcript segments are persisted to SQLite, right before the WebSocket closes.
2. **Meeting `status: "finalizing"`:** While the background `NotesJobManager` (max 2 concurrent jobs) generates structured notes (title, summary, decisions, action items), `GET /api/meetings/:id` reports `"finalizing"` and `/meetings/[id]` polls every 2 seconds. Meetings with zero transcript segments skip the LLM and move directly to `"done"`.
3. **Meeting `status: "done"` or `"notes_failed"`:** Once validated notes are written atomically (and FTS-indexed), status becomes `"done"`. If generation fails after 1 retry on a meeting without prior notes, status becomes `"notes_failed"` while keeping the transcript intact and searchable; if good notes already existed during `POST /api/meetings/:id/regenerate`, previous notes remain intact as `"done"` and `lastNotesError` is populated until the next successful regeneration.

## Repository Layout

- `apps/web` — Next.js App Router + TypeScript + Tailwind CSS
- `apps/server` — Fastify + `@fastify/websocket` + SQLite + provider adapters + notes pipeline
- `apps/stt-sidecar` — Placeholder for optional local Whisper sidecar (Phase 3b)
- `packages/shared` — Shared zod schemas and TypeScript types (`@vinxa/shared`)
- `fixtures/` — Sample conversation transcript and `sample.wav` for mock/simulator runs
- `scripts/` — Stream simulator (`simulate-stream.ts`) and WAV fixture generator
- `docs/` — Project documentation (`DEPENDENCIES.md`, `DEMO_RUNBOOK.md`, `MANUAL_TEST.md`, `PRIVACY.md`)
