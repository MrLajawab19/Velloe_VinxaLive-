# Manual Test Checklist (Phase 2)

Run the app locally with mock providers:

```bash
npm run dev
```

Verify each item in **desktop Chrome** and **desktop Edge**:

1. **Consent blocks capture:**
   - Open `http://localhost:3000`, click **Start recording**.
   - Verify the browser does **not** prompt for microphone access before you click **"I understand and everyone present has agreed"**.
   - Verify **Browser tab** and **Both** are disabled (`coming soon`).
2. **Microphone permission denied cleanup:**
   - Deny microphone permission when the browser prompts after clicking consent.
   - Verify a clear, friendly error banner is shown on `/record`.
   - Navigate back to `/` and confirm no empty `"recording"` meeting was left in Recent meetings.
3. **Live transcript appearance:**
   - Allow microphone access and click **"I understand and everyone present has agreed"**.
   - Confirm partial (lighter italic) text updates word-by-word and transitions to committed lines with `Speaker 1` / `Speaker 2` / `Speaker 3` and `mm:ss` timestamps.
   - Scroll up in the transcript box and confirm **"Jump to live"** appears and snaps back to the bottom when clicked.
4. **Recording indicator & browser tab title:**
   - Confirm the pulsing red dot, `"Recording"`, and incrementing elapsed `mm:ss` timer remain visible throughout recording.
   - Confirm the browser tab title switches to `● Recording` while active.
5. **Stop flow & detail view:**
   - Click **Stop recording**.
   - Confirm the browser tab title restores, the page navigates to `/meetings/[id]`, status shows `done`, `"Notes will appear here"` placeholders are visible, and the full timestamped transcript with speaker labels is displayed.
6. **Refresh / tab close mid-recording recovery:**
   - Start a recording, wait for at least 1 final transcript line to appear, then refresh the tab (`F5`).
   - Return to `/` and open that meeting — confirm its status is `done` (not stuck in `recording`) and the saved segments remain.
7. **Unsupported browser check:**
   - In an environment without `navigator.mediaDevices.getUserMedia` or `AudioWorkletNode`, confirm `/record` shows the unsupported-browser message instead of the Start flow.
