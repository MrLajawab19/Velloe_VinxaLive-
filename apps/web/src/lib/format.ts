import type { HealthProviders, MeetingSource } from "@vinxa/shared";
export {
  formatDurationHuman,
  formatMeetingSourceDisplay,
  formatSourceLabel,
  formatTimestampMmSs,
  formatTranscriptLine,
  formatTranscriptLineParts,
  resolveSpeakerDisplayName,
  UNKNOWN_PARTIAL_SPEAKER_LABEL,
} from "@vinxa/shared";

const DEFAULT_API_BASE_URL = "http://localhost:4000";

export function getApiBaseUrl(): string {
  const raw = process.env.NEXT_PUBLIC_API_URL?.trim();
  const base = raw && raw.length > 0 ? raw : DEFAULT_API_BASE_URL;
  return base.replace(/\/+$/, "");
}

export function getMeetingWsUrl(meetingId: string): string {
  const url = new URL(getApiBaseUrl());
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `/ws/meetings/${encodeURIComponent(meetingId)}/stream`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

/**
 * Maps validated health providers into display text and explanatory tooltip without revealing keys/models/endpoints.
 */
export function formatProviderBadge(providers: HealthProviders): {
  label: string;
  tooltip: string;
  isMock: boolean;
} {
  const vecLabel = providers.vectorDb ? ` + ${providers.vectorDb}` : "";
  if (providers.stt === "mock" && providers.llm === "mock") {
    return {
      label: `Mock providers${vecLabel}`,
      tooltip:
        "Simulated speech-to-text and notes are active (mock providers) with local sqlite-vec vector index. No cloud API keys or external calls are made.",
      isMock: true,
    };
  }
  const llmDisplay =
    providers.llm === "ollama" && providers.llmModel
      ? `ollama (${providers.llmModel})`
      : providers.llm;
  const embedDisplay =
    providers.embedding && providers.embeddingModel
      ? ` | Embed: ${providers.embedding} (${providers.embeddingModel})`
      : "";
  return {
    label: `Live: ${providers.stt} + ${llmDisplay}${vecLabel}`,
    tooltip: `STT: ${providers.stt} | LLM: ${llmDisplay}${embedDisplay}${providers.vectorDb ? ` | Vector DB: ${providers.vectorDb}` : ""}`,
    isMock: false,
  };
}

const REFINEMENT_CONSENT_NOTE =
  "With live cloud providers, recording audio is sent to the speech provider a second time after Stop to refine speaker labels, is held only in server memory until that finishes, and is never stored by this app.";

const BOT_CONSENT_NOTE =
  'Vinxa Bot will join your Google Meet call visibly as "Vinxa Bot" (the host may need to admit it from the waiting room), capture audio and transcripts, and process them through external providers unless running in simulated mode. Everyone in the call must be informed and agree before dispatching the bot.';

/**
 * Returns source-specific plain-language consent text required before capture.
 */
export function getConsentCopy(source: MeetingSource): string {
  switch (source) {
    case "mic":
      return `Audio will be captured from your microphone and transcribed live. Everyone in the conversation must know and agree before recording starts. ${REFINEMENT_CONSENT_NOTE}`;
    case "tab":
      return `Audio from the shared browser tab (including other participants' voices) will be recorded and transcribed live. Everyone in the call must know and agree before recording starts. ${REFINEMENT_CONSENT_NOTE}`;
    case "both":
      return `Audio from both your microphone and the shared browser tab (including other participants' voices) will be recorded and transcribed live. Everyone in the call must know and agree before recording starts. ${REFINEMENT_CONSENT_NOTE}`;
    case "google_meet_bot":
      return BOT_CONSENT_NOTE;
  }
}

/**
 * Returns a human-friendly label for the active audio source(s).
 */
export function formatActiveSourceLabel(
  source: MeetingSource,
  active?: { mic: boolean; tab: boolean },
): string {
  if (source === "google_meet_bot") {
    return "Google Meet Bot";
  }
  if (active) {
    if (active.mic && active.tab) {
      return "Mic + Tab";
    }
    if (active.tab) {
      return "Tab";
    }
    if (active.mic) {
      return "Microphone";
    }
  }
  switch (source) {
    case "mic":
      return "Microphone";
    case "tab":
      return "Tab";
    case "both":
      return "Mic + Tab";
  }
}

export type LatencyTone = "green" | "amber" | "red";

/**
 * Maps p95 transcription lag (ms) to green (< 1200), amber (<= 2000), or red (> 2000).
 */
export function getLatencyBadgeTone(p95Ms: number): LatencyTone {
  if (p95Ms < 1200) {
    return "green";
  }
  if (p95Ms <= 2000) {
    return "amber";
  }
  return "red";
}

/**
 * Maps browser MediaDevices errors into plain-language user messages.
 */
export function describeCaptureError(
  err: unknown,
  source: MeetingSource,
): { message: string; canRetry: boolean } {
  if (err instanceof DOMException) {
    if (err.name === "InvalidStateError") {
      return {
        message:
          'The browser required a fresh click before opening the share picker. Click "Try again" to grant capture permission.',
        canRetry: true,
      };
    }
    if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError") {
      if (source === "tab" || source === "both") {
        return {
          message:
            'Capture permission was cancelled or denied. Click "Try again" and confirm microphone and tab sharing in the browser prompt.',
          canRetry: true,
        };
      }
      return {
        message:
          "Microphone permission was denied. Allow microphone access in your browser settings and try again.",
        canRetry: true,
      };
    }
    if (err.name === "NotFoundError" || err.name === "DevicesNotFoundError") {
      return {
        message: "No microphone was found. Connect a microphone and try again.",
        canRetry: true,
      };
    }
    if (err.name === "NotReadableError" || err.name === "TrackStartError") {
      return {
        message: "Your microphone is busy in another app. Close the other app and try again.",
        canRetry: true,
      };
    }
  }
  return {
    message: err instanceof Error ? err.message : "Could not start audio capture.",
    canRetry: true,
  };
}
