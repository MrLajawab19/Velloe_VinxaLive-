# Vinxa Live

Browser-based AI meeting notetaker built for **Escape Velocity Hackathon 2.0**.

**Core promise:** _"Open a tab. Start talking."_ Captures microphone or browser tab audio after explicit consent, streams live speaker-labeled transcription, generates structured summary notes when stopped, and lets you search, rename speakers, export to Markdown/PDF, share read-only links, or permanently delete recordings.

---

## Implemented Features

- **Landing page (`/`), Dashboard (`/dashboard`) & Consent-gated capture (`/record`):** Static offline-safe landing page at `/`, organized `/dashboard` workspace (`Recordings`, `Ask your meetings`, `How to use`), and source-specific consent confirmation required before `getUserMedia` (Microphone), `getDisplayMedia` (Browser tab), or mixed (`Mic + Tab` via Web Audio `AudioWorklet` -> 16 kHz mono PCM16LE).
- **Persistent recording indicators:** Live status pill, elapsed timer, browser tab title change (`● Recording — Vinxa Live`), and automatic cleanup on empty aborted setups.
- **Live speaker-labeled transcription & resilient WS reconnect:** Stream live partials (`[mm:ss] Speaker ?:` when unknown or the last known normalized speaker with a `Live` badge) and timestamped finals (`[mm:ss] Speaker N: ...`) over WebSocket (`/ws/meetings/:id/stream`) formatted consistently across live UI, meeting view, shared view, Markdown/PDF exports, Ask passages, and notes via one shared helper, with up to 30 s local buffering and 5 backoff reconnect attempts.
- **Demo Mode fallback & database seed:** Clearly labeled **Demo mode (simulated conversation, no microphone)** on `/record` and idempotent `npm run seed` (`3` sample meetings including mixed Hindi/English) using local mocks cleanly without calling external APIs.
- **Background AI notes (`NotesJobManager`):** Immediate stop -> SQLite persistence -> non-blocking structured notes (`title`, `summary`, `decisions`, `actionItems` with transcript-verified owners) with Zod validation, 1 retry, and non-destructive regeneration.
- **Library, folders, full-text search, Hybrid Vector RAG Q&A & exports:** Organize meetings into folders (`GET/POST/PATCH/DELETE /api/folders`), SQLite FTS5 keyword search with highlighted snippets (including Devanagari/Hindi), embedded **`sqlite-vec`** Vector DB (`rag_vec_idx` cosine `vec0` + `FTS5` Reciprocal Rank Fusion RAG) for grounded Q&A across a **single meeting**, a **specific folder of meetings**, or all meetings (`POST /api/ask`, `GET/DELETE /api/chat` per-thread history, mock `passages_only` fallback, rate-limited at 10 req/min), inline meeting title editing, safe per-meeting speaker renaming/resetting, and neutralized `.md` + static-OFL Unicode `.pdf` exports (`Noto Sans` + `Noto Sans Devanagari`).
- **Revocable sharing & verified hard delete:** 256-bit base64url `/shared/[token]` SSR read-only view, instant revocation, and transactional deletion across tables, FTS index, `secure_delete`, and WAL truncation.

---

## Tech Stack

- **Frontend:** Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS v4, Web Audio `AudioWorklet`
- **Backend:** Fastify 5, `@fastify/websocket`, SQLite (`better-sqlite3` + `FTS5` + `sqlite-vec` vector index), `pdfkit`
- **Shared validation & utilities:** `@vinxa/shared` (`zod`)
- **Testing & tooling:** Vitest, ESLint 9, Prettier, `tsx`

---

## Prerequisites

- **Node.js** 22+ (tested on Node `v24.13.1`)
- **npm** 10+ (tested on Windows 10/11 PowerShell)
- **Browser:** Latest desktop **Google Chrome** or **Microsoft Edge** for live capture (`getUserMedia` / `getDisplayMedia` + `AudioWorklet`)

---

## Quick Start (Mock Providers, Offline Ready)

By default, `STT_PROVIDER=mock` and `LLM_PROVIDER=mock` require zero API keys.

1. Clone and install dependencies:
   ```bash
   git clone <repo-url> vinxa-live
   cd vinxa-live
   npm install
   ```
   The repo's `.npmrc` sets `ignore-scripts=true` so `better-sqlite3` uses its bundled prebuilt binary; if `npm install` fails on your OS, tell us which OS and Node version.
2. Create a local environment file from `.env.example`:
   - **PowerShell:**
     ```powershell
     Copy-Item .env.example .env
     ```
   - **cmd / bash:**
     ```bash
     cp .env.example .env
     ```
3. _(Optional)_ Seed 3 sample demo meetings (safe to run repeatedly; refuses `NODE_ENV=production`):
   ```bash
   npm run seed
   ```
4. Start both the Fastify server (`http://localhost:4000`) and Next.js web app (`http://localhost:3000`):
   ```bash
   npm run dev
   ```
5. Open `http://localhost:3000` (static landing page) and click **Open dashboard** (`http://localhost:3000/dashboard`) in Chrome or Edge. Wait for `Server connected` and the `Mock providers` badge on `/dashboard`, then click **Start recording**.

---

## Real Cloud Providers

Set credentials in `.env` (never commit `.env`):

- **Speech-to-Text (`STT_PROVIDER=deepgram`):** Set `STT_API_KEY=<your Deepgram key>`. Uses Deepgram `/v1/listen` (`nova-3`, 16 kHz linear16, diarization, interim results) plus optional post-recording batch diarization (`SPEAKER_REFINEMENT=auto|off`, default `auto`, using `diarize_model=v2` with automatic HTTP `400` fallback to `diarize=true`).
- **Local Small LLM & Embeddings (`LLM_PROVIDER=ollama`):** Run private notes generation, transcript translation, and Hybrid Vector RAG Q&A completely locally with Ollama (no API key needed):
  ```powershell
  ollama pull qwen2.5:3b
  ollama pull nomic-embed-text
  ```
  Then set in `.env`:
  ```env
  LLM_PROVIDER=ollama
  LLM_MODEL=qwen2.5:3b
  OLLAMA_BASE_URL=http://127.0.0.1:11434
  EMBEDDING_PROVIDER=auto
  EMBEDDING_MODEL=nomic-embed-text
  ```
- **Cloud LLM (`LLM_PROVIDER=gemini | openai | anthropic`):** Set `LLM_API_KEY=<your key>`, set `LLM_MODEL=<model id from your provider's docs>`, and optionally override `LLM_ENDPOINT`. Used for structured notes, grounded Ask Q&A, and optional post-notes English transcript translation for non-English meetings (`hi` / `multi`, skipped automatically for English, mock, and Demo Mode).
- **Credit & RAM safety caps:** `MAX_RECORDING_MINUTES` (default `120`, range `1`–`600`); for post-recording refinement (`SPEAKER_REFINEMENT=auto`), server processes hold 16 kHz mono PCM16 frames strictly in memory (**~1.9 MB/min**) up to `SPEAKER_REFINEMENT_MAX_MINUTES` (default `30`) per session and `SPEAKER_REFINEMENT_MAX_TOTAL_MB` (default `256`) globally, releasing memory immediately when refinement completes, skips, fails, or cancels.

Before recording with real keys, smoke-check connectivity safely (prints `OK` or `FAIL (<errorClass>)` without leaking keys):

```bash
npm run check:providers
# Also verify post-recording diarization (sends 2s silent in-memory WAV; reports HTTP status + mode only)
npm run check:providers -- --refinement
# Verify all 3 spoken language modes ("en", "hi", "multi") against streaming & pre-recorded STT
npm run check:providers -- --languages
```

To switch back to offline mock mode anytime, set `STT_PROVIDER=mock` and `LLM_PROVIDER=mock` in `.env` and restart `npm run dev`.

### Troubleshooting Cloud Provider Environment

- **Existing shell variables override `.env`:** Server startup uses `dotenv.config(...)` without overriding existing environment variables (`override: false` default). If `LLM_PROVIDER`, `LLM_MODEL`, or `LLM_ENDPOINT` is already set in your OS or shell (`$env:LLM_MODEL` in PowerShell or exported variables in bash), changes in `.env` will not take effect until you unset or update the shell variable.
- **`LlmModelNotFoundError` (HTTP 404):** `LLM_MODEL` must be a bare model ID (for example `gemini-2.5-flash` without quotes or a `models/` prefix, both of which `env.ts` strips automatically) and `LLM_ENDPOINT` must omit trailing paths/slashes if left at the default. Run `npm run check:providers -- --debug` to inspect the resolved provider, normalized `[LLM_MODEL]`, request host/path (no secrets), and any shell-vs-`.env` variable conflicts.

---

## Tests, Simulator & Seed

With `npm run dev` running in another terminal:

```bash
# Run full automated test suite (Vitest across shared, server, web)
npm test

# Stream fixtures/sample.wav over live WebSocket and verify saved segments + notes
npm run sim

# Simulate a demo=true meeting over WebSocket
npm run sim -- --demo

# Measure transcription lag (wallClockElapsedMs - transcriptEndMs) and log to docs/LATENCY.md
npm run measure-latency -- fixtures/sample.wav

# Seed or restore missing deterministic demo meetings
npm run seed
```

When Demo Mode is selected on `/record`, Vinxa Live skips all microphone/tab APIs, sends `demo: true` on `POST /api/meetings`, displays `Demo (simulated), not your voice`, labels the source `Simulated` across UI and exports, and always uses mock providers even if cloud keys are configured.

---

## Same-Wi-Fi LAN Demo Notes

1. Set `WEB_ORIGIN=http://<YOUR_LAN_IP>:3000`, `PUBLIC_BASE_URL=http://<YOUR_LAN_IP>:3000`, and keep `API_INTERNAL_URL=http://127.0.0.1:4000` in `.env`.
2. Start bound to all interfaces:
   ```bash
   npm run dev:lan
   ```
3. **Important browser rule:** Live audio capture (`getUserMedia` / `getDisplayMedia`) requires a **secure context** (`http://localhost` or `https://`). Record from `http://localhost:3000` (or behind an HTTPS tunnel), while another phone/laptop on the same Wi-Fi can open `/shared/<token>` read-only over plain HTTP via `http://<YOUR_LAN_IP>:3000`.

---

## Project Structure

```text
apps/
  server/      Fastify REST + WebSocket API, SQLite + FTS5, providers, PDF export, seed
  web/         Next.js App Router UI, AudioWorklet resampler, SSR /shared/[token]
  stt-sidecar/ Placeholder directory for future local Whisper sidecar (not built)
packages/
  shared/      Zod schemas, TypeScript types, latency stats, Markdown export builder
fixtures/      Committed sample.wav & sample-transcript.json for mock/simulator runs
scripts/       CLI utilities (seed, simulate-stream, check-providers, measure-latency)
docs/          PRD, architecture, privacy, dependencies, manual test & demo runbook
```

---

## Scripts

| Script                    | Purpose                                                             |
| ------------------------- | ------------------------------------------------------------------- |
| `npm run dev`             | Build `@vinxa/shared` and start server + web on localhost           |
| `npm run dev:lan`         | Start server + web bound to `0.0.0.0` for same-Wi-Fi `/shared` demo |
| `npm run typecheck`       | Run TypeScript `--noEmit` across all workspaces                     |
| `npm run lint`            | Run ESLint across the repository (`react/no-danger` enforced)       |
| `npm test`                | Run all Vitest tests (`shared`, `server`, `web`)                    |
| `npm run build`           | Build production bundles for `shared`, `server`, and `web`          |
| `npm run sim`             | Stream `fixtures/sample.wav` over `/ws/meetings/:id/stream`         |
| `npm run check:providers` | Smoke-test active STT/LLM/bot credentials without leaking keys      |
| `npm run measure-latency` | Record p50/p95 lag sample into `docs/LATENCY.md`                    |
| `npm run seed`            | Idempotently insert 3 demo meetings (refuses `NODE_ENV=production`) |

---

## Known Limitations

- **Mock providers by default:** Real speech, meeting-bot, and LLM calls require configuring cloud credentials in `.env`; live cloud speech latency and real multi-speaker Google Meet bot attribution have not yet been benchmarked (`docs/LATENCY.md` currently holds mock replay only: `[FILL IN p50/p95 after real test]`).
- **Speaker attribution caveats:** Live Google Meet Bot attribution relies on separate platform participant streams (`use_separate_streams_when_available: true`) when supported; shared microphones or Google Meet Adaptive Audio may route multiple people through one participant ID, and `recallai_streaming` low-latency mode supports English only (`deepgram_streaming` requires Deepgram credentials in your Recall workspace and live verification).
- **Audio is streamed, not stored:** Audio frames stream to the active STT provider and are never persisted to disk (`POST /api/meetings/:id/audio` is not implemented). With live cloud providers and `SPEAKER_REFINEMENT=auto`, raw 16 kHz PCM16 (~1.9 MB/min) is held temporarily in server RAM only until post-recording speaker refinement finishes or is cancelled, up to configured per-session and global caps.
- **No user authentication:** Intended for local/single-operator hackathon use; anyone reaching the main API sees the library. Real Recall webhooks isolate public tunnel traffic onto `WEBHOOK_INGRESS_PORT` (`POST /api/webhooks/recall` only).
- **Desktop Chrome & Edge only:** Live capture relies on `AudioWorklet` and Chrome/Edge tab audio (`getDisplayMedia`); unsupported browsers see an incompatibility notice (Demo Mode remains usable).
- **Unbuilt stretch/secondary adapters:** `whisper-local` sidecar (`apps/stt-sidecar`), `assemblyai` / `azure` STT adapters, highlights UI/persistence, webhook action-item push, semantic/vector-embedding search (Ask uses SQLite FTS5 keyword + overlap retrieval), and multi-language auto-translation are not built.

---

## How This Was Built

Vinxa Live was developed iteratively using an AI coding assistant operating from a written product and technical specification (`VINXA_LIVE_SPEC.md`) across scoped build phases, with automated unit/integration checks run at each phase gate.

---

## License

- Repository license: **MIT License** (see [LICENSE](LICENSE), copyright 2026 Ayush Bardhani, Kaushal Sharma, Md. Faiz, Wishwa Pratap Chauhan).
- Third-party bundled assets (`Noto Sans` and `Noto Sans Devanagari` static fonts in `apps/server/assets/fonts/`) are licensed under the **SIL Open Font License 1.1** (`apps/server/assets/fonts/OFL.txt`). Package dependencies are documented in [docs/DEPENDENCIES.md](file:///D:/Velloe/docs/DEPENDENCIES.md).
