# Vinxa Live — Architecture

Vinxa Live is a TypeScript monorepo (`apps/web`, `apps/server`, `packages/shared`) using Next.js App Router, Fastify + WebSocket, and SQLite (with FTS5).

## 1. End-to-End Flow & Trust Boundaries

External third-party cloud APIs are explicitly marked **`EXTERNAL`**. Vinxa Live sends **audio only** to the configured STT provider and **assembled transcript text only** to the configured LLM provider. Vinxa Live does **not** write recorded audio files to disk; all saved state lives in a single local SQLite database file (`DATABASE_PATH`).

```mermaid
flowchart TD
  Browser["Browser Client - Chrome or Edge"]
  Worklet["AudioWorklet 16 kHz mono PCM16LE"]
  FastifyWS["Fastify WS /ws/meetings/:id/stream"]
  Resilient["ResilientSttSession 30s buffer"]
  STT["EXTERNAL STT Provider - Deepgram API or Local Mock"]
  SQLite["Local SQLite + FTS5 - No audio files on disk"]
  NotesMgr["NotesJobManager - Max 2 workers"]
  LLM["EXTERNAL LLM Provider - Gemini, OpenAI, Anthropic, or Local Mock"]
  Exports["Fastify REST Exports - Markdown and PDF"]
  ShareSSR["Next.js SSR /shared/token - Read-only"]

  Browser -->|"1. POST /api/meetings consent=true"| SQLite
  Browser -->|"Mic / Tab / Both Audio"| Worklet
  Worklet -->|"2. Binary 100 ms PCM frames"| FastifyWS
  FastifyWS -->|"3. Forward audio"| Resilient
  Resilient -->|"4a. Live 16 kHz audio stream"| STT
  STT -->|"4b. Partials and Finals"| FastifyWS
  FastifyWS -->|"5a. Partial and Final WS messages"| Browser
  FastifyWS -->|"5b. Final segments on arrival"| SQLite
  FastifyWS -->|"6. Enqueue on stop or close"| NotesMgr
  SQLite -->|"7. Read transcript lines"| NotesMgr
  NotesMgr -->|"8a. Nonce-delimited transcript text"| LLM
  LLM -->|"8b. Validated JSON notes"| NotesMgr
  NotesMgr -->|"9. Atomic write and FTS index"| SQLite
  SQLite -->|"10. On-demand generation"| Exports
  SQLite -->|"11. GET /api/shared/token"| ShareSSR
```

### Plain-Text Diagram (ASCII Fallback)

```text
+-----------------------------------------------------------------------+
| Browser (Desktop Chrome / Edge)                                       |
|  1. Explicit Consent Click -> POST /api/meetings (stores consent_at)  |
|  2. Mic (getUserMedia) / Tab (getDisplayMedia) -> AudioContext mix    |
|     -> AudioWorklet resamples to 16 kHz mono PCM16LE (~3200 B / 100ms)|
|     (In Demo Mode: skips media APIs completely; WS starts simulation) |
|  3. Renders partials/finals, elapsed timer, latency badge (live STT)  |
+------------------------------+----------------------------------------+
                               | WebSocket (/ws/meetings/:id/stream)
                               | Binary PCM frames + start/stop JSON
                               v
+-----------------------------------------------------------------------+
| Fastify API Server (apps/server)                                      |
|  - WS Stream Route -> resolveProviders(meeting) -> ResilientSttSession|
|      |                                                                |
|      +--> [EXTERNAL: STT API (Deepgram TLS WS)]  <-- receives AUDIO   |
|      |    (or in-process MockSttProvider when mock or isDemo=true)    |
|      v                                                                |
|  - Persists finalized segments + Speaker N normalization to SQLite    |
|  - On stop/close: sets WS state="done", closes WS immediately, and    |
|    enqueues NotesJobManager (max 2 concurrent jobs)                   |
|      |                                                                |
|      +--> [EXTERNAL: LLM API (Gemini/OpenAI/Anthropic HTTPS)]         |
|      |    <-- receives TRANSCRIPT TEXT only (nonce-delimited)         |
|      |    (or in-process MockLlmProvider when mock or isDemo=true)    |
|      v                                                                |
  - REST API: /api/meetings, /api/search, /api/ask, /api/chat, /export.md,
              /export.pdf, /regenerate, /share, DELETE hard-delete, /api/health
+------------------------------+----------------------------------------+
                               |
          +--------------------+--------------------+
          |                                         |
          v                                         v
+-------------------------------+     +---------------------------------+
| Local Storage (SQLite file)   |     | Next.js Web App (apps/web)      |
|  - meetings (is_demo, meta)   |     |  - Library & FTS5 search (/)    |
|  - segments, decisions        |     |  - Capture & Demo Mode (/record)|
|  - action_items, speaker_names|     |  - Meeting detail & rename      |
|  - highlights (table present) |     |  - SSR /shared/[token] viewer   |
|  - search_idx (FTS5 index)    |     |    (fetches via API_INTERNAL_URL) |
|  - NO audio stored on disk    |     +---------------------------------+
+-------------------------------+
```

---

## 2. Components

- **`apps/web` (Next.js 16 App Router, React 19, Tailwind CSS v4):** Static offline landing page (`/`), organized app dashboard with library, FTS5 search, Ask chat history, and help guide (`/dashboard`), capture + Demo Mode setup (`/record`), meeting detail with title edit, speaker rename, per-meeting Ask history, regeneration, export, sharing, and delete (`/meetings/[id]`), dynamic read-only SSR share viewer (`/shared/[token]`), error/404 boundaries, inline `Logo` + `icon.svg`, and browser `AudioWorklet` resampler (`public/audio-processor.js`).
- **`apps/server` (Fastify + `@fastify/websocket` + `better-sqlite3` + `pdfkit`):** REST endpoints (including `POST /api/ask`, `GET/DELETE /api/chat`, `GET /api/languages`, and `POST /api/meetings/:id/translate`), WebSocket streaming gateway, `ResilientSttSession`, per-meeting provider resolution (`resolveProviders`), `SpeakerRefinementManager` + `GlobalRefinementBufferTracker` (post-recording RAM-only batch diarization), `NotesJobManager`, `TranslationJobManager` (bounded ~6,000-char post-notes English translation), SQLite repository + bilingual FTS5 indexer, Unicode PDF generator (bundled OFL static Noto Sans & Noto Sans Devanagari fonts), and deterministic seeder.
- **`packages/shared` (`@vinxa/shared`):** Zod validation schemas for REST payloads, WebSocket messages, `NotesOutput`, `HealthResponse`, latency percentile utilities, single-line sanitization, and neutralized Markdown builder.
- **`scripts/`:** CLI test tools (`simulate-stream.ts` with `--demo`, `check-providers.ts` with `--debug` / `--refinement` / `--languages`, `measure-latency.ts`, `seed.ts`, `generate-sample-wav.ts`).

---

## 3. Data Model (SQLite, Migrations `v1`–`v7`)

Connections run with `PRAGMA foreign_keys = ON`, `PRAGMA secure_delete = ON`, and `PRAGMA journal_mode = WAL`.

- `meetings`: `id` (PK), `title`, `status` (`recording` | `finalizing` | `done` | `notes_failed`), `source` (`mic` | `tab` | `both`), `is_demo` (`0` or `1`, added in `v3`), `language` (`en` | `hi` | `multi` spoken-language mode), `notes_language` (added in `v6`, default `en` — 13 fixed summary/notes language codes), `consent_at`, `started_at`, `ended_at`, `duration_ms`, `summary`, `last_notes_error` (added in `v2`), `speaker_refinement` (`pending` | `done` | `skipped` | `failed` | `NULL`, added in `v5`), `translation_status` (`pending` | `done` | `skipped` | `failed` | `NULL`, added in `v7`), `share_token` (unique nullable), `audio_path` (always `NULL` in live flows; no upload endpoint implemented), `created_at`.
- `segments`: `id` (PK), `meeting_id` (FK cascade), `idx`, `speaker` (`Speaker N`), `start_ms`, `end_ms`, `text`, `text_en` (nullable English translation added in `v7`).
- `decisions`: `id` (PK), `meeting_id` (FK cascade), `text`.
- `action_items`: `id` (PK), `meeting_id` (FK cascade), `text`, `owner`, `due`.
- `speaker_names`: `(meeting_id, speaker)` composite PK, `display_name` (validated `/^Speaker \d+$/` key, trimmed 1–50 chars, duplicate-checked).
- `highlights`: `(id, meeting_id, at_ms, label)` schema table created in `v1` (stretch feature; UI/persistence not implemented).
- `chat_messages` & `chat_message_sources` (`v4`): Stores saved Ask user questions and server-formatted assistant responses grouped by `pair_id` (`meeting_id NULL` for global `/dashboard` chat or referencing `meetings(id) ON DELETE CASCADE`), capped at 200 messages per thread with oldest-pair pruning. `chat_message_sources` stores only `(message_id, meeting_id, source_id, idx)` references (never transcript text copies); `GET /api/chat` re-hydrates source text and display names via one joined SQL query, skipping missing segments. `hardDeleteMeeting` deletes every `pair_id` whose sources cite the deleted meeting across both per-meeting and global threads inside the same transaction + WAL truncate.
- `search_idx`: FTS5 virtual table over `meeting_id` (unindexed), `title`, `summary`, `segments_text`, `decisions_text`, `action_items_text`.

---

## 4. WebSocket Protocol Summary (`/ws/meetings/:id/stream`)

Validated via `@vinxa/shared` Zod schemas (`MAX_AUDIO_FRAME_BYTES = 64 KB`; one active stream lock per meeting ID):

- **Client -> Server:**
  - JSON `{ "type": "start", "language": "..." }` (must precede audio frames)
  - Binary PCM16LE 16 kHz mono audio chunks
  - JSON `{ "type": "stop" }`
  - _(Note: `WsHighlightMessageSchema` exists in `@vinxa/shared`, though highlight persistence/UI is unimplemented.)_
- **Server -> Client:**
  - `{ "type": "ready", "provider"?: "..." }`
  - `{ "type": "partial", "id", "speaker", "text", "startMs", "endMs" }`
  - `{ "type": "final", "id", "speaker", "text", "startMs", "endMs" }`
  - `{ "type": "status", "state": "connecting" | "live" | "reconnecting" | "finalizing" | "done" | "error", "message"?: "..." }`
  - _(Server WS `notes_ready` schema exists in `@vinxa/shared`; UI transitions via `/meetings/[id]` polling rather than keeping the WS open after transcript save.)_

---

## 5. Status Lifecycle (`WS "done"` vs `meeting.status`)

Decoupling transcript persistence from LLM calls makes **Stop recording** immediate:

1. **WebSocket `status: "done"`:** Emitted as soon as the STT session finishes flushing and all finalized segments are persisted to SQLite (`finalizing` -> WS `done` -> socket closes).
2. **Database `meeting.status`:**
   - `"recording"`: Active meeting stream.
   - `"finalizing"`: Segments saved. When `speakerRefinement === "pending"`, `SpeakerRefinementManager` wraps buffered RAM audio (~1.9 MB/min PCM16LE) as an in-memory WAV, runs batch diarization via `DeepgramRefinementClient` (`diarize_model=v2`, falling back to `diarize=true` on HTTP 400), relabels segment speakers atomically if duration/coverage checks pass and no custom `speaker_names` exist, frees audio memory, and then enqueues `NotesJobManager` (mock, `isDemo`, `SPEAKER_REFINEMENT=off`, custom `speaker_names`, or cap-exceeded sessions mark `speakerRefinement: "skipped"` and enqueue `NotesJobManager` immediately). `/meetings/[id]` polls every 2 s (`Improving speaker labels...` then `Generating notes...`).
   - `"done"`: Validated notes saved and FTS-indexed atomically (or 0-segment recording). For non-English live cloud recordings (`language !== "en"`, `!isDemo`, non-mock LLM) whose `translationStatus` is still `null`, `TranslationJobManager` runs asynchronously afterward (~6,000-char batches, exact-`idx` validation, atomic SQLite commit of `segments.text_en` + `translation_status = "done"` + bilingual FTS re-index) without delaying notes access. Notes regeneration does not re-trigger completed, pending, or failed translations.
   - `"notes_failed"`: Two invalid/failed LLM attempts on a meeting with no previous notes (transcript stays intact and searchable; **Retry notes** remains available). On `POST /api/meetings/:id/regenerate` for a `"done"` meeting, failure preserves previous notes in `"done"` and stores only the error class name in `lastNotesError`.

---

## 6. Provider Adapter Design & `resolveProviders(meeting)`

- Provider factories read `.env` config (`STT_PROVIDER` / `LLM_PROVIDER`) at app initialization, but runtime execution calls `resolveProviders(meeting)` per meeting:
  - If `meeting.isDemo === true`, it always returns `MockSttProvider` and `MockLlmProvider` across WebSocket capture, background `NotesJobManager`, `regenerate`, and startup recovery.
  - Otherwise it returns the configured adapters: `DeepgramSttProvider` (`nova-3`, interim results, `diarize=true` routing to streaming `v1` since `diarize_model=v2` is batch-only, `endpointing=300`, `utterance_end_ms=1000`, `Speaker ?` fallback for unknown partials, terminal `401` and pre-open `403` auth detection, secret-scrubbing, spoken-language mapping via `mapSpokenLanguageToProviderParams` for `en` / `hi` / `multi`, and count-only finalize diagnostics `distinctProviderSpeakerCount` / `segmentsPerSpeaker`) and `GeminiLlmProvider` / `OpenAiLlmProvider` / `AnthropicLlmProvider` (structured JSON outputs written in the selected `notesLanguage` mapped from a fixed constant table including `"hi-latn"` Roman Hinglish, name/quote preservation, retry once on failure, hallucinated-owner stripping under Unicode word boundaries, chunking > 12,000 chars, per-request random nonce `<transcript-<hex>>` prompt isolation). Bundled OFL fonts cover Latin + Devanagari PDF exports; notes in unsupported scripts (`ja`, `ko`, `ar`, `bn`, `ta`, `te`) disable PDF with an explicit notice (`HTTP 400`) while Markdown and the web UI work normally. All seven transcript surfaces (record, detail, shared, Markdown, PDF, Ask sources, notes) share `@vinxa/shared` `formatTranscriptLineParts` / `formatTranscriptLine`.
- `POST /api/ask` (**Ask your meetings**): Uses SQLite FTS5 (`buildAskFtsQuery`, prefix matching at >= 4 chars) + Unicode keyword overlap + +/-1 neighbor segment expansion (or the whole transcript when a single non-demo meeting fits within 8,000 characters), rate-limited to 10 requests/minute. Real LLM mode uses nonce-isolated JSON prompting and requires valid `citedSourceIds`; mock mode returns top 5 passages (`mode: "passages_only"`) with zero LLM calls. Demo (`is_demo = 1`) and active `recording` meetings are excluded.
- `whisper-local` (`apps/stt-sidecar`), `assemblyai`, and `azure` throw explicit not-implemented errors.

---

## 7. Reliability Measures

- **Reconnect Audio Buffer (`ResilientSttSession`):** Buffers up to 30 seconds (`960,000` bytes) of incoming audio across transient STT drops with 5 exponential backoff attempts (`500`, `1000`, `2000`, `4000`, `8000` ms), shifts reconnected timestamps cleanly with monotonic `lastEmittedEndMs` clamping, and preserves saved segments if all 5 attempts fail.
- **Idempotent Finalization & Recording Cap:** Single `finalizePromise` prevents duplicate closing work on simultaneous `stop` + socket `close`; `MAX_RECORDING_MINUTES` (default 120) caps upstream provider credit exposure.
- **Startup Stale Recovery (`recoverStaleMeetings`):** On server boot, any stale row with `speaker_refinement = "pending"` or `translation_status = "pending"` resets to `"failed"` (allowing safe manual retry); stale `recording` rows with segments transition to `finalizing` and queue for notes generation (0-segment rows become `done`); stale `finalizing` rows with no summary transition to `notes_failed`.
- **Health Gate & Mock / Demo Fallback:** `/record` polls `/api/health` (3 s timeout, 5 s retries) before allowing capture start; `.env` switches back to `mock` providers in seconds; Demo Mode runs end-to-end without mic/tab permissions.

---

## 8. Deploy and Demo Environment

- **Verified locally (automated + mock simulator):** `localhost:3000` + `localhost:4000` (and `dev:lan` bound to `0.0.0.0`) run reliably on Windows with Node 22+ (tested on `v24.13.1`). Shared pages use Next.js server-side fetching (`API_INTERNAL_URL`) so LAN viewers only need port `3000`.
- **Unverified (not tested here):** Public cloud/PaaS hosting (long-lived WebSocket proxy behavior, HTTPS TLS termination for remote `getUserMedia`/`getDisplayMedia` hosts) and live stage runs with real cloud keys over venue Wi-Fi.
