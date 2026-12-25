"use client";

import {
  ApiErrorSchema,
  type Folder,
  formatDurationHuman,
  formatMeetingSourceDisplay,
  formatNotesLanguageLabel,
  formatSpokenLanguageLabel,
  hasCompleteEnglishTranslation,
  isBotMeetingUnfinished,
  isPdfNotesLanguageSupported,
  ListFoldersResponseSchema,
  type MeetingDetail,
  MeetingDetailSchema,
  NOTES_LANGUAGE_META,
  NOTES_LANGUAGES,
  type NotesLanguage,
  parseContentDispositionFilename,
  RegenerateMeetingResponseSchema,
  resolveSpeakerDisplayName,
  sanitizeExportFilename,
  sanitizeSingleLineInput,
  ShareMeetingResponseSchema,
  type TranscriptExportMode,
  TranslateMeetingResponseSchema,
} from "@vinxa/shared";
import Link from "next/link";
import { notFound, useParams, useRouter } from "next/navigation";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { AskPanel } from "../../../components/AskPanel";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { parseSegmentHashIdx } from "../../../lib/ask";
import { formatTranscriptLineParts, getApiBaseUrl } from "../../../lib/format";
import { buildOwnerShareUrl } from "../../../lib/snippet";

type DetailState =
  | { status: "loading" }
  | { status: "ready"; meeting: MeetingDetail }
  | { status: "not_found" }
  | { status: "error"; message: string };

const POLL_INTERVAL_MS = 2000;
const POLL_HARD_STOP_MS = 3 * 60 * 1000;

function statusBadgeMeta(
  meeting: Pick<MeetingDetail, "status" | "speakerRefinement" | "source" | "botStatus">,
): { label: string; className: string } {
  if (meeting.source === "google_meet_bot" && meeting.botStatus) {
    switch (meeting.botStatus) {
      case "queued":
      case "joining":
        return { label: "Joining", className: "bg-blue-100 text-blue-800" };
      case "in_waiting_room":
        return { label: "Waiting for host admission", className: "bg-amber-100 text-amber-900" };
      case "in_call_not_recording":
        return { label: "In call (waiting)", className: "bg-amber-100 text-amber-800" };
      case "recording":
        return { label: "Recording", className: "bg-red-100 text-red-800" };
      case "call_ended":
        return { label: "Call ended", className: "bg-amber-100 text-amber-900" };
      case "transcript_processing":
        return {
          label: "Processing final transcript...",
          className: "bg-amber-100 text-amber-900",
        };
      case "failed":
        return { label: "Bot failed", className: "bg-red-100 text-red-800" };
      case "done":
        break;
    }
  }
  switch (meeting.status) {
    case "recording":
      return { label: "Recording", className: "bg-red-100 text-red-800" };
    case "finalizing":
      return {
        label:
          meeting.speakerRefinement === "pending"
            ? "Improving speaker labels..."
            : "Generating notes...",
        className: "bg-amber-100 text-amber-800",
      };
    case "done":
      return { label: "Ready", className: "bg-emerald-100 text-emerald-800" };
    case "notes_failed":
      return { label: "Notes failed", className: "bg-red-100 text-red-800" };
  }
}

export default function MeetingDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const id = params?.id ?? "";

  const [state, setState] = useState<DetailState>({ status: "loading" });
  const [pollingTimedOut, setPollingTimedOut] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [selectedRegenerateLanguage, setSelectedRegenerateLanguage] =
    useState<NotesLanguage | null>(null);
  const [transcriptViewChoice, setTranscriptViewChoice] = useState<TranscriptExportMode | null>(
    null,
  );
  const [translatingAction, setTranslatingAction] = useState(false);
  const [leavingBot, setLeavingBot] = useState(false);
  const [retryingMediaDelete, setRetryingMediaDelete] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [toastError, setToastError] = useState<string | null>(null);

  const [exportingFormat, setExportingFormat] = useState<"md" | "pdf" | null>(null);

  const [sharingPending, setSharingPending] = useState(false);
  const [explicitShareUrl, setExplicitShareUrl] = useState<string | null>(null);
  const [copiedNotice, setCopiedNotice] = useState(false);
  const [revokeDialogOpen, setRevokeDialogOpen] = useState(false);
  const [revokePending, setRevokePending] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deletePending, setDeletePending] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [titleSaving, setTitleSaving] = useState(false);
  const [titleError, setTitleError] = useState<string | null>(null);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [folderUpdating, setFolderUpdating] = useState(false);

  const [editingSpeaker, setEditingSpeaker] = useState<string | null>(null);
  const [speakerDraft, setSpeakerDraft] = useState("");
  const [speakerSaving, setSpeakerSaving] = useState(false);
  const [speakerError, setSpeakerError] = useState<string | null>(null);
  const [highlightedSegmentIdx, setHighlightedSegmentIdx] = useState<number | null>(null);

  const pollInFlightRef = useRef(false);
  const pollStartedAtRef = useRef<number | null>(null);
  const activeAbortRef = useRef<AbortController | null>(null);
  const shareInputRef = useRef<HTMLInputElement | null>(null);
  const copiedTimerRef = useRef<number | null>(null);

  const fetchMeeting = useCallback(
    async (signal?: AbortSignal, resetPollWindow = false): Promise<MeetingDetail | null> => {
      if (!id || pollInFlightRef.current) {
        return null;
      }
      pollInFlightRef.current = true;
      try {
        const res = await fetch(`${getApiBaseUrl()}/api/meetings/${encodeURIComponent(id)}`, {
          signal,
          cache: "no-store",
        });
        if (resetPollWindow) {
          setPollingTimedOut(false);
        }
        if (res.status === 404) {
          setState({ status: "not_found" });
          return null;
        }
        if (!res.ok) {
          setState({
            status: "error",
            message: `Failed to load meeting (status ${res.status}).`,
          });
          return null;
        }
        const parsed = MeetingDetailSchema.safeParse(await res.json());
        if (!parsed.success) {
          setState({ status: "error", message: "Unexpected meeting format returned by server." });
          return null;
        }
        setState({ status: "ready", meeting: parsed.data });
        if (parsed.data.status !== "finalizing" && !isBotMeetingUnfinished(parsed.data)) {
          pollStartedAtRef.current = null;
          setPollingTimedOut(false);
        }
        return parsed.data;
      } catch (err) {
        if (!signal?.aborted) {
          setState({
            status: "error",
            message: err instanceof Error ? err.message : "Failed to load meeting.",
          });
        }
        return null;
      } finally {
        pollInFlightRef.current = false;
      }
    },
    [id],
  );

  // Initial load on mount / id change.
  useEffect(() => {
    if (!id) {
      return;
    }
    const controller = new AbortController();
    activeAbortRef.current = controller;
    pollStartedAtRef.current = null;
    void Promise.resolve().then(() => {
      if (!controller.signal.aborted) {
        void fetchMeeting(controller.signal, true);
        void fetch(`${getApiBaseUrl()}/api/folders`, {
          signal: controller.signal,
          cache: "no-store",
        })
          .then(async (res) => {
            if (!res.ok) {
              return;
            }
            const parsed = ListFoldersResponseSchema.safeParse(await res.json());
            if (parsed.success && !controller.signal.aborted) {
              setFolders(parsed.data.folders);
            }
          })
          .catch(() => {});
      }
    });

    return () => {
      controller.abort();
      if (activeAbortRef.current === controller) {
        activeAbortRef.current = null;
      }
    };
  }, [fetchMeeting, id]);

  useEffect(() => {
    if (state.status === "ready") {
      document.title = `${state.meeting.title} — Vinxa Live`;
    } else {
      document.title = "Meeting — Vinxa Live";
    }
  }, [state]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const currentStatus = state.status === "ready" ? state.meeting.status : null;
  const currentTranslationStatus =
    state.status === "ready" ? state.meeting.translationStatus : null;
  const botUnfinished = state.status === "ready" && isBotMeetingUnfinished(state.meeting);
  const shouldPoll =
    currentStatus === "finalizing" || currentTranslationStatus === "pending" || botUnfinished;

  useEffect(() => {
    if (state.status !== "ready") {
      return;
    }

    let rafId: number | null = null;
    let clearHighlightTimer: number | null = null;

    const focusHashSegment = () => {
      const idx = parseSegmentHashIdx(window.location.hash);
      if (idx === null) {
        return;
      }
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      if (clearHighlightTimer !== null) {
        window.clearTimeout(clearHighlightTimer);
      }
      rafId = window.requestAnimationFrame(() => {
        const target = document.getElementById(`seg-${idx}`);
        if (!target) {
          return;
        }
        const prefersReducedMotion =
          typeof window.matchMedia === "function" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        target.scrollIntoView({
          behavior: prefersReducedMotion ? "auto" : "smooth",
          block: "center",
        });
        setHighlightedSegmentIdx(idx);
        clearHighlightTimer = window.setTimeout(() => {
          setHighlightedSegmentIdx((prev) => (prev === idx ? null : prev));
        }, 2500);
      });
    };

    focusHashSegment();
    window.addEventListener("hashchange", focusHashSegment);

    return () => {
      window.removeEventListener("hashchange", focusHashSegment);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      if (clearHighlightTimer !== null) {
        window.clearTimeout(clearHighlightTimer);
      }
    };
  }, [state.status]);

  // Visibility-aware non-overlapping 2-second poll while finalizing or translating.
  useEffect(() => {
    if (!id || !shouldPoll || pollingTimedOut) {
      return;
    }

    if (pollStartedAtRef.current === null) {
      pollStartedAtRef.current = Date.now();
    }

    let timer: number | null = null;
    let unmounted = false;

    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    const scheduleOrRun = (immediate: boolean) => {
      clearTimer();
      if (unmounted || document.visibilityState !== "visible") {
        return;
      }
      const started = pollStartedAtRef.current ?? Date.now();
      if (Date.now() - started >= POLL_HARD_STOP_MS) {
        setPollingTimedOut(true);
        return;
      }

      const runOnce = async () => {
        if (unmounted || document.visibilityState !== "visible") {
          return;
        }
        const controller = new AbortController();
        activeAbortRef.current = controller;
        const updated = await fetchMeeting(controller.signal);
        if (
          !unmounted &&
          updated &&
          (updated.status === "finalizing" ||
            updated.translationStatus === "pending" ||
            isBotMeetingUnfinished(updated))
        ) {
          scheduleOrRun(false);
        }
      };

      if (immediate) {
        void runOnce();
      } else {
        timer = window.setTimeout(() => {
          void runOnce();
        }, POLL_INTERVAL_MS);
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        scheduleOrRun(true);
      } else {
        clearTimer();
      }
    };

    document.addEventListener("visibilitychange", handleVisibility);
    scheduleOrRun(false);

    return () => {
      unmounted = true;
      clearTimer();
      document.removeEventListener("visibilitychange", handleVisibility);
      activeAbortRef.current?.abort();
    };
  }, [fetchMeeting, id, pollingTimedOut, shouldPoll]);

  const handleManualRefresh = async () => {
    pollStartedAtRef.current = Date.now();
    setPollingTimedOut(false);
    const controller = new AbortController();
    activeAbortRef.current = controller;
    await fetchMeeting(controller.signal);
  };

  const effectiveRegenerateLanguage: NotesLanguage =
    selectedRegenerateLanguage ?? (state.status === "ready" ? state.meeting.notesLanguage : "en");

  const hasFullTranslation =
    state.status === "ready" && hasCompleteEnglishTranslation(state.meeting);
  const activeTranscriptView: TranscriptExportMode = hasFullTranslation
    ? (transcriptViewChoice ?? "en")
    : "original";

  const handleTriggerTranslation = async () => {
    if (!id || translatingAction) {
      return;
    }
    setTranslatingAction(true);
    setToastError(null);
    try {
      const res = await fetch(
        `${getApiBaseUrl()}/api/meetings/${encodeURIComponent(id)}/translate`,
        { method: "POST" },
      );
      if (!res.ok) {
        const body = ApiErrorSchema.safeParse(await res.json().catch(() => null));
        setToastError(
          body.success
            ? body.data.message
            : `Transcript translation request failed (status ${res.status}).`,
        );
        return;
      }
      const parsed = TranslateMeetingResponseSchema.safeParse(await res.json());
      if (!parsed.success) {
        setToastError("Unexpected translation response from server.");
        return;
      }
      pollStartedAtRef.current = Date.now();
      setPollingTimedOut(false);
      await fetchMeeting();
    } catch (err) {
      setToastError(err instanceof Error ? err.message : "Failed to start transcript translation.");
    } finally {
      setTranslatingAction(false);
    }
  };

  const handleRegenerate = async (targetLanguage = effectiveRegenerateLanguage) => {
    if (!id || regenerating) {
      return;
    }
    setRegenerating(true);
    setActionError(null);
    try {
      const res = await fetch(
        `${getApiBaseUrl()}/api/meetings/${encodeURIComponent(id)}/regenerate`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ notesLanguage: targetLanguage }),
        },
      );
      if (!res.ok) {
        const body = ApiErrorSchema.safeParse(await res.json().catch(() => null));
        setActionError(
          body.success ? body.data.message : `Regeneration request failed (status ${res.status}).`,
        );
        return;
      }
      const parsed = RegenerateMeetingResponseSchema.safeParse(await res.json());
      if (!parsed.success) {
        setActionError("Unexpected regenerate response from server.");
        return;
      }
      pollStartedAtRef.current = Date.now();
      setPollingTimedOut(false);
      await fetchMeeting();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Failed to start notes regeneration.");
    } finally {
      setRegenerating(false);
    }
  };

  const handleExport = async (ext: "md" | "pdf") => {
    if (state.status !== "ready" || exportingFormat !== null) {
      return;
    }
    setExportingFormat(ext);
    setToastError(null);
    try {
      const res = await fetch(
        `${getApiBaseUrl()}/api/meetings/${encodeURIComponent(id)}/export.${ext}?transcript=${encodeURIComponent(activeTranscriptView)}`,
        { cache: "no-store" },
      );
      if (!res.ok) {
        const errBody = ApiErrorSchema.safeParse(await res.json().catch(() => null));
        setToastError(
          errBody.success
            ? errBody.data.message
            : `Export failed (status ${res.status}). Please try again.`,
        );
        return;
      }

      const blob = await res.blob();
      const fallback = sanitizeExportFilename(state.meeting.title, ext).utf8Filename;
      const filename = parseContentDispositionFilename(
        res.headers.get("Content-Disposition"),
        fallback,
      );

      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = filename;
      anchor.style.display = "none";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } catch (err) {
      setToastError(err instanceof Error ? err.message : "Failed to download export.");
    } finally {
      setExportingFormat(null);
    }
  };

  const handleCreateShareLink = async () => {
    if (state.status !== "ready" || sharingPending) {
      return;
    }
    setSharingPending(true);
    setToastError(null);
    try {
      const res = await fetch(`${getApiBaseUrl()}/api/meetings/${encodeURIComponent(id)}/share`, {
        method: "POST",
      });
      if (!res.ok) {
        const errBody = ApiErrorSchema.safeParse(await res.json().catch(() => null));
        setToastError(
          errBody.success ? errBody.data.message : `Failed to create share link (${res.status}).`,
        );
        return;
      }
      const parsed = ShareMeetingResponseSchema.safeParse(await res.json());
      if (!parsed.success) {
        setToastError("Unexpected share response from server.");
        return;
      }
      const tokenPart = parsed.data.url.split("/shared/")[1] ?? "shared";
      setExplicitShareUrl(parsed.data.url);
      setState((prev) =>
        prev.status === "ready"
          ? { status: "ready", meeting: { ...prev.meeting, shareToken: tokenPart } }
          : prev,
      );
    } catch (err) {
      setToastError(err instanceof Error ? err.message : "Failed to create share link.");
    } finally {
      setSharingPending(false);
    }
  };

  const handleCopyShareLink = async (urlToCopy: string) => {
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(urlToCopy);
        copied = true;
      }
    } catch {
      copied = false;
    }

    if (!copied && shareInputRef.current) {
      shareInputRef.current.focus();
      shareInputRef.current.select();
      try {
        copied = document.execCommand("copy");
      } catch {
        copied = false;
      }
    }

    if (copied) {
      setCopiedNotice(true);
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedNotice(false);
      }, 2500);
    } else {
      setToastError("Could not copy automatically. Copy the selected link manually.");
    }
  };

  const handleConfirmRevoke = async () => {
    if (revokePending) {
      return;
    }
    setRevokePending(true);
    setRevokeError(null);
    try {
      const res = await fetch(`${getApiBaseUrl()}/api/meetings/${encodeURIComponent(id)}/share`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const errBody = ApiErrorSchema.safeParse(await res.json().catch(() => null));
        setRevokeError(
          errBody.success ? errBody.data.message : `Failed to stop sharing (${res.status}).`,
        );
        return;
      }
      setExplicitShareUrl(null);
      setCopiedNotice(false);
      setState((prev) =>
        prev.status === "ready"
          ? { status: "ready", meeting: { ...prev.meeting, shareToken: null } }
          : prev,
      );
      setRevokeDialogOpen(false);
    } catch (err) {
      setRevokeError(err instanceof Error ? err.message : "Failed to stop sharing.");
    } finally {
      setRevokePending(false);
    }
  };

  const handleLeaveBot = async () => {
    if (leavingBot || !id) {
      return;
    }
    setLeavingBot(true);
    setActionError(null);
    try {
      const res = await fetch(
        `${getApiBaseUrl()}/api/meetings/${encodeURIComponent(id)}/bot/leave`,
        {
          method: "POST",
        },
      );
      if (!res.ok) {
        const errBody = ApiErrorSchema.safeParse(await res.json().catch(() => null));
        setActionError(errBody.success ? errBody.data.message : "Could not remove Vinxa Bot.");
        return;
      }
      await fetchMeeting(undefined, true);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not remove Vinxa Bot.");
    } finally {
      setLeavingBot(false);
    }
  };

  const handleRetryMediaDelete = async () => {
    if (retryingMediaDelete || !id) {
      return;
    }
    setRetryingMediaDelete(true);
    setToastError(null);
    try {
      const res = await fetch(
        `${getApiBaseUrl()}/api/meetings/${encodeURIComponent(id)}/bot/retry-media-delete`,
        { method: "POST" },
      );
      if (!res.ok) {
        setToastError("Could not retry remote media deletion.");
        return;
      }
      await fetchMeeting(undefined, true);
    } catch {
      setToastError("Could not retry remote media deletion.");
    } finally {
      setRetryingMediaDelete(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (deletePending) {
      return;
    }
    setDeletePending(true);
    setDeleteError(null);
    try {
      const res = await fetch(`${getApiBaseUrl()}/api/meetings/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const errBody = ApiErrorSchema.safeParse(await res.json().catch(() => null));
        setDeleteError(
          errBody.success
            ? errBody.data.message
            : `Could not delete meeting (status ${res.status}).`,
        );
        return;
      }
      setDeleteDialogOpen(false);
      router.push("/dashboard");
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : "Failed to delete meeting.");
    } finally {
      setDeletePending(false);
    }
  };

  const handleSaveTitle = async (event: FormEvent) => {
    event.preventDefault();
    if (state.status !== "ready" || titleSaving) {
      return;
    }
    const cleaned = sanitizeSingleLineInput(titleDraft);
    if (!cleaned || cleaned.length > 120) {
      setTitleError("Title must be 1 to 120 characters.");
      return;
    }

    setTitleSaving(true);
    setTitleError(null);
    try {
      const res = await fetch(`${getApiBaseUrl()}/api/meetings/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: cleaned }),
      });
      if (!res.ok) {
        const errBody = ApiErrorSchema.safeParse(await res.json().catch(() => null));
        setTitleError(
          errBody.success ? errBody.data.message : `Could not save title (status ${res.status}).`,
        );
        return;
      }
      const parsed = MeetingDetailSchema.safeParse(await res.json());
      if (!parsed.success) {
        setTitleError("Unexpected meeting format returned by server.");
        return;
      }
      setState({ status: "ready", meeting: parsed.data });
      setEditingTitle(false);
    } catch (err) {
      setTitleError(err instanceof Error ? err.message : "Failed to update meeting title.");
    } finally {
      setTitleSaving(false);
    }
  };

  const handleSaveSpeakerName = async (speakerKey: string, rawNextValue: string | null) => {
    if (state.status !== "ready" || speakerSaving) {
      return;
    }

    let nextValue: string | null = null;
    if (rawNextValue !== null) {
      const cleaned = sanitizeSingleLineInput(rawNextValue);
      if (!cleaned || cleaned.length > 50) {
        setSpeakerError("Speaker name must be 1 to 50 characters.");
        return;
      }
      const cleanedLower = cleaned.toLowerCase();
      for (const seg of state.meeting.segments) {
        if (seg.speaker === speakerKey) {
          continue;
        }
        const otherDisplay = resolveSpeakerDisplayName(state.meeting.speakerNames, seg.speaker);
        if (
          cleanedLower === otherDisplay.toLowerCase() ||
          cleanedLower === seg.speaker.toLowerCase()
        ) {
          setSpeakerError(`Name "${cleaned}" conflicts with another speaker in this meeting.`);
          return;
        }
      }
      nextValue = cleaned;
    }

    setSpeakerSaving(true);
    setSpeakerError(null);
    try {
      const res = await fetch(`${getApiBaseUrl()}/api/meetings/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ speakerNames: { [speakerKey]: nextValue } }),
      });
      if (!res.ok) {
        const errBody = ApiErrorSchema.safeParse(await res.json().catch(() => null));
        setSpeakerError(
          errBody.success
            ? errBody.data.message
            : `Could not update speaker name (status ${res.status}).`,
        );
        return;
      }
      const parsed = MeetingDetailSchema.safeParse(await res.json());
      if (!parsed.success) {
        setSpeakerError("Unexpected meeting format returned by server.");
        return;
      }
      setState({ status: "ready", meeting: parsed.data });
      setEditingSpeaker(null);
    } catch (err) {
      setSpeakerError(err instanceof Error ? err.message : "Failed to update speaker name.");
    } finally {
      setSpeakerSaving(false);
    }
  };

  if (state.status === "not_found") {
    notFound();
  }

  const uniqueSpeakers: string[] = [];
  if (state.status === "ready") {
    const seen = new Set<string>();
    for (const seg of state.meeting.segments) {
      if (!seen.has(seg.speaker)) {
        seen.add(seg.speaker);
        uniqueSpeakers.push(seg.speaker);
      }
    }
    for (const p of state.meeting.participants) {
      if (!seen.has(p.speakerKey)) {
        seen.add(p.speakerKey);
        uniqueSpeakers.push(p.speakerKey);
      }
    }
  }

  const badge = state.status === "ready" ? statusBadgeMeta(state.meeting) : null;
  const activeShareUrl =
    state.status === "ready"
      ? (explicitShareUrl ??
        (state.meeting.shareToken
          ? buildOwnerShareUrl(
              state.meeting.shareToken,
              typeof window !== "undefined" ? window.location.origin : "http://localhost:3000",
            )
          : null))
      : null;

  const pdfLanguageSupported =
    state.status === "ready" && isPdfNotesLanguageSupported(state.meeting.notesLanguage);

  const exportDisabled =
    state.status !== "ready" ||
    state.meeting.status === "recording" ||
    state.meeting.status === "finalizing" ||
    isBotMeetingUnfinished(state.meeting) ||
    exportingFormat !== null;

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="mx-auto flex min-h-screen max-w-3xl flex-col px-4 py-8 sm:px-6"
    >
      <div className="flex items-center justify-between">
        <Link
          href="/dashboard"
          className="text-sm font-medium text-slate-600 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
        >
          &larr; Back to meetings
        </Link>
        <Link
          href="/record"
          className="rounded-lg bg-red-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600"
        >
          New recording
        </Link>
      </div>

      {toastError && (
        <div
          role="alert"
          className="mt-4 flex items-center justify-between gap-3 rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-900 shadow-xs"
        >
          <span>{toastError}</span>
          <button
            type="button"
            onClick={() => setToastError(null)}
            className="shrink-0 rounded px-2 py-0.5 text-xs font-semibold text-red-800 hover:bg-red-100"
          >
            Dismiss
          </button>
        </div>
      )}

      {state.status === "loading" && (
        <p className="mt-8 text-sm text-slate-600">Loading meeting...</p>
      )}

      {state.status === "error" && (
        <div
          role="alert"
          className="mt-8 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800"
        >
          {state.message}
        </div>
      )}

      {state.status === "ready" && (
        <article className="mt-6 space-y-6">
          <header className="border-b border-slate-200 pb-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              {!editingTitle ? (
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <h1 className="text-2xl font-semibold text-slate-900">{state.meeting.title}</h1>
                  <button
                    type="button"
                    aria-label="Edit meeting title"
                    onClick={() => {
                      setTitleDraft(state.meeting.title);
                      setTitleError(null);
                      setEditingTitle(true);
                    }}
                    className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
                  >
                    Edit title
                  </button>
                </div>
              ) : (
                <form
                  onSubmit={(e) => void handleSaveTitle(e)}
                  className="flex min-w-0 flex-1 flex-wrap items-center gap-2"
                >
                  <label htmlFor="meeting-title-input" className="sr-only">
                    Meeting title
                  </label>
                  <input
                    id="meeting-title-input"
                    type="text"
                    value={titleDraft}
                    disabled={titleSaving}
                    onChange={(e) => setTitleDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape" && !titleSaving) {
                        setEditingTitle(false);
                        setTitleError(null);
                      }
                    }}
                    maxLength={120}
                    autoFocus
                    className="min-w-0 flex-1 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-base font-semibold text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
                  />
                  <button
                    type="submit"
                    disabled={titleSaving}
                    className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:opacity-50"
                  >
                    {titleSaving ? "Saving..." : "Save"}
                  </button>
                  <button
                    type="button"
                    disabled={titleSaving}
                    onClick={() => {
                      setEditingTitle(false);
                      setTitleError(null);
                    }}
                    className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
                  >
                    Cancel
                  </button>
                </form>
              )}

              <div className="flex flex-wrap items-center gap-2">
                {state.meeting.isDemo && (
                  <span className="rounded-full border border-amber-200 bg-amber-50 px-3 py-1 text-xs font-medium text-amber-900">
                    Demo (simulated)
                  </span>
                )}
                {badge && (
                  <span className={`rounded-full px-3 py-1 text-xs font-medium ${badge.className}`}>
                    {badge.label}
                  </span>
                )}
              </div>
            </div>
            {titleError && (
              <p role="alert" className="mt-2 text-xs font-medium text-red-700">
                {titleError}
              </p>
            )}
            <p className="mt-1 text-xs text-slate-600">
              Started {new Date(state.meeting.startedAt).toLocaleString()} &middot;{" "}
              {formatMeetingSourceDisplay(state.meeting.source, state.meeting.isDemo)} &middot;{" "}
              {formatSpokenLanguageLabel(state.meeting.language)} &middot; Notes:{" "}
              {formatNotesLanguageLabel(state.meeting.notesLanguage)}
              {state.meeting.durationMs !== null
                ? ` · Duration ${formatDurationHuman(state.meeting.durationMs)}`
                : ""}
            </p>

            {folders.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-600">
                <label htmlFor="meeting-folder-select" className="font-medium text-slate-700">
                  Folder:
                </label>
                <select
                  id="meeting-folder-select"
                  disabled={folderUpdating}
                  value={state.meeting.folderId ?? ""}
                  onChange={(e) => {
                    const nextFolderId = e.target.value ? e.target.value : null;
                    setFolderUpdating(true);
                    void fetch(`${getApiBaseUrl()}/api/meetings/${encodeURIComponent(id)}`, {
                      method: "PATCH",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ folderId: nextFolderId }),
                    })
                      .then(async (res) => {
                        if (!res.ok) {
                          const body = ApiErrorSchema.safeParse(await res.json().catch(() => null));
                          setToastError(
                            body.success
                              ? body.data.message
                              : `Could not update folder (${res.status}).`,
                          );
                          return;
                        }
                        const parsed = MeetingDetailSchema.safeParse(await res.json());
                        if (parsed.success) {
                          setState({ status: "ready", meeting: parsed.data });
                        }
                      })
                      .catch((err) => {
                        setToastError(
                          err instanceof Error ? err.message : "Failed to update folder.",
                        );
                      })
                      .finally(() => setFolderUpdating(false));
                  }}
                  className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs text-slate-800"
                >
                  <option value="">Unfiled</option>
                  {folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="mt-4 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={exportDisabled}
                onClick={() => void handleExport("md")}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {exportingFormat === "md" ? "Exporting Markdown..." : "Export Markdown"}
              </button>
              <button
                type="button"
                disabled={exportDisabled || !pdfLanguageSupported}
                onClick={() => void handleExport("pdf")}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {exportingFormat === "pdf" ? "Exporting PDF..." : "Export PDF"}
              </button>

              {!activeShareUrl && (
                <button
                  type="button"
                  disabled={sharingPending || botUnfinished}
                  onClick={() => void handleCreateShareLink()}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {sharingPending ? "Creating link..." : "Share"}
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  setDeleteError(null);
                  setDeleteDialogOpen(true);
                }}
                className="ml-auto rounded-lg border border-red-200 bg-white px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600"
              >
                Delete
              </button>
            </div>
            {!pdfLanguageSupported && (
              <p className="mt-2 text-xs text-amber-800">
                PDF export is unavailable for{" "}
                {formatNotesLanguageLabel(state.meeting.notesLanguage)} notes because the bundled
                fonts cover Latin and Devanagari scripts only. Markdown export and this web view
                work normally.
              </p>
            )}

            {activeShareUrl && (
              <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <label
                    htmlFor="share-link-input"
                    className="text-xs font-semibold text-slate-700"
                  >
                    Shareable link (read-only)
                  </label>
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <input
                      ref={shareInputRef}
                      id="share-link-input"
                      type="text"
                      readOnly
                      value={activeShareUrl}
                      className="min-w-0 flex-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
                    />
                    <button
                      type="button"
                      onClick={() => void handleCopyShareLink(activeShareUrl)}
                      className="shrink-0 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
                    >
                      Copy
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setRevokeError(null);
                        setRevokeDialogOpen(true);
                      }}
                      className="shrink-0 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-red-700 hover:border-red-300 hover:bg-red-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600"
                    >
                      Stop sharing
                    </button>
                  </div>
                </div>
                <div
                  aria-live="polite"
                  className="mt-1 min-h-[1rem] text-xs font-medium text-emerald-700"
                >
                  {copiedNotice ? "Copied" : ""}
                </div>
              </div>
            )}
          </header>

          {actionError && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 p-3.5 text-sm text-red-800"
            >
              {actionError}
            </div>
          )}

          {state.meeting.source === "google_meet_bot" && (
            <section
              aria-live="polite"
              className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-slate-900">Vinxa Meeting Bot</span>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
                      state.meeting.isDemo || state.meeting.botProvider === "mock"
                        ? "bg-amber-100 text-amber-900"
                        : "bg-slate-100 text-slate-800"
                    }`}
                  >
                    {state.meeting.isDemo || state.meeting.botProvider === "mock"
                      ? "Simulated Bot"
                      : state.meeting.botRealtimeMode
                        ? "Live Real Bot (Webhooks)"
                        : "Real Bot (Post-Meeting Retrieval)"}
                  </span>
                  {state.meeting.botMediaDeletionStatus === "deleted" && (
                    <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-800">
                      Provider media deleted
                    </span>
                  )}
                  {state.meeting.botMediaDeletionStatus === "pending" && (
                    <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
                      Provider media cleanup pending
                    </span>
                  )}
                  {state.meeting.botMediaDeletionStatus === "failed" && (
                    <button
                      type="button"
                      disabled={retryingMediaDelete}
                      onClick={() => void handleRetryMediaDelete()}
                      className="rounded-full bg-red-100 px-2.5 py-0.5 text-xs font-medium text-red-800 hover:bg-red-200 disabled:opacity-50"
                    >
                      {retryingMediaDelete
                        ? "Retrying cleanup..."
                        : "Media deletion failed — Retry"}
                    </button>
                  )}
                </div>

                {botUnfinished && (
                  <button
                    type="button"
                    disabled={leavingBot}
                    onClick={() => void handleLeaveBot()}
                    className="rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                  >
                    {leavingBot ? "Removing..." : "Remove Vinxa Bot"}
                  </button>
                )}
              </div>

              {state.meeting.botStatus === "in_waiting_room" && (
                <p className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
                  Vinxa Bot is in the Google Meet waiting room. Ask the meeting host to admit{" "}
                  <strong>Vinxa Bot</strong> so recording can begin.
                </p>
              )}

              {state.meeting.botStatus === "failed" && (
                <p className="mt-2 rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-900">
                  Vinxa Bot could not complete this meeting
                  {state.meeting.botErrorCode ? ` (${state.meeting.botErrorCode})` : ""}. Check host
                  admission, link validity, or provider credentials.
                </p>
              )}

              {state.meeting.botTranscriptStatus === "incomplete" && (
                <p className="mt-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950">
                  Final provider transcript artifact was unavailable
                  {state.meeting.botErrorCode ? ` (${state.meeting.botErrorCode})` : ""}; preserved
                  live transcript segments are shown below and may be incomplete.
                </p>
              )}

              {state.meeting.participants.length > 0 && (
                <div className="mt-3">
                  <p className="text-xs font-semibold text-slate-700">
                    Meeting participants ({state.meeting.participants.length})
                  </p>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {state.meeting.participants.map((p) => {
                      const label = resolveSpeakerDisplayName(
                        state.meeting.speakerNames,
                        p.speakerKey,
                      );
                      return (
                        <span
                          key={p.id}
                          className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-xs text-slate-800"
                          title={`Participant ID: ${p.platformParticipantId}`}
                        >
                          {label}
                          {p.isHost ? " (Host)" : ""}
                        </span>
                      );
                    })}
                  </div>
                  <p className="mt-1.5 text-[11px] text-slate-500">
                    Speaker labels come from separate participant streams where available; shared
                    conference rooms or multi-person devices may still share one participant ID.
                  </p>
                </div>
              )}
            </section>
          )}

          {state.meeting.status === "finalizing" && (
            <section
              aria-live="polite"
              className="rounded-xl border border-amber-200 bg-amber-50 p-5 text-amber-950"
            >
              {!pollingTimedOut ? (
                <div className="flex items-center gap-3">
                  <span
                    aria-hidden="true"
                    className="h-5 w-5 animate-spin rounded-full border-2 border-amber-700 border-t-transparent motion-reduce:animate-none"
                  />
                  <div>
                    <p className="text-sm font-semibold">
                      {state.meeting.speakerRefinement === "pending"
                        ? "Improving speaker labels..."
                        : "Generating notes..."}
                    </p>
                    <p className="text-xs text-amber-800">
                      {state.meeting.speakerRefinement === "pending"
                        ? "Refining speaker separation across the saved recording before generating notes."
                        : "Summarizing the transcript and extracting decisions and action items."}
                    </p>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className="text-sm font-semibold">Taking longer than expected</p>
                    <p className="text-xs text-amber-800">
                      Notes generation is still running or stalled. Click Refresh to check status.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleManualRefresh()}
                    className="rounded-lg bg-amber-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-amber-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-900"
                  >
                    Refresh
                  </button>
                </div>
              )}
            </section>
          )}

          {state.meeting.status === "notes_failed" && (
            <section
              aria-live="polite"
              className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-red-200 bg-red-50 p-5 text-red-900"
            >
              <div>
                <p className="text-sm font-semibold">Notes generation failed</p>
                <p className="mt-1 text-xs text-red-800">
                  Your full transcript is saved below. You can retry generating notes now or export
                  the transcript as-is.
                </p>
              </div>
              <button
                type="button"
                disabled={regenerating}
                onClick={() => void handleRegenerate()}
                className="rounded-lg bg-red-700 px-4 py-2 text-xs font-semibold text-white hover:bg-red-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {regenerating ? "Retrying..." : "Retry notes"}
              </button>
            </section>
          )}

          {state.meeting.status === "done" &&
            state.meeting.segments.length === 0 &&
            !state.meeting.summary && (
              <section
                aria-live="polite"
                className="rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-600"
              >
                No speech was captured in this recording.
              </section>
            )}

          {state.meeting.status === "done" && state.meeting.summary && (
            <>
              {state.meeting.lastNotesError && (
                <div
                  role="status"
                  aria-live="polite"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3.5 text-sm text-amber-950"
                >
                  <span>Regeneration failed, showing previous notes.</span>
                  <button
                    type="button"
                    disabled={regenerating}
                    onClick={() => void handleRegenerate()}
                    className="rounded-md bg-amber-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-900 disabled:opacity-50"
                  >
                    {regenerating ? "Retrying..." : "Retry notes"}
                  </button>
                </div>
              )}

              <section
                aria-live="polite"
                className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h2 className="text-lg font-semibold text-slate-900">Summary</h2>
                  <div className="flex flex-wrap items-center gap-2">
                    <label htmlFor="regenerate-language-select" className="sr-only">
                      Notes language for regeneration
                    </label>
                    <select
                      id="regenerate-language-select"
                      value={effectiveRegenerateLanguage}
                      disabled={regenerating}
                      onChange={(e) =>
                        setSelectedRegenerateLanguage(e.target.value as NotesLanguage)
                      }
                      className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:opacity-50"
                    >
                      {NOTES_LANGUAGES.map((code) => (
                        <option key={code} value={code}>
                          {NOTES_LANGUAGE_META[code].label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={regenerating}
                      onClick={() => void handleRegenerate(effectiveRegenerateLanguage)}
                      className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:opacity-50"
                    >
                      {regenerating
                        ? "Regenerating..."
                        : `Regenerate notes in ${formatNotesLanguageLabel(effectiveRegenerateLanguage)}`}
                    </button>
                  </div>
                </div>
                <p className="mt-3 text-sm leading-relaxed text-slate-800">
                  {state.meeting.summary}
                </p>
              </section>

              <section className="grid gap-4 sm:grid-cols-2">
                <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
                  <h2 className="text-base font-semibold text-slate-900">Decisions</h2>
                  {state.meeting.decisions.length === 0 ? (
                    <p className="mt-2 text-sm text-slate-500">No decisions were recorded</p>
                  ) : (
                    <ul className="mt-3 list-disc space-y-2 pl-5 text-sm text-slate-800">
                      {state.meeting.decisions.map((decision) => (
                        <li key={decision.id}>{decision.text}</li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
                  <h2 className="text-base font-semibold text-slate-900">Action items</h2>
                  {state.meeting.actionItems.length === 0 ? (
                    <p className="mt-2 text-sm text-slate-500">No action items were recorded</p>
                  ) : (
                    <ul className="mt-3 space-y-2.5 text-sm text-slate-800">
                      {state.meeting.actionItems.map((item) => {
                        const ownerLabel = item.owner
                          ? resolveSpeakerDisplayName(state.meeting.speakerNames, item.owner)
                          : "Unassigned";
                        return (
                          <li key={item.id} className="flex items-start justify-between gap-2">
                            <span>{item.text}</span>
                            <span className="shrink-0 rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
                              {ownerLabel}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </section>
            </>
          )}

          {uniqueSpeakers.length > 0 && (
            <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs sm:p-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-semibold text-slate-900">Speakers</h2>
                <p className="text-xs text-slate-600">
                  Written summary text may still contain original Speaker N wording after renaming.
                </p>
              </div>
              {speakerError && (
                <p role="alert" className="mt-2 text-xs font-medium text-red-700">
                  {speakerError}
                </p>
              )}
              <ul className="mt-3 divide-y divide-slate-100">
                {uniqueSpeakers.map((speaker) => {
                  const hasCustom = Object.prototype.hasOwnProperty.call(
                    state.meeting.speakerNames,
                    speaker,
                  );
                  const currentDisplay = resolveSpeakerDisplayName(
                    state.meeting.speakerNames,
                    speaker,
                  );
                  const isEditingThis = editingSpeaker === speaker;

                  return (
                    <li
                      key={speaker}
                      className="flex flex-wrap items-center justify-between gap-3 py-2.5"
                    >
                      {!isEditingThis ? (
                        <>
                          <div className="flex flex-wrap items-center gap-2 text-sm">
                            <span className="font-semibold text-slate-900">{currentDisplay}</span>
                            {hasCustom && (
                              <span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-600">
                                {speaker}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              aria-label={`Rename ${speaker}`}
                              disabled={speakerSaving}
                              onClick={() => {
                                setSpeakerDraft(currentDisplay);
                                setSpeakerError(null);
                                setEditingSpeaker(speaker);
                              }}
                              className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:opacity-50"
                            >
                              Rename
                            </button>
                            {hasCustom && (
                              <button
                                type="button"
                                aria-label={`Reset ${speaker} name`}
                                disabled={speakerSaving}
                                onClick={() => void handleSaveSpeakerName(speaker, null)}
                                className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:opacity-50"
                              >
                                Reset
                              </button>
                            )}
                          </div>
                        </>
                      ) : (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            void handleSaveSpeakerName(speaker, speakerDraft);
                          }}
                          className="flex w-full flex-wrap items-center gap-2"
                        >
                          <label htmlFor={`speaker-input-${speaker}`} className="sr-only">
                            Display name for {speaker}
                          </label>
                          <input
                            id={`speaker-input-${speaker}`}
                            type="text"
                            value={speakerDraft}
                            disabled={speakerSaving}
                            onChange={(e) => setSpeakerDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Escape" && !speakerSaving) {
                                setEditingSpeaker(null);
                                setSpeakerError(null);
                              }
                            }}
                            maxLength={50}
                            autoFocus
                            className="min-w-0 flex-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
                          />
                          <button
                            type="submit"
                            disabled={speakerSaving}
                            className="rounded-md bg-slate-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:opacity-50"
                          >
                            {speakerSaving ? "Saving..." : "Save"}
                          </button>
                          <button
                            type="button"
                            disabled={speakerSaving}
                            onClick={() => {
                              setEditingSpeaker(null);
                              setSpeakerError(null);
                            }}
                            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
                          >
                            Cancel
                          </button>
                        </form>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {!state.meeting.isDemo &&
            state.meeting.status !== "recording" &&
            !botUnfinished &&
            !(state.meeting.status === "finalizing" && state.meeting.segments.length === 0) && (
              <AskPanel
                scopeTitle="Ask about this meeting"
                meetingId={state.meeting.id}
                placeholder="Ask a question about this meeting's transcript..."
                enableHistory
              />
            )}

          <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg font-semibold text-slate-900">Transcript</h2>
                {(state.meeting.status === "done" || state.meeting.status === "notes_failed") &&
                  state.meeting.speakerRefinement === "done" && (
                    <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-800">
                      Speaker labels refined after recording
                    </span>
                  )}
                {(state.meeting.status === "done" || state.meeting.status === "notes_failed") &&
                  state.meeting.source === "google_meet_bot" && (
                    <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
                      Participant stream attribution
                    </span>
                  )}
                {(state.meeting.status === "done" || state.meeting.status === "notes_failed") &&
                  state.meeting.source !== "google_meet_bot" &&
                  (state.meeting.speakerRefinement === "skipped" ||
                    state.meeting.speakerRefinement === "failed") && (
                    <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-600">
                      Live speaker labels (refinement unavailable)
                    </span>
                  )}
                {state.meeting.language !== "en" &&
                  !state.meeting.isDemo &&
                  state.meeting.status !== "recording" &&
                  state.meeting.status !== "finalizing" &&
                  !botUnfinished &&
                  state.meeting.segments.length > 0 && (
                    <>
                      {state.meeting.translationStatus === "pending" && (
                        <span className="rounded-full bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-800">
                          Translating...
                        </span>
                      )}
                      {hasFullTranslation && (
                        <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-800">
                          {activeTranscriptView === "en"
                            ? "Translated to English"
                            : "Showing original (as spoken)"}
                        </span>
                      )}
                      {(state.meeting.translationStatus === "failed" ||
                        state.meeting.translationStatus === "skipped") && (
                        <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-600">
                          Translation unavailable
                        </span>
                      )}
                    </>
                  )}
              </div>

              {state.meeting.language !== "en" &&
                !state.meeting.isDemo &&
                state.meeting.status !== "recording" &&
                state.meeting.status !== "finalizing" &&
                !botUnfinished &&
                state.meeting.segments.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    {hasFullTranslation && (
                      <div
                        role="group"
                        aria-label="Transcript language view"
                        className="inline-flex rounded-lg border border-slate-300 bg-slate-50 p-0.5 text-xs"
                      >
                        <button
                          type="button"
                          aria-pressed={activeTranscriptView === "en"}
                          onClick={() => setTranscriptViewChoice("en")}
                          className={`rounded-md px-2.5 py-1 font-medium transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 ${
                            activeTranscriptView === "en"
                              ? "bg-white text-slate-900 shadow-xs"
                              : "text-slate-600 hover:text-slate-900"
                          }`}
                        >
                          English
                        </button>
                        <button
                          type="button"
                          aria-pressed={activeTranscriptView === "original"}
                          onClick={() => setTranscriptViewChoice("original")}
                          className={`rounded-md px-2.5 py-1 font-medium transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 ${
                            activeTranscriptView === "original"
                              ? "bg-white text-slate-900 shadow-xs"
                              : "text-slate-600 hover:text-slate-900"
                          }`}
                        >
                          As spoken
                        </button>
                      </div>
                    )}
                    {state.meeting.translationStatus === "failed" && (
                      <button
                        type="button"
                        disabled={translatingAction}
                        onClick={() => void handleTriggerTranslation()}
                        className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:opacity-50"
                      >
                        {translatingAction ? "Starting..." : "Retry translation"}
                      </button>
                    )}
                    {state.meeting.translationStatus === null && (
                      <button
                        type="button"
                        disabled={translatingAction}
                        onClick={() => void handleTriggerTranslation()}
                        className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:opacity-50"
                      >
                        {translatingAction ? "Starting..." : "Translate to English"}
                      </button>
                    )}
                  </div>
                )}
            </div>
            {state.meeting.segments.length === 0 ? (
              <p className="mt-3 text-sm text-slate-500">No transcript segments saved.</p>
            ) : (
              <div className="mt-4 space-y-3">
                {state.meeting.segments.map((seg) => {
                  const segText =
                    activeTranscriptView === "en" ? (seg.textEn ?? seg.text) : seg.text;
                  const lineParts = formatTranscriptLineParts({
                    startMs: seg.startMs,
                    speaker: seg.speaker,
                    speakerNames: state.meeting.speakerNames,
                    text: segText,
                  });
                  const isHighlighted = highlightedSegmentIdx === seg.idx;
                  return (
                    <div
                      key={seg.id}
                      id={`seg-${seg.idx}`}
                      className={`scroll-mt-24 text-sm leading-relaxed text-slate-900 ${
                        isHighlighted
                          ? "rounded-md bg-amber-100 px-2 py-1 ring-2 ring-amber-400 transition-colors"
                          : ""
                      }`}
                    >
                      <span className="mr-2 font-mono text-xs text-slate-500">
                        {lineParts.timestamp}
                      </span>
                      <span className="mr-2 font-semibold text-slate-800">
                        {lineParts.speaker}:
                      </span>
                      <span>{lineParts.text}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </article>
      )}

      <ConfirmDialog
        open={revokeDialogOpen}
        title="Stop sharing this meeting?"
        description="Anyone with the link will lose access immediately. Existing links will stop working."
        confirmLabel="Stop sharing"
        pending={revokePending}
        error={revokeError}
        onConfirm={handleConfirmRevoke}
        onCancel={() => {
          if (!revokePending) {
            setRevokeError(null);
            setRevokeDialogOpen(false);
          }
        }}
      />

      <ConfirmDialog
        open={deleteDialogOpen}
        title="Permanently delete meeting?"
        description="This permanently deletes the meeting, its full transcript, AI notes (summary, decisions, action items), search index entries, share link, any saved Ask chat pairs referencing it, and any stored audio file. This action cannot be undone."
        confirmLabel="Delete permanently"
        pending={deletePending}
        error={deleteError}
        onConfirm={handleConfirmDelete}
        onCancel={() => {
          if (!deletePending) {
            setDeleteError(null);
            setDeleteDialogOpen(false);
          }
        }}
      />
    </main>
  );
}
