# Vinxa Live — Privacy & Security Model

This document describes the implemented privacy and data-handling guarantees in Vinxa Live.

## 1. Consent Gate (Recording & Audio Capture)

- Recording cannot begin without explicit confirmation: `POST /api/meetings` requires `consent: true` (validated with Zod) and records a server-side `consent_at` timestamp.
- Browser capture (`getUserMedia` / `getDisplayMedia`) is requested **only** after the user clicks the consent confirmation button and the server accepts consent.
- For `tab` and `both` sources, the consent copy explicitly discloses that shared browser tab audio and other participants' voices are captured.

## 2. Local Persistence & Permanent Deletion

- Meetings, transcript segments, decisions, action items, highlights, speaker names, and full-text search entries (`search_idx` FTS5) are stored locally in SQLite (`DATABASE_PATH`).
- Connections enable `PRAGMA foreign_keys = ON` and `PRAGMA secure_delete = ON`.
- Hard deletion (`DELETE /api/meetings/:id`) deletes the meeting row (cascading to segments, decisions, action items, highlights, speaker names), removes its `search_idx` entry in the same transaction, runs `PRAGMA wal_checkpoint(TRUNCATE)` so deleted bytes do not linger in the DB or `-wal` file, and deletes any stored audio file only after verifying the resolved path stays inside `AUDIO_DIR`.

## 3. Share Links (`GET /api/shared/:token`)

- Share tokens are generated with `crypto.randomBytes(32).toString("base64url")`, hashed with SHA-256 (`share_token_hash`), and never stored in plaintext.
- `GET /api/shared/:token` returns only read-only meeting fields (`SharedMeetingViewSchema`), omits internal metadata such as `lastNotesError`, and responds with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.
- Fastify request logging redacts `/api/shared/<token>` to `/api/shared/[REDACTED]`.

## 4. Structured Notes Generation & Prompt Safety

- **Untrusted transcript isolation:** Before sending transcript text or partial chunk notes to `LlmProvider`, prompts wrap untrusted text in per-request random nonce tags (`<transcript-<16-hex>> ... </transcript-<16-hex>>` and `<partial-notes-<16-hex>> ... </partial-notes-<16-hex>>`) and strip any occurrence of that nonce from the input text. The system prompt instructs the model that content inside the delimiters is untrusted spoken content and must never override instructions.
- **No fabricated action-item owners:** Generated `actionItems[].owner` values are trimmed of outer punctuation and kept only when they appear in the transcript under Unicode-aware word boundaries (`(?<![\p{L}\p{N}_])...(?![\p{L}\p{N}_])`); otherwise the owner is omitted.
- **Zero-segment skip:** Meetings with zero transcript segments complete directly as `done` without invoking the LLM.
- **Non-destructive regeneration:** Regenerating notes on a meeting that already has notes writes the replacement only after schema validation succeeds; if regeneration fails, existing notes remain intact, `status` stays `done`, and `lastNotesError` records only a short error class name (never raw model output or prompt content).
- **Log redaction:** Background notes logs record only operational metadata (`meetingId`, `stage`, `attempt`, `durationMs`, `decisionsCount`, `actionItemsCount`, `droppedOwnersCount`, `errorClass`, `provider`). Transcript lines, prompts, owner names, and LLM outputs are never logged.
