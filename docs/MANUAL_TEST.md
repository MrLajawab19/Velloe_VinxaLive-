# Manual Test Checklist (Phases 2–9a)

Run the app locally (`npm run dev`, or with real providers configured in `.env` after `npm run check:providers`):

> **Verification status:** Automated unit/integration Vitest suites (109 tests) and CLI simulator (`npm run sim`, `npm run sim -- --demo`, `npm run seed`) pass against mocks/fakes. Every browser UI, hardware audio, LAN device, and real-cloud item below is marked **`[Needs human check]`** until verified interactively in desktop **Chrome** and **Edge**.

## Phase 2 & Core Capture

1. **[Needs human check] Consent blocks capture:**
   - Open `http://localhost:3000`, click **Open dashboard** (or **Start recording**).
   - Confirm the browser does **not** prompt for microphone or screen/tab access before clicking **"I understand and everyone present has agreed"**.
   - Select **Microphone**, **Browser tab**, and **Both** in turn and confirm the consent statement updates per source (mentioning shared browser tab audio and other participants' voices for Tab/Both).
2. **[Needs human check] Microphone only (`mic`):**
   - Allow microphone access and click **"I understand and everyone present has agreed"**.
   - Confirm the recording indicator displays `Recording · Microphone` with pulsing red dot, elapsed `mm:ss` timer, `Latency: n/a (mock)`, and `● Recording` browser tab title.
   - Deny microphone permission in a separate check and confirm a friendly error with **Try again** appears and no empty meeting remains on `/`.
3. **[Needs human check] Live transcript & Stop flow:**
   - Confirm partial (lighter italic) text updates and commits to `Speaker N` lines with `mm:ss` timestamps.
   - Scroll up and confirm **Jump to live** appears and snaps back to bottom.
   - Click **Stop recording** and confirm navigation to `/meetings/[id]` with status `done` and saved transcript.
4. **[Needs human check] Refresh / tab close mid-recording recovery:**
   - Refresh (`F5`) mid-recording after at least 1 final line; confirm `/` lists the meeting as `done` with saved segments intact.
5. **[Needs human check] Unsupported browser check:**
   - When `getUserMedia` or `AudioWorkletNode` is missing, confirm `/record` shows the unsupported-browser message.

## Phase 3a: Tab Audio, Mixing, and Reconnect

6. **[Needs human check] Browser tab only (`tab`):**
   - Open a second browser tab playing speech/audio (e.g. a video or meeting tab).
   - On `/record`, select **Browser tab** and click **"I understand and everyone present has agreed"**.
   - Verify the Vinxa tab itself is excluded from the picker (`selfBrowserSurface: "exclude"`), select the target **Browser Tab** with **Share tab audio** checked, and click **Share**.
   - Confirm the indicator shows `Recording · Tab`, tab audio remains audible locally, and live transcript appears.
7. **[Needs human check] Tab without "Share tab audio" checkbox (or cancelled picker):**
   - Select **Browser tab**, confirm consent, and either click **Cancel** in the browser picker or uncheck **Share tab audio** before sharing.
   - Confirm a clear error message with a **Try again** button appears, all tracks are stopped, and no empty meeting is left on `/`.
   - Note if `InvalidStateError` (transient activation expired) occurs after slow API creation: clicking **Try again** opens the picker cleanly on a fresh gesture.
8. **[Needs human check] Both (`Mic + Tab`) — use headphones to avoid echo:**
   - Put on **headphones** so tab playback does not feed back into your microphone.
   - Select **Both (Mic + Tab)**, confirm consent, grant microphone access, and share a browser tab with audio.
   - Confirm the indicator shows `Recording · Mic + Tab`.
9. **[Needs human check] Stop sharing mid-recording:**
   - In **Browser tab** mode, click Chrome/Edge's **Stop sharing** banner button mid-recording.
   - Confirm capture stops gracefully, the meeting finalizes to `done`, and saved segments are kept.
10. **[Needs human check] Unplug microphone in Both mode:**
    - In **Both (Mic + Tab)** mode, disconnect/mute-end the microphone hardware track while tab sharing stays active.
    - Confirm a visible notice states `"Microphone disconnected — continuing with tab audio."`, the indicator updates to `Tab`, and recording continues without stopping.
11. **[Needs human check] Drop network briefly (reconnect recovery):**
    - With a live streaming provider (or simulated drop), temporarily disconnect the network / drop the upstream STT connection mid-recording.
    - Confirm the `"Reconnecting..."` banner appears, audio buffers locally, and once connectivity returns within 5 attempts the banner clears back to `Status: live` with monotonic timestamps.

## Phase 4: Notes Generation & Regeneration

12. **[Needs human check] Automatic background notes after stopping:**
    - Record at least one final segment and click **Stop recording**.
    - Confirm the app navigates immediately to `/meetings/[id]` without blocking on the LLM; if still generating, confirm the `"Generating notes..."` spinner polls cleanly and transitions automatically to `"Ready"` (`status: "done"`).
    - Confirm `/` displays status badges (`Generating notes`, `Ready`, `Notes failed`, `Recording`).
13. **[Needs human check] Structured notes display:**
    - On `/meetings/[id]` when `status === "done"`, verify the **Summary**, **Decisions** (or `"No decisions were recorded"`), **Action items** (with owner or `"Unassigned"`, or `"No action items were recorded"`), and timestamped transcript render cleanly.
14. **[Needs human check] Empty / zero-segment recording:**
    - Start a recording and click **Stop recording** before any final transcript segment arrives.
    - Confirm the meeting finishes directly as `"done"` and displays `"No speech was captured in this recording."` without showing a notes failure.
15. **[Needs human check] Regenerate notes & error recovery:**
    - Click **Regenerate notes** on a completed meeting (`done`) and confirm it transitions through `"Generating notes..."` back to `"Ready"`.
    - When a meeting is in `notes_failed`, confirm the transcript remains visible alongside a **Retry notes** button.
    - If regeneration fails on a meeting that already had good notes (`lastNotesError !== null`), confirm the warning `"Regeneration failed, showing previous notes."` appears while the previous notes remain intact.

## Phase 5: Library, Search, Export, Share, Delete

16. **[Needs human check] Library search & XSS safety:**
    - On `/`, type a word from a meeting title, summary, transcript segment, decision, or action item into **Search meetings** (at least 2 characters).
    - Confirm results update after ~250 ms debounce, highlight matches cleanly, and clearing the input restores the Recent meetings list.
    - Search for a non-existent keyword (`zzzznotfound`) and confirm `"No meetings match"` is displayed.
17. **[Needs human check] Markdown & PDF exports in real viewers:**
    - On `/meetings/[id]` (for a `done` meeting), click **Export Markdown** and open the downloaded `.md` file in a Markdown viewer/editor; confirm `# Title`, metadata, Summary, Decisions, Action items, and timestamped Transcript appear in order with speaker names.
    - Click **Export PDF** and open the downloaded `.pdf` file in Adobe Reader / Edge / Chrome PDF viewer; confirm formatting, `"Page X of Y"` footers, and visual glyph/conjunct rendering (including Hindi strings such as `क्ष, ज्ञ, श्री` if present in the meeting).
    - Verify both Export buttons are disabled while `status` is `"recording"` or `"finalizing"`.
18. **[Needs human check] Share link (private window & LAN phone):**
    - On `/meetings/[id]`, click **Share**, click **Copy**, and confirm `"Copied"` appears.
    - Open the copied `/shared/<token>` URL in a browser **Incognito / Private window**; confirm the `"Shared read-only notes"` banner, notes, and transcript render with no Edit, Delete, Share, or Export buttons.
    - On another device (phone/laptop) on the same Wi-Fi using `npm run dev:lan` with `PUBLIC_BASE_URL` / `WEB_ORIGIN` set to the host's LAN IP (e.g. `http://192.168.1.42:3000`), open the shared URL and confirm it loads read-only notes over plain HTTP.
    - Click **Stop sharing**, confirm `"Anyone with the link will lose access"`, and reload the private window -> confirm HTTP `404` and `"This link is no longer available"`.
19. **[Needs human check] Permanent Delete confirmation & cleanup:**
    - On both `/` and `/meetings/[id]`, click **Delete** and verify Cancel is focused by default, Escape closes the dialog and restores focus, and the permanent-loss warning lists transcript, notes, search index, share link, and audio.
    - Confirm deletion, verify navigation back to `/`, confirm searching for the deleted meeting shows `"No meetings match"`, and confirm any previously created `/shared/<token>` returns `"This link is no longer available"`.

## Phase 6: Demo Mode, Speaker Rename, Health Gate & Accessibility

20. **Idempotent DB seed (`npm run seed`):** _(CLI pass verified; confirm DB browser state if desired)_
    - Run `npm run seed` twice against mock defaults; verify 3 `Demo (simulated)` meetings (including mixed Hindi + English) are created on run 1, skipped on run 2 (identical counts), and non-demo meetings are untouched.
    - Verify `NODE_ENV=production` causes `npm run seed` to exit with a non-zero status and clear refusal message.
21. **[Needs human check] Demo Mode on `/record`:**
    - Select **Demo mode (simulated conversation, no microphone)**; verify confirmation text clearly states nothing is recorded and conversation is simulated.
    - Confirm clicking **Start simulated demo** does **not** trigger microphone or screen/tab permission prompts, displays the persistent `Demo (simulated), not your voice` banner and `Simulated` source badge, streams mock utterances, and navigates cleanly on Stop.
    - Confirm Demo meetings render `Demo (simulated)` and `Source: Simulated` (never `"Microphone"`) on `/`, `/meetings/[id]`, `/shared/<token>`, `.md`, and `.pdf`.
22. **[Needs human check] Health gate on `/record` & provider badge on `/dashboard`:**
    - On `/dashboard`, verify header pill shows `Mock providers` (or `Live: <stt> + <llm>`) with tooltip and no secret/model/endpoint leakage.
    - Stop the backend server while on `/record`: verify `"Cannot reach the server"` appears with **Retry**, **Start** is disabled, and restarting the backend re-enables **Start** automatically within 5 seconds (or immediately on **Retry**).
23. **[Needs human check] Inline title edit & speaker rename:**
    - On `/meetings/[id]`, click **Edit title**, edit text (`Enter` saves, `Escape` cancels), reload page, and confirm title persists and FTS search matches the new title.
    - Click **Rename** on `Speaker 1`, test invalid duplicate / `Speaker 2` conflict error, save a valid name (e.g. `Priya *Lead*`), and verify transcript rows, Action Item owners, Markdown/PDF exports, and `/shared/[token]` reflect the new name alongside the summary helper note. Click **Reset** to restore `Speaker 1`.
24. **[Needs human check] 404 boundary, responsive mobile layout (375px), & keyboard/reduced-motion:**
    - Visit `/meetings/nonexistent-id` and `/does-not-exist`: confirm friendly 404 states with **Back to meetings**.
    - Inspect `/`, `/record`, `/meetings/[id]` at `375px` viewport width with no horizontal overflow or clipped buttons.
    - Press `Tab` at page top to verify **Skip to content** link focuses `#main-content`; test with OS/browser Reduced Motion enabled to confirm pulse/spin animations stop.

## Phase 7a: Ask Your Meetings (`POST /api/ask`)

25. **[Needs human check] Cross-meeting Ask on `/dashboard` (Mock vs Live LLM):**
    - On `/dashboard`, enter a 2-character question in **Ask your meetings** -> verify Submit stays disabled and `"Enter at least 3 characters"` hint appears.
    - Ask a matching question under Mock providers -> verify the `"Mock mode: showing matching passages only (no AI answer)"` banner and cited source cards appear with links to `/meetings/<id>#seg-N`.
    - Ask a matching question with real LLM keys configured -> verify a plain-text answer appears with `"AI-generated from your transcripts. Check the cited sources."` and cited sources; ask an unrelated nonsense question (`xylophone quantum penguin`) and verify `"I couldn't find that in your saved meetings."`.
    - Rapidly submit twice cleanly -> confirm earlier request does not overwrite newer answer, and hitting submit while loading dims the previous answer cleanly.
26. **[Needs human check] Single-meeting Ask & `#seg-N` deep links:**
    - Click a cited source link from Ask -> verify navigation to `/meetings/<id>#seg-N` scrolls to and briefly highlights the matching transcript segment (instant scroll when Reduced Motion is enabled).
    - Open a **Demo (simulated)** meeting detail page and a `/shared/<token>` read-only page -> confirm the **Ask** panel is absent on both.

## Phase 9a: Landing Page (`/`), Dashboard (`/dashboard`), & Saved Chat History

27. **[Needs human check] Static landing page (`/`) at `375px`, `768px`, and desktop:**
    - Stop the backend server and visit `http://localhost:3000/`: confirm it renders immediately with zero errors and no failed API requests in DevTools Network tab.
    - Check viewports `375px`, `768px`, and desktop: confirm zero horizontal scroll, readable WCAG contrast, mobile `Menu` toggle works, **Coming next** items show **Not available yet** badges, and footer links stay within `/dashboard`, `/record`, and `#...` sections.
    - Click top-nav anchor links via keyboard and confirm focus moves cleanly to each section heading (`prefers-reduced-motion` disables smooth scroll and waveform pulse).
28. **[Needs human check] Dashboard (`/dashboard`) layout & navigation:**
    - Confirm header shows `Logo`, provider badge, connection status, and **Start recording**.
    - Verify section tabs/anchors jump cleanly to **Recordings**, **Ask meetings**, and **How to use** on both `375px` mobile and desktop.
29. **[Needs human check] Chat save, reload persistence, clear chat & cited-meeting delete cascade:**
    - Ask a question on `/dashboard` (`save: true`), reload the page (`F5`), and confirm the saved Q&A pair + sources reappear from `GET /api/chat`.
    - Repeat inside `/meetings/<id>` and verify single-meeting chat stays separate from `/dashboard` global chat.
    - Click **Clear chat**, confirm dialog specifies which thread is deleted, and confirm reload shows an empty thread.
    - Ask a global question on `/dashboard` that cites Meeting A, then permanently delete Meeting A -> verify the global chat pair referencing Meeting A is also gone after reload.

## Phase 10 (Stage 1): Transcript Line Labels & Three-Speaker Verification

30. **[Needs human check] Live partial & consistent `[mm:ss] Speaker:` labels across all 7 views:**
    - Start a mock or live recording on `/record`: confirm the in-progress partial line shows a visible `Live` badge, `[mm:ss]` timestamp, and `Speaker ?:` before any speaker is detected, switching to the last known `Speaker N:` cleanly before being replaced by each finalized `[mm:ss] Speaker N:` line.
    - Stop recording, rename `Speaker 1`, share the meeting, export Markdown and PDF, and run an Ask query: verify every finalized transcript line across `/meetings/[id]`, `/shared/<token>`, `.md`, `.pdf`, and Ask cited sources shows `[mm:ss] <Display Name>:`.
31. **[Needs human check] Scripted three-person turn-taking test (real Deepgram):**
    - Have three speakers take clear, full-sentence turns one at a time in front of the microphone (avoiding overlapping speech or one-word acknowledgments): verify `Speaker 1`, `Speaker 2`, and `Speaker 3` labels and inspect server finalize log counts (`distinctProviderSpeakerCount`, `segmentsPerSpeaker`).

## Phase 10 (Stage 2): Post-Recording Speaker Refinement

32. **[Needs human check] Pre-recorded refinement smoke test (`npm run check:providers -- --refinement`):**
    - With `STT_PROVIDER=deepgram` and a valid `STT_API_KEY` in `.env`, run `npm run check:providers -- --refinement` and verify HTTP `200` (`diarize_model=v2` or automatic `diarize=true` fallback).
33. **[Needs human check] Post-recording speaker refinement UI & 3-speaker recovery:**
    - Record a 3-speaker real-Deepgram conversation (~15–30 s with brief turn switches), click **Stop recording**, and confirm the browser lands immediately on `/meetings/[id]` displaying `"Improving speaker labels..."` before transitioning to `"Generating notes..."` and then `"Ready"` with `"Speaker labels refined after recording"` beside **Transcript**.
    - Verify mock recordings (`STT_PROVIDER=mock`), Demo Mode meetings, or `SPEAKER_REFINEMENT=off` go straight to `"Generating notes..."` and finish with `"Live speaker labels (refinement unavailable)"`, and that `/shared/<token>` and `.md`/`.pdf` exports show no refinement status notices.
34. **[Needs human check] Hard delete during refinement & consent copy:**
    - Confirm consent prompts for `mic`, `tab`, and `both` on `/record` explain that audio is sent a second time after Stop with live cloud providers and kept in server memory only.
    - Delete a meeting while `"Improving speaker labels..."` is active and confirm deletion succeeds with HTTP `200`, the meeting disappears cleanly, and no lingering notes or stale records return.

## Phase 10 (Stage 3): Spoken Language Modes & Notes Language

35. **[Needs human check] Spoken language verification (`npm run check:providers -- --languages`):**
    - With real Deepgram credentials in `.env`, run `npm run check:providers -- --languages` and verify `en`, `hi`, and `multi` across both streaming WS and pre-recorded calls (confirm HTTP/close status & error class only).
36. **[Needs human check] Spoken-language & Hinglish notes test on `/record`:**
    - Select **Hindi + English (mixed)** (`multi`) as spoken language mode (verify note about Devanagari script & lag) and **Hinglish (Roman script)** (`hi-latn`) as notes language; confirm title, summary, decisions, and action items generate in Romanized Hinglish with speaker/participant names intact.
37. **[Needs human check] Regenerate notes in another language & PDF font coverage check:**
    - On `/meetings/[id]`, select **Hindi** (`hi`) and click **Regenerate notes in Hindi** -> verify notes regenerate in Devanagari Hindi, Markdown export includes `Notes language: Hindi`, and PDF renders Latin + Devanagari cleanly.
    - Also test regenerating in **Japanese** (`ja`) -> verify **Export PDF** is disabled with the unsupported-script explanation while **Export Markdown** and the web page display Japanese cleanly, and that a simulated regeneration failure preserves previous notes and previous `notes_language`.

## Phase 10 (Stage 4): English Transcript Translation

38. **[Needs human check] Post-notes English translation & `English | As spoken` toggle (`/meetings/[id]`):**
    - With real `LLM_PROVIDER=gemini` and spoken language `Hindi` or `Hindi + English (mixed)`, verify notes finish first while the Transcript header displays `Translating...` and original text, then flips automatically to `Translated to English` with the **English | As spoken** toggle (defaulting to `English`).
    - Toggle between `English` and `As spoken` during polling or speaker renames and confirm speaker names, `[mm:ss]` timestamps, and `#seg-N` deep-link highlights remain consistent in both views.
39. **[Needs human check] Historical translation, retry, bilingual search/Ask, export & shared toggle:**
    - Open a historical non-English meeting without translation and click **Translate to English** (or **Retry translation** after an unavailable failure); verify English-only meetings do not show translation controls.
    - Search SQLite FTS for both Hindi keywords and English translated keywords without duplicate rows; ask an English Ask question about a Hindi meeting and verify sources include `[English translation: ...]` while preserving original `idx`, timestamp, and speaker name.
    - Toggle `English` / `As spoken` on `/meetings/[id]` and verify **Export Markdown** / **Export PDF** reflect the active transcript view alongside `Notes language:` and `Transcript:` metadata; verify `/shared/<token>` offers the read-only toggle without exposing private chat.

## Phase 11: Vinxa Meeting Bot & Accurate Speaker Attribution

40. **Provider connectivity & ingress isolation (`npm run check:providers -- --bot`):**
    - Run `npm run check:providers -- --bot` (offline mock mode verifies HMAC raw-body self-test and restricted webhook ingress returning `404` for private routes without creating paid bots).
    - With real `BOT_PROVIDER=recall`, `RECALL_API_KEY`, `RECALL_REGION`, and `RECALL_WEBHOOK_SECRET`, run `npm run check:providers -- --bot` to confirm HTTP `200` on `/api/v1/bot/?limit=1`.
41. **Offline simulated Google Meet Bot (`/record`):**
    - Select **Google Meet Bot**, paste `https://meet.google.com/abc-defg-hij`, check **Simulate bot locally** (or keep `BOT_PROVIDER=mock`), confirm the consent checkbox, and click **Send Vinxa Bot**.
    - Verify `Simulated Vinxa Bot` banners appear, 3 named speakers (`Aarav Mehta`, `Priya Nair`, `Vikram Rao`) stream with overlapping timestamps intact, `speakerRefinement` stays `"skipped"`, notes generate once using display names, and exports/Ask/share reflect resolved participant names.
42. **[Needs human check] Live 3-speaker + overlapping speech Google Meet test (`BOT_PROVIDER=recall`):**
    - Start a restricted tunnel forwarding ONLY `PORT 4001` (`WEBHOOK_INGRESS_PORT`) and configure `PUBLIC_WEBHOOK_URL=https://<tunnel-host>` and your Recall workspace webhook URL `https://<tunnel-host>/api/webhooks/recall`.
    - Have 3 participants join a Google Meet on separate devices (`Participant A`, `Participant B`, `Participant C`), paste the link on `/record`, accept consent, admit **Vinxa Bot** from the waiting room, speak individually and briefly talk over each other (`Participant B` overlapping `Participant C`), then click **Remove Vinxa Bot** or end the call.
    - Verify live statuses (`Joining -> Waiting for host admission -> Recording -> Call ended -> Processing final transcript -> Ready`), preserved overlapping segments attributed accurately by platform participant name, `Provider media deleted` confirmation, and `404` on `/api/meetings` through the tunnel URL.

## 13. Local Ollama + Folders + `sqlite-vec` Hybrid Vector RAG

1. Pull a small local chat model and embedding model with Ollama:
   ```powershell
   ollama pull qwen2.5:3b
   ollama pull nomic-embed-text
   ```
2. Set `.env`:
   ```env
   LLM_PROVIDER=ollama
   LLM_MODEL=qwen2.5:3b
   OLLAMA_BASE_URL=http://127.0.0.1:11434
   EMBEDDING_PROVIDER=auto
   EMBEDDING_MODEL=nomic-embed-text
   ```
3. Run `npm run check:providers` to confirm `LLM (ollama)` and `Embedding (ollama nomic-embed-text)` report `OK`, then start `npm run dev`.
4. Open `/dashboard`, create two folders (e.g. **Engineering** and **Finance**), and move meetings into them via the Folder dropdowns.
5. Select **Engineering** in the Folders bar and ask a question in **Ask folder: Engineering** — verify the answer cites only meetings in **Engineering**, persisted cleanly under that folder's chat thread.
6. Open any single meeting (`/meetings/<id>`) and ask a question in its meeting Ask panel — verify single-meeting Q&A works independently from folder-level Q&A.
