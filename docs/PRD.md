# Vinxa Live — Product Requirements Document

**Track:** Vinxa Web (browser-based, zero install) · **Event:** Escape Velocity Hackathon 2.0 (4 Dec 2026) · **Product Lead:** Ayush Bardhani · **Team Members:** Ayush Bardhani, Kaushal Sharma, Md. Faiz, Wishwa Pratap Chauhan · **Mentor:** Not yet assigned

## Target User & Problem

**Persona:** A team lead on back-to-back calls.
**Job to be done:** _"I want to open a link, hit record, and get clean notes I can share before my next meeting starts."_

Leads moving between calls lack time to take minutes, verify owners, or search past discussions. Bot guests feel intrusive, desktop tools add setup friction, and many apps store raw audio or obscure recording state.

## Solution ("Open a tab. Start talking.")

**Vinxa Live** runs in desktop Chrome and Edge with a static offline landing page (`/`) and local recordings dashboard (`/dashboard`). After explicit source-specific consent, it captures microphone, shared browser tab audio, or both via Web Audio (`AudioWorklet` to 16 kHz mono PCM16LE) across three spoken-language modes (`English`, `Hindi`, `Hindi + English (mixed)`), streams audio over WebSocket to Fastify, renders live speaker-labeled partials and finals (`Speaker 1`, `Speaker 2`), and writes final segments to SQLite. Stopping closes the socket immediately while optional post-recording speaker refinement (`SPEAKER_REFINEMENT=auto` from server RAM only) and background LLM jobs generate a title, summary, decisions, and action items in a selectable notes language (default `English`, including `Hindi` and `Hinglish (Roman script)`) with transcript-verified owners, plus non-blocking background English transcript translation (`segments.text_en`, `English | As spoken` toggle) for non-English live meetings. Users can rename title and speakers, regenerate notes in another language, search with FTS5 across both original and translated text (Latin & Devanagari), ask English or Hindi grounded questions with persisted per-thread chat history (`POST /api/ask`, `GET/DELETE /api/chat`), export Markdown or Unicode PDF (choosing `English` or `As spoken` transcript, flagging unsupported scripts honestly), share revocable read-only links, or permanently delete meetings (which also wipes any saved chat pairs citing the meeting). An offline `Demo mode` (`isDemo`) provides an explicitly labeled simulated fallback.

## Must-Have Scope (`R1`–`R7`, `W1`–`W7`)

- **Core (`R1`–`R7`) — Implemented and unit/mock tested; live browser check pending:** `R1` live transcript, `R2` speaker labels with per-meeting rename, `R3` structured summary/decisions/action items with non-destructive retry, `R4` FTS5 search with highlighted snippets, `R5` Markdown and PDF exports, `R6` consent-before-capture plus persistent indicator/tab title, and `R7` hard delete returning 404 on shared links.
- **Web Track (`W1`–`W7`) — Implemented; real Chrome/Edge and cloud check pending:** `W1` microphone, `W2` shared browser tab audio (`getDisplayMedia`), `W3` low-lag stream with 30s reconnect buffer, `W4` speaker + `mm:ss` transcript lines, `W5` post-stop notes, `W6` revocable 256-bit read-only `/shared/[token]`, and `W7` desktop Chrome/Edge support guard.

## Non-Goals & Trade-Offs

- **Web track over desktop/bot:** Zero install and works with browser calls, trading off mobile/Safari capture.
- **Mock-first adapters:** Local mocks keep CI and offline demos working without keys alongside Deepgram, Gemini, OpenAI, and Anthropic adapters.
- **Local SQLite without audio storage:** Keeps deployment simple (`POST /api/meetings/:id/audio` omitted).
- **No user authentication:** Fast single-operator setup; unsuitable for public multi-user hosting without auth.
- **Deferred stretch items:** Highlights UI/persistence, webhooks, semantic/vector-embedding search (Ask your meetings uses keyword FTS5 retrieval), and the `whisper-local` sidecar remain unbuilt.

## Success Measures

- Live STT lag **p95 under 2000 ms** on real speech: _not yet measured on real speech_ — `[FILL IN p50/p95 after real test]`.
- Zero `getUserMedia` or `getDisplayMedia` calls before explicit consent (unit tested).
- Hard delete removes rows, FTS index, share tokens, and WAL data (`404` test passes).
- A first-time user can run setup, record or test Demo Mode, edit, and export from the README alone.

---

- **Google Meet Bot with participant-stream speaker attribution (Phase 11):** Visible `"Vinxa Bot"` join/waiting-room lifecycle (`BOT_PROVIDER=recall` with offline `MockBotProvider` default), stable `Speaker N` mapping with resolved display names across transcripts, notes, exports, Ask, and `/shared/[token]`, restricted webhook ingress, and Recall media cleanup.

**Sign-Off:** Product Lead: `_____________________` · Mentor: `_____________________` · Date: `_____________`
