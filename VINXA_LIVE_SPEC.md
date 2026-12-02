# VINXA LIVE: MASTER SPEC FOR THE CODING AGENT (Web Track)

> **Read this entire file before writing any code. Re-read the relevant section before starting each phase.**
> This file is the single source of truth. If a request from the human conflicts with this file, ask the human before deviating.

---

## 0. How you (the agent) must behave

1. **Work in phases (Section 9).** Do not start a phase until the previous phase's **Gate** passes. Report the gate results to the human.
2. **Never break a passing gate.** Before every commit run: `npm run typecheck && npm run lint && npm test && npm run build`. If any fail, fix them before doing anything else.
3. **Commit after every phase** with the message `phase-N: <summary>`. Small, reversible steps only.
4. **No scope creep.** Only build what is in Sections 3 and 4 (and Section 10 stretch items, only after all Tier 1 and Tier 2 gates pass). Do not refactor unrelated code. Do not rename files or folders that already exist without asking.
5. **Do not guess provider APIs.** For any third-party API (speech-to-text, LLM, PDF library), read its **current official documentation** and use the documented parameters. If you cannot verify a detail, say so and isolate it behind the adapter interface (Section 6).
6. **Secrets never reach the browser.** All API keys live in server environment variables. Never commit `.env`. Maintain `.env.example` with every variable and a comment.
7. **Always keep the mock providers working** (Section 6.3). The app must run end to end with zero API keys. This protects us from network failure on demo day.
8. **Ask before adding a new dependency** that is not in Section 5. When you add one, list it in `docs/DEPENDENCIES.md` with the reason.
9. **Prefer boring, simple code.** Readability beats cleverness. Add short comments on anything non-obvious (especially audio code).
10. **When blocked, stop and ask.** Do not invent workarounds that change the architecture.

> **Competition rule reminder (for the human):** The event page states that all product code must be written during the build window on 4 December 2026. **Do not write any product code until the human confirms, in writing from the organizers (careers@velloe.tech), either that early building is allowed or that the build window has opened.** Until then, only planning, research, account setup, and documentation drafts are allowed. Also confirm that AI coding assistants are permitted.

---

## 1. Project summary

**Event:** Escape Velocity Hackathon 2.0 (EVOCS and Velloe), 4 December 2026.
**Product:** **Vinxa Live**, an AI notetaker that captures speech, transcribes it live, labels speakers, and produces a summary, decisions, and action items that can be searched, shared, and exported.
**Track:** **Vinxa Web** (browser app, no install).
**Team:** 4 builders. One is the product lead.
**Core promise:** "Open a tab. Start talking."

The judges score **what runs live**. A recorded fallback is only accepted if the venue network fails. Reliability beats feature count.

### Judging rubric (design every decision around this)

| Criterion             | Weight | What wins it                                          |
| --------------------- | ------ | ----------------------------------------------------- |
| Working product       | 30%    | Runs end to end, live, without crashing               |
| Product thinking      | 20%    | One clear user, sharp scope, documented trade-offs    |
| Transcription quality | 15%    | Accurate, low lag, good speaker labels on real speech |
| Experience and design | 15%    | A stranger can use it with no help                    |
| Privacy and trust     | 10%    | Consent, recording indicator, deletion, data handling |
| Showcase              | 10%    | Strong live demo and story                            |

---

## 2. Target user (for the PRD)

**Persona:** A team lead on back-to-back calls.
**Job to be done:** "I want to open a link, hit record, and get clean notes I can share before my next meeting starts."

Everything in the UI should serve this person in this moment. Anything that does not is out of scope.

---

## 3. Requirements: MUST implement (Tier 1)

### 3.1 Required on every track

- [ ] **R1** Live transcript visible while the conversation is happening
- [ ] **R2** Speaker labels (at least "Speaker 1 / Speaker 2")
- [ ] **R3** Auto-generated **summary, decisions, and action items (with owners)** when recording stops
- [ ] **R4** Keyword search across saved notes
- [ ] **R5** Export notes as **Markdown** and **PDF**
- [ ] **R6** **Visible recording indicator** at all times while recording, and a **consent prompt before capture starts**
- [ ] **R7** **Permanently delete** a recording and its transcript

### 3.2 Web-track specific

- [ ] **W1** Record from the **microphone**
- [ ] **W2** Record from a **shared browser tab** (tab audio via `getDisplayMedia`)
- [ ] **W3** Streaming transcript with **under 2 seconds of lag**
- [ ] **W4** **Speaker labels and timestamps on every transcript line**
- [ ] **W5** Summary, decisions, and action items when recording stops
- [ ] **W6** **Shareable read-only link** to the notes
- [ ] **W7** Works on **desktop Chrome and Edge** (latest stable)

### 3.3 Acceptance criteria that are easy to miss

- Consent must be an explicit user action (button click) that happens **before** `getUserMedia` / `getDisplayMedia` is called. Store the consent timestamp on the meeting.
- The recording indicator must be visible on every screen while recording (pulsing red dot, elapsed timer, and the browser tab title changes to `● Recording`).
- "Delete" must remove: the meeting row, all transcript segments, decisions, action items, highlights, search-index entries, the audio file on disk, and any share token. A shared link must return **404** after deletion. Write an automated test for this.
- Share links use an **unguessable token** (at least 128 bits of randomness), are **read-only**, and can be revoked.
- Lag target: from the moment audio is sent to the moment its words appear on screen, **p95 under 2000 ms** on a normal connection. Show a live latency badge in the UI (it is also a demo asset).

---

## 4. Features: Tiers

### Tier 1: MUST (Section 3 above). Nothing else matters if these do not work.

### Tier 2: SHOULD (cheap points; do after Tier 1 gates pass)

- Clean, minimal UI with obvious primary action ("Start recording")
- Latency badge and connection status indicator
- Auto-reconnect to the speech service without losing audio (see Section 8.3)
- Retry button if summary generation fails
- Edit speaker names (rename "Speaker 1" to "Priya") and apply across the transcript
- Meeting titles auto-generated from the summary, editable
- Seeded demo meetings and a **Demo Mode** toggle that replays a sample conversation
- Keyboard accessible, proper contrast, labels on every control
- `docs/PRD.md`, `docs/ARCHITECTURE.md`, `docs/PRIVACY.md`, and a README that lets a stranger run the project

### Tier 3: STRETCH (only after every Tier 1 and Tier 2 gate passes; do in this order)

1. **Webhook export** of action items (generic JSON POST, signed; works with Azure DevOps/Jira via an automation URL). This directly supports the "how does this fit into Vinxa" credit.
2. **Live highlight** button during recording; clicking a highlight later jumps the transcript (and audio) to that moment
3. **Ask your meetings**: Q&A over saved notes ("what did we decide on pricing?")
4. **Multi-language** transcription
5. **On-device Whisper fallback** (offline mode)

---

## 5. Tech stack (decided; do not change without asking)

**Monorepo** using npm workspaces, **TypeScript everywhere**, to minimize integration bugs.

| Layer                | Choice                                                                                  | Why                                                                                          |
| -------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Frontend             | **Next.js (App Router) + React + TypeScript + Tailwind CSS**                            | Fast to build, easy to deploy, great DX                                                      |
| Backend              | **Node.js + Fastify + `@fastify/websocket` + TypeScript**                               | Simple, fast, long-lived WebSocket support (Next.js serverless cannot hold the audio stream) |
| Database             | **SQLite via `better-sqlite3`** with **FTS5** for search                                | Zero setup, one file, built-in full-text search, trivial to delete data                      |
| Validation           | **zod** (shared schemas between web and server)                                         | One source of truth for types                                                                |
| Audio capture        | Web Audio API + **AudioWorklet** + `getUserMedia` + `getDisplayMedia` + `MediaRecorder` | Native browser APIs                                                                          |
| Speech-to-text       | **Provider adapter** (Section 6)                                                        | Credits provider is unknown until the event                                                  |
| LLM                  | **Provider adapter** (Section 6)                                                        | Same reason                                                                                  |
| Local speech sidecar | **Python 3.11+ / FastAPI + faster-whisper + silero-vad** (optional pyannote.audio)      | Offline fallback and privacy credit; see Section 6.5                                         |
| PDF export           | **`pdfkit`** (server-side)                                                              | Light, no headless browser needed                                                            |
| Testing              | **Vitest** (unit/integration) + a **stream simulator script**                           | Test the audio pipeline without a microphone                                                 |
| Lint/format          | ESLint + Prettier                                                                       | Consistency                                                                                  |

### Repository layout

```
vinxa-live/
├── apps/
│   ├── web/                 # Next.js frontend
│   ├── server/              # Fastify API + WebSocket + providers
│   └── stt-sidecar/         # Python FastAPI local speech service (Section 6.5)
├── packages/
│   └── shared/              # zod schemas, shared types, constants
├── fixtures/                # sample audio + sample transcripts for mock/demo
├── scripts/
│   ├── simulate-stream.ts   # streams a WAV file to the WS like a browser would
│   └── measure-latency.ts
├── docs/                    # PRD.md, ARCHITECTURE.md, PRIVACY.md, DEPENDENCIES.md
├── data/                    # SQLite file + audio (gitignored)
├── .env.example
├── package.json             # workspaces + root scripts
└── VINXA_LIVE_SPEC.md       # this file
```

### Required root scripts

`dev` (runs web and server together), `typecheck`, `lint`, `test`, `build`, `sim` (run the stream simulator), `seed` (load demo data).

---

## 6. Provider adapters (this is how we survive unknown credits)

We do **not** yet know which speech-to-text and LLM providers the hackathon credits cover. The architecture must let us **swap providers by changing environment variables only**, with no code changes elsewhere.

### 6.1 Speech-to-text adapter interface (server)

```ts
interface SttSession {
  sendAudio(chunk: Buffer): void; // 16 kHz, mono, PCM16 little-endian
  on(event: "partial", cb: (r: SttResult) => void): void; // interim text, may change
  on(event: "final", cb: (r: SttResult) => void): void; // committed text
  on(event: "error", cb: (e: Error) => void): void;
  on(event: "close", cb: () => void): void;
  close(): Promise<void>;
}
interface SttResult {
  text: string;
  startMs: number;
  endMs: number;
  speaker?: string; // provider speaker id, normalized to "Speaker N" by our code
  confidence?: number;
}
interface SttProvider {
  name: string;
  supportsDiarization: boolean;
  createSession(opts: { language: string }): Promise<SttSession>;
}
```

Implement adapters in this priority order, **selected by `STT_PROVIDER`**:

1. `mock`: replays a fixture transcript with realistic timing and speaker labels. **Build this first.**
2. `deepgram`: streaming with diarization (a strong default if credits allow)
3. `assemblyai`: streaming with diarization
4. `azure`: Azure AI Speech real-time transcription with diarization (plausible given EVOCS uses Azure tooling)
5. `whisper-local`: talks to the Python sidecar (Section 6.5). Build it **after** one cloud adapter works end to end (Phase 3b).

Build only the cloud adapters the human confirms the credits support. **Always** keep `mock`.

### 6.2 LLM adapter interface (server)

```ts
interface LlmProvider {
  name: string;
  generateJson<T>(args: {
    system: string;
    user: string;
    schema: ZodSchema<T>; // validate output; retry once on invalid JSON
    maxTokens?: number;
  }): Promise<T>;
  generateText(args: { system: string; user: string }): Promise<string>;
}
```

Selected by `LLM_PROVIDER`: `mock`, `anthropic`, `openai`, `azure-openai`, `gemini`. Build only what the human confirms. Always keep `mock`.

### 6.3 Mock providers (mandatory)

- `mock` STT streams a fixture conversation (2 to 3 speakers) word by word, emitting partials then finals.
- `mock` LLM returns a deterministic, schema-valid summary.
- The full app, including every test, must pass with `STT_PROVIDER=mock LLM_PROVIDER=mock`.

### 6.5 Python sidecar for local transcription (`apps/stt-sidecar`)

An optional service that makes on-device transcription available as just another `SttProvider` (`STT_PROVIDER=whisper-local`). The Node server talks to it over a local WebSocket; the browser never talks to it directly.

**Libraries:** `fastapi`, `uvicorn[standard]`, `faster-whisper`, `silero-vad`, `numpy`. Optional: `pyannote.audio` (needs a free Hugging Face token). **Do not use `librosa`**; it is for offline analysis and adds nothing here. Pin every version in `requirements.txt` and use a `venv`.

**Interface (must match the existing adapter contract):**

- `GET /health` returns `{status:"ok", model, device}`
- `WS /stream` accepts the same input as the cloud path: binary frames of **16 kHz, mono, PCM16LE** audio
- Emits JSON `{type:"partial"|"final", text, startMs, endMs, speaker?}`

**Streaming approach (Whisper is not natively streaming; do it like this):**

1. Run **silero-vad** on incoming audio to detect speech and silence.
2. While speech is active, re-decode the current speech window about once per second and emit a `partial`.
3. When VAD detects silence (about 500 to 700 ms), emit a `final` for that utterance and start a new window.
4. Cap utterance windows (about 25 seconds) to bound latency and memory.
5. Skip decoding during silence; this reduces lag and prevents hallucinated text on quiet audio.

**Speaker labels:** live diarization with local models is unreliable. Use this plan:

- Live: label with a provisional `Speaker 1` (or by audio source if mic and tab are separate, when available).
- After stop: if `pyannote.audio` is configured, run a diarization pass on the saved audio and **relabel the stored segments** by time overlap. If it is not configured or fails, keep the provisional labels. Never block notes generation on this step.

**Configuration (add to `.env.example`):**

```
WHISPER_URL=ws://localhost:5001/stream
WHISPER_MODEL=small          # tiny | base | small (smaller = lower lag)
WHISPER_DEVICE=cpu           # cpu | cuda
WHISPER_COMPUTE_TYPE=int8    # int8 for CPU; float16 for GPU
HF_TOKEN=                    # optional, for pyannote
```

**Rules:**

- The sidecar is **optional and non-fatal**: if it is down, the server falls back to the configured cloud provider or the mock and shows a clear status message.
- Verify faster-whisper, silero-vad, and pyannote usage against their **current official documentation**; do not rely on memory for function names or parameters.
- Measure lag with `scripts/measure-latency.ts`. If `whisper-local` cannot meet **p95 under 2 s** on the team's hardware, keep it as an **offline fallback only** and say so in `docs/LATENCY.md`. Do not make it the default.
- Model files download on first run, so **pre-download them before demo day** and document it in the README.

### 6.4 Environment variables (`.env.example` must contain all of these)

```
PORT=4000
WEB_ORIGIN=http://localhost:3000
PUBLIC_BASE_URL=http://localhost:3000
DATABASE_PATH=./data/vinxa.db
AUDIO_DIR=./data/audio

STT_PROVIDER=mock            # mock | deepgram | assemblyai | azure | whisper-local
STT_API_KEY=
STT_REGION=                  # needed by some providers (e.g. Azure)
LLM_PROVIDER=mock            # mock | anthropic | openai | azure-openai | gemini
LLM_API_KEY=
LLM_MODEL=
LLM_ENDPOINT=                # needed by Azure OpenAI

WEBHOOK_SIGNING_SECRET=      # stretch
```

---

## 7. Architecture

```
┌──────────────── Browser (Chrome/Edge) ────────────────┐
│ Consent modal → getUserMedia (mic) / getDisplayMedia   │
│   (tab, audio:true) → AudioContext mix                 │
│ AudioWorklet: downsample to 16 kHz mono PCM16, ~100 ms │
│   chunks ──────────────┐                               │
│ MediaRecorder (webm/opus) → buffered for upload on stop│
│ Live transcript UI ◄───┼── partial/final messages      │
└────────────────────────┼───────────────────────────────┘
                         │ WebSocket  /ws/meetings/:id/stream
┌────────────────────────▼───────────────────────────────┐
│ Fastify server                                          │
│  WS handler → SttProvider session (keys server-side)    │
│  persists final segments to SQLite as they arrive       │
│  on stop: assemble transcript → LlmProvider → notes     │
│  REST: meetings, search, export, share, delete          │
│  SQLite (FTS5) + audio files on disk                    │
└─────────────────────────────────────────────────────────┘
```

### 7.1 Audio pipeline rules

- Capture mic and/or tab audio, **mix into one mono stream** with `AudioContext` and `MediaStreamAudioDestinationNode`.
- Use an **AudioWorklet** (not the deprecated ScriptProcessorNode) to resample to **16 kHz, mono, PCM16 little-endian**, in **~100 ms chunks** (about 3,200 bytes).
- For tab capture: check that the returned stream has an **audio track**. If the user did not tick "Share tab audio", show a clear, friendly error explaining how to fix it. Do not fail silently.
- Handle `track.onended` (user stops sharing) by gracefully ending the recording and saving what exists.
- Only Chrome and Edge desktop need to work. Show a gentle unsupported-browser message elsewhere.

### 7.2 WebSocket protocol (define in `packages/shared`, validate with zod)

Client to server:

- `{type:"start", language}` then **binary frames** = audio chunks
- `{type:"highlight", atMs}` (stretch)
- `{type:"stop"}`

Server to client:

- `{type:"ready"}`
- `{type:"partial", id, speaker, text, startMs, endMs}`
- `{type:"final", id, speaker, text, startMs, endMs}`
- `{type:"status", state: "connecting" | "live" | "reconnecting" | "finalizing" | "done" | "error", message?}`
- `{type:"notes_ready", meetingId}`
- Every audio chunk gets an incrementing sequence number tracked client-side so latency can be measured (time sent vs. time the resulting text arrives).

### 7.3 Speaker labels

- Normalize provider speaker IDs to `Speaker 1, Speaker 2, ...` in order of first appearance.
- If the provider lacks diarization (or in mock mode), still show `Speaker 1` consistently. Do **not** randomly alternate labels.
- Allow renaming speakers in the UI; persist the mapping per meeting.

### 7.4 Data model (SQLite)

```
meetings(id TEXT PK, title, status, source, language,
         consent_at, started_at, ended_at, duration_ms,
         summary, share_token UNIQUE NULL, audio_path NULL, created_at)
segments(id, meeting_id FK, idx, speaker, start_ms, end_ms, text)
decisions(id, meeting_id FK, text)
action_items(id, meeting_id FK, text, owner NULL, due NULL)
highlights(id, meeting_id FK, at_ms, label)         -- stretch
speaker_names(meeting_id FK, speaker, display_name)
search_idx  -- FTS5 virtual table over title, summary, segments text, decisions, action items
```

Foreign keys with `ON DELETE CASCADE`. The FTS index must be updated on insert and **cleared on delete**.

### 7.5 REST API

```
POST   /api/meetings                  body {consent:true, source, language}  → 201 {id}   (reject 400 if consent !== true)
GET    /api/meetings                  list (newest first)
GET    /api/meetings/:id              full detail
PATCH  /api/meetings/:id              rename title / speaker names
POST   /api/meetings/:id/audio        upload recorded audio blob
POST   /api/meetings/:id/regenerate   retry notes generation
GET    /api/search?q=                 keyword search with highlighted snippets
GET    /api/meetings/:id/export.md
GET    /api/meetings/:id/export.pdf
POST   /api/meetings/:id/share        → {url}   (creates token)
DELETE /api/meetings/:id/share        revoke
GET    /api/shared/:token             read-only JSON (no edit/delete capability)
DELETE /api/meetings/:id              HARD delete (see 3.3)
POST   /api/meetings/:id/actions/push webhook push (stretch)
GET    /api/health
```

Sanitize and validate all input with zod. Escape FTS queries so user input cannot break the query. Return consistent JSON errors `{error, message}`.

### 7.6 Notes generation (LLM)

- On stop, assemble the transcript as `[mm:ss] Speaker N: text`.
- Ask the LLM for strict JSON matching:

```ts
{
  title: string,
  summary: string,                         // 3-6 sentences
  decisions: string[],
  actionItems: { text: string; owner?: string }[]
}
```

- Validate with zod; **retry once** on invalid output; if it still fails, mark the meeting `notes_failed` and show a **Retry** button. The transcript must still be saved and viewable.
- **Do not invent** decisions, owners, or facts. The prompt must say: "Only use information present in the transcript. If there are no decisions or action items, return empty arrays. Use an owner only if a person is named."
- For very long transcripts, summarize in chunks, then merge.

---

## 8. Reliability rules (this is where demos die)

### 8.1 Never lose data

- Persist each **final** segment to the database the moment it arrives.
- If the page closes or the connection drops, the segments already saved remain, and the meeting can still be finalized.

### 8.2 Graceful failure

- STT failure: show a visible banner, keep recording audio locally, and try to reconnect.
- LLM failure: transcript is still available; offer Retry.
- Export or share failure: show a clear toast, never a blank screen.
- Every async UI action needs a loading state, an empty state, and an error state.

### 8.3 Reconnect

- If the STT connection drops mid-meeting, buffer up to ~30 seconds of audio chunks, reconnect with exponential backoff, and flush the buffer. Surface `status: reconnecting` in the UI.

### 8.4 Demo-day safety net

- **Demo Mode** (toggle) replays a prepared conversation through the real UI so a network failure never leaves us empty-handed.
- Keep a `fixtures/` sample audio file that the simulator can stream.
- Server must start in under 5 seconds with a one-command run, and the repo must run on a fresh machine following the README.

---

## 9. Build phases and gates

Complete **one phase at a time**. Do not skip ahead. After each phase, print a short report: what was built, how it was verified, and any open questions.

### Phase 0: Scaffold

**Do:** monorepo, workspaces, TypeScript configs, Next.js app, Fastify server, shared package, ESLint/Prettier/Vitest, root scripts, `.env.example`, `.gitignore` (include `.env`, `data/`), health endpoint, mock providers (STT and LLM).
**Gate:** `npm run dev` starts both apps; `/api/health` returns OK; web page loads; `typecheck`, `lint`, `test`, and `build` pass.

### Phase 1: Data layer and consent API

**Do:** SQLite schema and migrations, FTS5, meetings CRUD, consent-required creation, hard delete, share token create/revoke, shared read-only endpoint.
**Gate (tests):**

- creating a meeting without `consent:true` returns 400
- deleting a meeting removes rows from every table, the FTS index, the audio file, and the share link returns 404
- a share token cannot be used to edit or delete

### Phase 2: Live transcript with the mock provider

**Do:** consent modal, recording indicator, AudioWorklet capture (mic), WebSocket protocol, server session wiring to the mock STT, live transcript UI with speaker labels and timestamps, auto-scroll, stop flow.
**Gate:** with mock providers, recording shows words appearing live with speaker labels and timestamps; the indicator is visible; consent blocks capture until clicked; `npm run sim` streams a WAV file and produces a saved transcript.

### Phase 3: Real speech-to-text, latency, tab audio

**Do:** the real STT adapter(s) the human has confirmed, diarization normalization, latency measurement and badge, tab audio capture and mixing, reconnect logic.
**Gate:** real speech from two people appears with **p95 lag under 2 s** (`scripts/measure-latency.ts` output saved to `docs/LATENCY.md`); tab audio works in Chrome and Edge; unplugging the network shows `reconnecting` and recovers.

### Phase 3b: Local transcription sidecar (after Phase 3 passes)

**Do:** build `apps/stt-sidecar` per Section 6.5, add the `whisper-local` adapter, fallback logic when the sidecar is down, optional post-stop diarization relabeling, README setup steps.
**Gate:** with `STT_PROVIDER=whisper-local` and Wi-Fi turned off, speech still appears live; stopping the sidecar causes a clean fallback and a visible status message; measured lag is recorded in `docs/LATENCY.md` (offline fallback status is acceptable if p95 exceeds 2 s).

### Phase 4: Notes generation

**Do:** LLM adapter(s) the human has confirmed, summary/decisions/action items pipeline, validation and retry, notes view, regenerate endpoint.
**Gate:** stopping a recording yields title, summary, decisions, and action items within a reasonable time; invalid LLM output is handled; with an empty/no-decision transcript, arrays are empty (no invented content).

### Phase 5: Library, search, export, share, delete

**Do:** meetings list, search with snippets, Markdown export, PDF export, share link UI with copy and revoke, delete UI with a confirmation dialog.
**Gate:** searching a keyword finds the right meeting; both exports open correctly and contain summary, decisions, action items, and the full timestamped transcript; share link works in a private window and returns 404 after revoke or delete.

### Phase 6: UX polish and hardening

**Do:** empty/loading/error states, responsive layout, accessibility pass, speaker renaming, Demo Mode, seed data, unsupported-browser message, performance check.
**Gate:** a person who has never seen the app can record, view notes, search, export, and delete without help (test with a teammate who was not involved).

### Phase 7: Stretch (only if all earlier gates pass)

Follow the Section 4 Tier 3 order. Stop immediately if any stretch work threatens Tier 1.

### Phase 8: Submission artifacts

**Do:** generate or finalize `docs/PRD.md`, `docs/ARCHITECTURE.md` (diagram from audio capture to saved notes, **including where data is stored and which external APIs are used**), `docs/PRIVACY.md`, `README.md` (clear run instructions), and a demo script for the 3-minute video and the 5-minute stage demo.
**Gate:** a fresh clone, following only the README, runs the app.

---

## 10. UX requirements

- **Home screen:** one dominant "Start recording" button; below it, recent meetings and a search box.
- **Pre-record screen:** choose source (Microphone / Browser tab / Both), language, and a **plain-language consent statement** with an "I understand and everyone present has agreed" confirm action.
- **Recording screen:** pulsing red indicator, timer, source, latency badge, live transcript, Stop button. No distracting controls.
- **Notes screen:** summary, decisions, action items (owners shown), full transcript with timestamps, Export (MD/PDF), Share, Delete.
- **Design:** clean, calm, high contrast, readable font sizes. Light and dark mode are optional. Prioritize clarity over decoration.
- Destructive actions (delete, revoke) require a confirmation dialog that states what will be permanently lost.

---

## 11. Privacy and trust requirements

- Consent is collected **before** any capture and the timestamp is stored.
- A recording indicator is visible the entire time capture is active.
- Data stays on our server (SQLite and local audio). The only data that leaves is audio sent to the configured speech provider and transcript text sent to the configured LLM provider. **Document both in `docs/PRIVACY.md`.**
- Deleting is **permanent** and covers every copy we hold (rows, index, audio, share token). Be honest in the docs that third-party providers have their own retention policies.
- Do not log transcript contents or audio to the console in production mode.
- Share links are unguessable, read-only, and revocable.

---

## 12. Testing requirements

- **Unit/integration (Vitest):** consent enforcement, hard-delete completeness, share-token security, FTS query escaping, notes JSON validation and retry, speaker normalization, export contents.
- **Pipeline test:** `npm run sim -- fixtures/sample.wav` streams audio over the real WebSocket path and asserts that segments are stored.
- **Latency:** `scripts/measure-latency.ts` reports p50 and p95.
- **Manual checklist** (maintain in `docs/MANUAL_TEST.md`): Chrome and Edge; mic only; tab only; both; two people talking over each other; background noise; network drop; deny mic permission; stop sharing mid-recording; delete then open the old share link.

---

## 13. Definition of Done

The project is demo-ready only when **all** of the following are true:

- [ ] R1 to R7 and W1 to W7 are verified (Section 3)
- [ ] All phase gates 0 to 6 passed
- [ ] Runs end to end with real providers **and** with mocks
- [ ] p95 transcription lag is under 2 seconds and documented
- [ ] Hard delete test passes; share link is 404 after delete
- [ ] README lets a stranger run it; `.env.example` is complete; no secrets in git
- [ ] `docs/PRD.md`, `docs/ARCHITECTURE.md`, `docs/PRIVACY.md` exist
- [ ] Demo Mode works as a fallback
- [ ] Repository is public and clean

---

## 14. Things you must NEVER do

- Never expose API keys to the client or commit them
- Never start capturing audio before consent is given
- Never add a "delete" that only hides data (soft delete is not allowed here)
- Never fabricate summary content, owners, or decisions
- Never remove or break the mock providers
- Never change the stack, folder structure, or protocol (Sections 5 and 7.2) without asking the human
- Never use deprecated `ScriptProcessorNode` for audio processing
- Never skip a failing test to "move on"
- Never leave a feature half-built; finish it or remove it cleanly

---

## 15. Open questions to resolve with the human (ask at the start)

1. Which **speech-to-text** and **LLM** providers do the hackathon credits cover? (Build only those adapters, plus `mock`.)
2. Is the venue **ABES Engineering College** or the **AI Innovation Center, Noida Sector 142**? (Affects the network and demo plan.)
3. Are AI coding assistants explicitly allowed by the organizers?
4. Where will the **hosted demo environment** run, and can it hold long-lived WebSocket connections?
5. Who is the **product lead** (owns the PRD, scope cuts, and the showcase)?
6. Have the organizers confirmed **in writing** that teams may start building before 4 December? (If not, no product code until the build window opens; see the rule reminder in Section 0.)
7. Does anyone on the team have a **GPU laptop**? (Decides whether `whisper-local` can be a realistic live option or stays an offline fallback.)

**Begin with Phase 0 only after the human answers or says to proceed with defaults (mock providers).**
