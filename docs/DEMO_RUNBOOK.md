# Vinxa Live — Demo Runbook

> **Honesty rule (mandatory):** Use Demo Mode **only** as an explicitly announced fallback if venue Wi-Fi, microphone hardware, or provider credentials fail. Always state out loud to judges/audience that Demo Mode plays a **simulated conversation**, keep the amber `Demo (simulated), not your voice` banner visible, and never present simulated output or `"Mock providers"` as live voice transcription.

---

## Pre-Event Human Checklist (Complete Before Submission / Stage)

Automated Vitest suites and mock CLI simulators pass, but the following hardware, cloud-key, and real-browser checks still require human verification:

- [ ] **Real-provider check:** Configure real STT/LLM credentials in `.env` and run `npm run check:providers` (`OK`).
- [ ] **Two-person live test:** Record two people speaking in one room + across a call and inspect diarization (`Speaker 1` / `Speaker 2`) and summary accuracy.
- [ ] **Real-speech latency measurement:** Run `npm run measure-latency -- <private-16k-wav>` against live STT, confirm `p95 < 2000 ms`, and fill `[FILL IN p50/p95 after real test]` in docs.
- [ ] **Hindi PDF visual check:** Seed data (`npm run seed`), click **Export PDF** on the bilingual Hindi/English meeting, and visually verify Devanagari conjuncts (`क्ष`, `ज्ञ`, `श्री`) in Adobe Reader / Chrome / Edge.
- [ ] **375px mobile viewport check:** Open `/`, `/record`, and `/meetings/[id]` at `375px` width in DevTools and verify zero clipping or horizontal scroll.
- [ ] **Phone on LAN share check:** Start `npm run dev:lan` with your LAN IP in `.env`, share a meeting, and open `/shared/<token>` on a phone over the same Wi-Fi.
- [ ] **Tab-capture check in Chrome and Edge:** Test `Browser tab` and `Both (Mic + Tab)` (with headphones) in both latest desktop Chrome and Microsoft Edge.

---

## 1. Pre-Demo Checklist (T-30 minutes)

Run from repository root (`D:\Velloe`):

1. **Confirm clean codebase & provider health:**
   ```powershell
   npm run check:providers
   ```
   - Verify expected live providers print `OK` (or intentionally `mock (skipped)` for offline dry runs).
2. **Pre-seed library demo meetings (optional, safe to rerun anytime):**
   ```powershell
   npm run seed
   ```
   - Adds 3 deterministic `Demo (simulated)` meetings including the mixed **Hindi + English** sprint sync. Safe and idempotent; never modifies user recordings.
   - Note: `npm run seed` refuses to run if `NODE_ENV=production`. Deleting a seeded meeting and re-running `npm run seed` restores only the missing fixture.
3. **Start the app:**
   ```powershell
   npm run dev
   ```
   - Wait until `http://localhost:3000` shows **`Server connected`** and the provider badge (`Live: <stt> + <llm>` or `Mock providers`).
   - Optionally open `/record` and confirm no `"Cannot reach the server"` warning appears.
4. **Check microphone & headphones:**
   - If demonstrating **Both (Mic + Tab)** capture on stage, wear headphones so tab playback does not echo into the microphone.
5. **Same-Wi-Fi share test (optional):**
   - If letting a judge open a shared link from their phone, configure `WEB_ORIGIN` and `PUBLIC_BASE_URL` in `.env` with your LAN IP and start via `npm run dev:lan`.

---

## 2. Emergency 60-Second Switch Back to Mock Providers (PowerShell)

If a cloud STT or LLM credential fails or venue network drops before or during the demo:

1. Press `Ctrl+C` in the terminal running `npm run dev` (stop both server and web).
2. Switch `.env` lines cleanly back to mock in PowerShell:
   ```powershell
   (Get-Content .env) -replace '^STT_PROVIDER=.*', 'STT_PROVIDER=mock' -replace '^LLM_PROVIDER=.*', 'LLM_PROVIDER=mock' | Set-Content .env
   ```
   _(Or for a single session override without editing `.env`:)_
   ```powershell
   $env:STT_PROVIDER="mock"; $env:LLM_PROVIDER="mock"; npm run dev
   ```
3. Restart:
   ```powershell
   npm run dev
   ```
4. Reload `http://localhost:3000` and verify the header pill shows **`Mock providers`**.
5. Announce clearly on stage: _"Our fallback local simulation is active now (`Demo mode`), using mock providers so no voice audio leaves the machine."_

---

## 3. 5-Minute Stage Flow (Mapped to Judging Rubric)

| Time            | Screen / Action                                                                                                                                                                                                                                                                                                                                                 | Rubric Criteria Demonstrated                                      |
| :-------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------- |
| **0:00 – 0:45** | **Library (`/`)**: Point out the provider pill (`Live: ...` or `Mock providers`), `Server connected` badge, and pre-seeded bilingual English + Hindi meetings marked `Demo (simulated)`. Search `"समीक्षा"` or `"telemetry"` to show instant FTS5 snippet highlighting.                                                                                          | **Problem clarity, usability & Unicode search**                   |
| **0:45 – 2:15** | **Consent & Live Capture (`/record`)**: Click **Start recording**. Show source-specific explicit consent statement before any hardware permission prompt opens. Confirm consent, capture live speech (or fallback **Demo mode** if announced offline), watch partial/final speaker diarization (`Speaker 1`, `Speaker 2`) and live latency badge (`< 2000 ms`). | **Privacy-first UX, real-time WS streaming & latency discipline** |
| **2:15 – 3:15** | **Instant Stop & Background Notes (`/meetings/[id]`)**: Click **Stop recording**. Show instant transition to `/meetings/[id]` while `Generating notes...` resolves cleanly to Summary, Decisions, and Action Items (`notes_failed` fallback & non-destructive `Regenerate notes` if needed).                                                                    | **Resilient async pipeline & structured output validation**       |
| **3:15 – 4:15** | **Title Edit, Speaker Rename & Unicode PDF Export**: Click **Edit title**, then **Rename** `Speaker 1` -> real participant name; show immediate updates in transcript rows and Action Item owners (plus helper note about summary wording). Click **Export Markdown** and **Export PDF** (or showcase seeded Hindi/English PDF).                                | **Daily workflow polish & bilingual Devanagari PDF engineering**  |
| **4:15 – 5:00** | **Read-Only Share & Hard Delete**: Click **Share**, open `/shared/<token>` in a private tab showing read-only notes (`no edit/delete/export controls`), click **Stop sharing** (immediate 404), then demonstrate **Delete permanently** confirmation dialog + cascade cleanup.                                                                                  | **Data ownership, access control & secure deletion**              |

---

## 4. 3-Minute Backup Video Outline

If presenting a pre-recorded backup video:

1. **0:00 – 0:30**: Problem statement + Vinxa Live architecture overview (Next.js + Fastify WebSocket + local SQLite FTS5 + pluggable STT/LLM).
2. **0:30 – 1:15**: Live browser capture on `/record` — consent-first gate -> `Mic` / `Tab` streaming -> live `Speaker N` transcript and latency indicator -> instant stop.
3. **1:15 – 2:00**: Meeting detail `/meetings/[id]` — structured summary/decisions/action items -> inline title edit + speaker rename propagating to action item owners and transcript.
4. **2:00 – 2:35**: Instant FTS5 search on `/` + Markdown & Unicode PDF export (opening real Hindi/English PDF viewer page).
5. **2:35 – 3:00**: Read-only `/shared/<token>` flow -> `Stop sharing` 404 -> permanent delete confirmation -> privacy guarantees & offline `Demo mode` fallback.
