# Vinxa Live — Privacy, Consent & Data Handling

This document explains how Vinxa Live collects, transmits, retains, shares, and deletes data based strictly on the implemented codebase.

---

## 1. Who Is Told What and When

- **Before capture (`POST /api/meetings` + UI consent gate):**
  - Audio permissions (`getUserMedia` / `getDisplayMedia`) are never requested until the user clicks the consent confirmation button and the server records `consent_at` (`consent: true` validated with Zod).
  - Source-specific consent text informs the operator clearly before starting:
    - **Microphone (`mic`):** States microphone audio will be captured and transcribed live and requires everyone in the conversation to know and agree.
    - **Browser tab (`tab`):** Explicitly discloses that audio from the shared browser tab (including other participants' voices) will be recorded and transcribed live.
    - **Both (`both`):** Discloses that both microphone and shared browser tab audio (including other participants' voices) are captured.
    - **Post-recording cloud refinement (`mic` / `tab` / `both`):** All live consent prompts also state in plain language that with live cloud providers, recording audio is sent to the speech provider a second time after Stop to refine speaker labels, is held only in server memory until that finishes, and is never stored by this app.
    - **Demo Mode (`demo: true`):** States plainly that nothing is recorded from the microphone or browser tab and that the conversation played is simulated.
- **During capture (persistent visibility):**
  - The browser tab title changes to `● Recording — Vinxa Live` (or `● Demo playback — Vinxa Live` in Demo Mode).
  - A live status pill stays visible showing the active source (`Microphone`, `Tab`, `Mic + Tab`, or `Demo (simulated) · Simulated`) and elapsed timer.
  - In Demo Mode, a dedicated warning banner (`Demo (simulated), not your voice`) stays pinned on screen.
  - If an active track ends (`track.onended`), capture stops gracefully or notifies `"Microphone disconnected — continuing with tab audio."` when continuing tab-only.

---

## 2. What Is Collected & Where Each Piece Goes

| Data                                                           | Captured / Generated?                                                        | Stored Locally in SQLite (`DATABASE_PATH`)?                                                                                                                                                                                                              | Sent Outside the Server?                                                                                                                                                                                                                                                                       |
| :------------------------------------------------------------- | :--------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Live audio frames (16 kHz PCM16LE)**                         | Captured in browser (`AudioWorklet`)                                         | **No** — audio is never written to disk (`POST /api/meetings/:id/audio` is not implemented); held temporarily in server RAM (~1.9 MB/min) during live cloud sessions when `SPEAKER_REFINEMENT=auto` and freed immediately after refinement/cancel/delete | Sent over WebSocket to `STT_PROVIDER` (stays in-process under `mock` / `demo: true`; streamed over TLS WebSocket to **Deepgram** when `STT_PROVIDER=deepgram`) and, when post-recording refinement runs, posted once in memory as WAV to Deepgram `/v1/listen` after Stop                      |
| **Meeting metadata & `consent_at`**                            | Created on consent click                                                     | **Yes** (`meetings` table)                                                                                                                                                                                                                               | No                                                                                                                                                                                                                                                                                             |
| **Transcript segments (`Speaker N`, plus optional `text_en`)** | Emitted by STT provider; optionally translated after notes by `LLM_PROVIDER` | **Yes** (`segments` + FTS5 `search_idx`)                                                                                                                                                                                                                 | Sent over HTTPS to `LLM_PROVIDER` (**Gemini**, **OpenAI**, or **Anthropic**) for notes, background English transcript translation (~6,000-char nonce-delimited batches when `language` is Hindi/mixed and non-mock/non-demo), or **Ask** Q&A passages; stays local under `mock` / `demo: true` |
| **Structured notes (title, summary, decisions, action items)** | Returned by `LLM_PROVIDER`                                                   | **Yes** (`meetings`, `decisions`, `action_items`, `search_idx`)                                                                                                                                                                                          | Viewable only in app UI, downloaded exports, or active `/shared/<token>`                                                                                                                                                                                                                       |
| **Saved Ask chat history (`chat_messages`, refs)**             | User questions & Ask answers                                                 | **Yes** (`chat_messages`, `chat_message_sources` refs only)                                                                                                                                                                                              | Matching passages are sent to `LLM_PROVIDER` during live Ask queries; stored history stays local and is never included in exports or `/shared/<token>`                                                                                                                                         |
| **Custom speaker display names**                               | User input on `/meetings/[id]`                                               | **Yes** (`speaker_names` table)                                                                                                                                                                                                                          | Viewable in exports and active `/shared/<token>`                                                                                                                                                                                                                                               |

- **No authentication (including cross-meeting Ask & saved chat history):** Vinxa Live has **no user login**. Anyone with network access to `localhost:3000` (or the LAN IP when running `dev:lan`) and `:4000` can view, edit, export, share, delete, query **Ask your meetings**, or read saved Ask chat questions and answers across non-demo recordings (`/shared/[token]` does not expose Ask or chat history).
- **Chat retention:** Questions and answers sent with `save: true` are stored locally in SQLite (with source references re-hydrated dynamically from `segments`, never copying transcript text) until you click **Clear chat** (`DELETE /api/chat`), exceed the 200-message per-thread cap, or permanently delete any cited meeting.

---

## 3. Retention

- **Local data:** Stored in the local SQLite database until the user permanently deletes a meeting (`DELETE /api/meetings/:id`). Empty meetings aborted before receiving a live transcript segment are cleaned up automatically when setup fails.
- **External third-party providers:** When real cloud providers (`STT_PROVIDER=deepgram` or `LLM_PROVIDER=gemini|openai|anthropic`) are configured on non-demo meetings, audio streams and transcript text leave the server to those vendors, which apply their own retention and privacy policies outside Vinxa Live's control. Review your active provider account settings before recording sensitive conversations.

---

## 4. Permanent Deletion & Honest Limits

Triggering **Delete** (in `/dashboard`, `/meetings/[id]`, or `DELETE /api/meetings/:id`) shows an explicit confirmation dialog (focusing **Cancel** by default) detailing permanent removal across every local store:

1. Rejects with HTTP `409` if a live WebSocket recording is active (`Stop recording` must finish first).
2. Calls `SpeakerRefinementManager.cancel(id)`, `NotesJobManager.cancel(id)`, and `TranslationJobManager.cancel(id)` so in-flight batch diarization, notes, or translation LLM calls abort immediately, release any buffered RAM audio, and cannot write back after deletion (`setNotes`, `applyRefinedSpeakers`, `applyTranslatedSegments`, and `indexMeeting` also re-verify meeting state inside SQLite transactions).
3. Inside one SQLite transaction: deletes every Ask chat pair (`user` + `assistant` messages matching `pair_id` via `chat_message_sources.meeting_id`) referencing that meeting — including global cross-meeting Q&A pairs citing multiple meetings (for example A and B), because the saved answer may contain content from the deleted meeting while keeping meeting B and unrelated chats intact — then removes `search_idx` FTS5 entries, clears `share_token`, and deletes the `meetings` row (cascading to `segments`, `decisions`, `action_items`, `highlights`, `speaker_names`, and the meeting's own `chat_messages` thread). Connections enforce `PRAGMA secure_delete = ON`.
4. Runs `PRAGMA wal_checkpoint(TRUNCATE)` so deleted bytes do not linger in the `-wal` file or freed SQLite pages.
5. Removes any referenced `audio_path` file only after path-traversal validation confines it inside `AUDIO_DIR` (in normal operation `audio_path` is always `NULL`).

- **Google Meet Bot & Media Deletion (`BOT_PROVIDER=recall`):**
  - Complete Google Meet URLs, meeting access codes, unnecessary participant emails, and presigned provider `download_url` values are **never** saved in SQLite or written to logs.
  - Video capture is disabled (`video_mixed_mp4: null`). After downloading and validating the final transcript over an SSRF-checked `https:` URL (never forwarding Recall `Authorization` headers), Vinxa Live triggers `POST /api/v1/bot/{id}/delete_media/` and tracks `bot_media_deletion_status` (`pending | deleted | failed`), offering retries when cleanup fails.
  - **Restricted public webhook ingress:** Public webhook traffic runs on a separate HTTP server (`WEBHOOK_INGRESS_PORT`, exposing **only** `POST /api/webhooks/recall`) with raw-body Standard Webhooks / Svix HMAC-SHA256 verification, 5-minute replay rejection, 256 KiB size limit, and durable SQLite deduplication (`bot_webhook_events`). Private API routes remain inaccessible (`404`) on that ingress.
- **Hard deletion:** When an active bot meeting is permanently deleted, `BotLifecycleManager` cancels local tracking, sends best-effort `leave_call` + `delete_media` to Recall, wipes all SQLite/FTS/participant rows, and ensures late arriving webhooks never recreate deleted rows.

---

**Honest Limits of Deletion & Bot Retention:**

- Zero Recall retention is **not** claimed unless remote `bot_media_deletion_status` confirms `"deleted"` or account retention is configured; audio/transcripts processed by external vendors remain subject to their policies until deleted.
- Files already downloaded by a user (`export.md`, `export.pdf`) or copied out of shared notes exist outside Vinxa Live and cannot be deleted remotely.
- Audio or transcripts already processed by external cloud STT/LLM providers remain governed by each third-party vendor's retention policy.

- Share tokens are generated with `crypto.randomBytes(32).toString("base64url")` (256 bits of entropy).
- `GET /api/shared/:token` omits internal fields (`consentAt`, `audioPath`, `shareToken`, `lastNotesError`).
- `/shared/[token]` renders read-only on the Next.js server (`force-dynamic`, `cache: "no-store"`), sets `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, and `robots: noindex, nofollow`, and renders no Edit, Export, Share, or Delete controls and no provider details.
- Clicking **Stop sharing** or deleting the meeting revokes access immediately (HTTP `404`).

---

## 6. Logging Policy & XSS / Injection Guards

- Server logs redact `/api/shared/<token>` URLs to `/api/shared/[REDACTED]` and scrub configured authorization headers.
- Transcript text, translated transcript text (`text_en`), audio frames, Ask questions/passages/answers, LLM prompts, action-item owner names, and LLM responses are **never** written to server logs (errors log only non-sensitive metadata and `errorClass`, and finalize/translation diagnostics log only counts and durations, scrubbing any API keys).
- All user/model strings render as React text nodes (zero `dangerouslySetInnerHTML`, enforced via ESLint `"react/no-danger": "error"` and an automated test) and Markdown/HTML syntax is neutralized on export. LLM prompts isolate transcript content and Ask questions/passages inside per-request random nonce delimiters (`<transcript-<16-hex>>`, `<question-<16-hex>>`, `<sources-<16-hex>>`).

---

## 7. What Demo Mode Does & Does Not Do

- Meetings created with **Demo mode** (`is_demo = 1`) **do**: confirm explicit simulated-playback consent, open a live WebSocket stream, stream scripted fixture utterances from `MockSttProvider`, generate notes via `MockLlmProvider`, display persistent `Demo (simulated), not your voice` banners and `Simulated` source labels (UI, `.md`, `.pdf`, `/shared/[token]`), and exercise persistence/rename/search/export/delete locally.
- Demo Mode **does not**: request or open your microphone (`getUserMedia`), open screen/tab capture (`getDisplayMedia`), record real voice audio, expose single-meeting **Ask** Q&A, include `is_demo = 1` meetings in cross-meeting Ask retrieval, or invoke any configured external cloud STT/LLM provider.
