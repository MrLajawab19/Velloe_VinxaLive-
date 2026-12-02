# Vinxa Live

Browser-based AI meeting notetaker built for **Escape Velocity Hackathon 2.0**.

> Phase 3a: live transcription with mock STT, mic + browser tab + mixed audio capture, STT auto-reconnect with 30s buffering, and latency tooling.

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

## Workspace Scripts

| Script                    | Description                                                             |
| ------------------------- | ----------------------------------------------------------------------- |
| `npm run dev`             | Build `@vinxa/shared` and start server + web in watch mode              |
| `npm run typecheck`       | Typecheck `packages/shared`, `apps/server`, and `apps/web`              |
| `npm run lint`            | Run ESLint across the monorepo                                          |
| `npm test`                | Run Vitest across all workspace projects                                |
| `npm run build`           | Build `packages/shared`, `apps/server`, and `apps/web`                  |
| `npm run sim`             | Stream `fixtures/sample.wav` over WebSocket and verify DB               |
| `npm run measure-latency` | Stream a WAV over WebSocket and append p50/p95/max to `docs/LATENCY.md` |
| `npm run seed`            | Placeholder (`not implemented yet`, Phase 6)                            |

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

## Repository Layout

- `apps/web` — Next.js App Router + TypeScript + Tailwind CSS
- `apps/server` — Fastify + `@fastify/websocket` + provider adapters
- `apps/stt-sidecar` — Placeholder for optional local Whisper sidecar (Phase 3b)
- `packages/shared` — Shared zod schemas and TypeScript types (`@vinxa/shared`)
- `fixtures/` — Sample conversation transcript and `sample.wav` for mock/simulator runs
- `scripts/` — Stream simulator (`simulate-stream.ts`) and WAV fixture generator
- `docs/` — Project documentation (`DEPENDENCIES.md`, `MANUAL_TEST.md`)
