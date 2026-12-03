# Vinxa Live — Privacy & Security Model

This document describes the implemented privacy and data-handling guarantees in Vinxa Live.

## 1. Consent Gate & Live Audio Streaming

- Recording cannot begin without explicit confirmation: `POST /api/meetings` requires `consent: true` (validated with Zod) and records a server-side `consent_at` timestamp.
- Browser capture (`getUserMedia` / `getDisplayMedia`) is requested **only** after the user clicks the consent confirmation button and the server accepts consent.
- For `tab` and `both` sources, the consent copy explicitly discloses that shared browser tab audio and other participants' voices are captured.
- **Audio streaming & third-party providers:** Live PCM audio frames are streamed over WebSocket directly to the configured speech-to-text provider (`STT_PROVIDER`: local `mock` by default, or cloud `deepgram`) and are **not** stored on disk by Vinxa Live unless audio upload/storage is enabled in a later phase (`POST /api/meetings/:id/audio` is not yet implemented). During post-recording summarization, assembled transcript lines are sent to the configured LLM provider (`LLM_PROVIDER`: local `mock` by default, or cloud `gemini`, `openai`, or `anthropic`). When cloud speech or LLM providers are active, audio/transcript data leaves your machine and those providers apply their own privacy and data-retention policies outside Vinxa Live's local hard delete.

## 2. Local Persistence & Permanent Deletion

- Meetings, transcript segments, decisions, action items, highlights, speaker names, and full-text search entries (`search_idx` FTS5) are stored locally in SQLite (`DATABASE_PATH`).
- Connections enable `PRAGMA foreign_keys = ON` and `PRAGMA secure_delete = ON`.
- Hard deletion (`DELETE /api/meetings/:id`) checks whether a live WebSocket stream is active (`409` if recording), cancels any pending or in-flight background notes job (`NotesJobManager.cancel()`), deletes the meeting row (cascading to segments, decisions, action items, highlights, speaker names), removes its `search_idx` entry in the same transaction, runs `PRAGMA wal_checkpoint(TRUNCATE)` so deleted bytes do not linger in the DB or `-wal` file, and removes any referenced `audio_path` file only after verifying the resolved path stays strictly inside `AUDIO_DIR`.
- Both `setNotes()` and `indexMeeting()` check inside their SQLite transaction that the meeting row still exists before writing, preventing post-delete resurrection.

## 3. Search & XSS Protection

- Full-text search (`GET /api/search?q=`) sanitizes and double-quotes every query token (applying FTS5 prefix matching only on the final token when `>= 2` characters) and extracts snippet fragments using per-query random nonce markers parsed into structured `{ text, match: boolean }` parts.
- The frontend renders highlighted snippets strictly as React text nodes and `<mark>` elements — `dangerouslySetInnerHTML` is never used.

## 4. Exports (`.md` and `.pdf`)

- Exports (`GET /api/meetings/:id/export.md` and `GET /api/meetings/:id/export.pdf`) include: title, metadata (date, duration, source, language), Summary, Decisions, Action items, and the full timestamped Transcript with speaker display names (`Notes unavailable.` when `status === "notes_failed"`).
- Responses are generated on demand in memory with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, sanitized ASCII fallback + RFC 5987 `filename*` attachment headers, and Markdown/HTML injection neutralization.
- PDFs embed bundled OFL-licensed `Noto Sans` and `Noto Sans Devanagari` static fonts (`apps/server/assets/fonts/`). If fonts fail to load, PDF export falls back to built-in Helvetica, replaces unsupported glyphs with `?`, and logs only `meetingId` and `errorClass`.

## 5. Share Links (`/shared/:token` & `GET /api/shared/:token`)

- Share tokens are generated with `crypto.randomBytes(32).toString("base64url")` (256 bits of randomness) and stored in `meetings.share_token`.
- `GET /api/shared/:token` returns only read-only meeting fields (`SharedMeetingViewSchema`: title, started/ended/duration metadata, source, language, summary, decisions, action items, transcript, speaker display names) and excludes `consentAt`, `audioPath`, `shareToken`, and `lastNotesError`.
- Next.js `/shared/[token]` renders dynamically (`force-dynamic`) on the server via `API_INTERNAL_URL` with `cache: "no-store"` so viewers never contact the API port directly and revoked/deleted links immediately return HTTP `404` (`notFound()`).
- Both `/api/shared/:token` and `/shared/[token]` emit `Cache-Control: no-store` and `Referrer-Policy: no-referrer`, and `/shared/[token]` emits `robots: noindex, nofollow`.
- Fastify request logging redacts `/api/shared/<token>` to `/api/shared/[REDACTED]`. Neither `/shared/[token]` SSR fetches nor error handlers log tokens or internal URLs.

## 6. Structured Notes Generation & Prompt Safety

- **Untrusted transcript isolation:** Prompts wrap transcript text and partial chunk notes in per-request random nonce tags (`<transcript-<16-hex>> ... </transcript-<16-hex>>` and `<partial-notes-<16-hex>> ... </partial-notes-<16-hex>>`), stripping colliding nonces and instructing the model to treat everything inside as untrusted spoken content.
- **No fabricated action-item owners:** Generated `actionItems[].owner` values are kept only when present in the transcript under Unicode word boundaries; otherwise the owner is omitted.
- **Zero-segment skip:** Meetings with zero transcript segments complete directly as `done` without invoking the LLM.
- **Non-destructive regeneration:** Regenerating notes replaces previous notes only on validated success; failures keep previous notes intact as `done` and record only an error class name in `lastNotesError`.
- **Log redaction:** Server logs never include transcript text, prompts, owner names, share tokens, or LLM outputs.
