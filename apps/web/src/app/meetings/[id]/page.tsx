"use client";

import {
  type MeetingDetail,
  MeetingDetailSchema,
  RegenerateMeetingResponseSchema,
} from "@vinxa/shared";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatTimestampMmSs, getApiBaseUrl } from "../../../lib/format";

type DetailState =
  | { status: "loading" }
  | { status: "ready"; meeting: MeetingDetail }
  | { status: "error"; message: string };

const POLL_INTERVAL_MS = 2000;
const POLL_HARD_STOP_MS = 3 * 60 * 1000;

function statusBadgeMeta(status: MeetingDetail["status"]): { label: string; className: string } {
  switch (status) {
    case "recording":
      return { label: "Recording", className: "bg-red-100 text-red-800" };
    case "finalizing":
      return { label: "Generating notes", className: "bg-amber-100 text-amber-800" };
    case "done":
      return { label: "Ready", className: "bg-emerald-100 text-emerald-800" };
    case "notes_failed":
      return { label: "Notes failed", className: "bg-red-100 text-red-800" };
  }
}

export default function MeetingDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? "";
  const [state, setState] = useState<DetailState>({ status: "loading" });
  const [pollingTimedOut, setPollingTimedOut] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const pollInFlightRef = useRef(false);
  const pollStartedAtRef = useRef<number | null>(null);
  const activeAbortRef = useRef<AbortController | null>(null);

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
          setState({ status: "error", message: "Meeting not found." });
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
        if (parsed.data.status !== "finalizing") {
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
      }
    });

    return () => {
      controller.abort();
      if (activeAbortRef.current === controller) {
        activeAbortRef.current = null;
      }
    };
  }, [fetchMeeting, id]);

  const currentStatus = state.status === "ready" ? state.meeting.status : null;

  // Visibility-aware non-overlapping 2-second poll while status is "finalizing".
  useEffect(() => {
    if (!id || currentStatus !== "finalizing" || pollingTimedOut) {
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

      const delay = immediate ? 0 : POLL_INTERVAL_MS;
      timer = window.setTimeout(async () => {
        if (unmounted || document.visibilityState !== "visible") {
          return;
        }
        const elapsed = Date.now() - (pollStartedAtRef.current ?? Date.now());
        if (elapsed >= POLL_HARD_STOP_MS) {
          setPollingTimedOut(true);
          return;
        }

        const controller = new AbortController();
        activeAbortRef.current = controller;
        const latest = await fetchMeeting(controller.signal);
        if (!unmounted && latest?.status === "finalizing") {
          scheduleOrRun(false);
        }
      }, delay);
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
  }, [currentStatus, fetchMeeting, id, pollingTimedOut]);

  const handleManualRefresh = async () => {
    pollStartedAtRef.current = Date.now();
    setPollingTimedOut(false);
    const controller = new AbortController();
    activeAbortRef.current = controller;
    await fetchMeeting(controller.signal);
  };

  const handleRegenerate = async () => {
    if (!id || regenerating) {
      return;
    }
    setRegenerating(true);
    setActionError(null);
    try {
      const res = await fetch(
        `${getApiBaseUrl()}/api/meetings/${encodeURIComponent(id)}/regenerate`,
        { method: "POST" },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { message?: string } | null;
        setActionError(body?.message ?? `Regeneration request failed (status ${res.status}).`);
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

  const badge = state.status === "ready" ? statusBadgeMeta(state.meeting.status) : null;

  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col px-6 py-8">
      <div className="flex items-center justify-between">
        <Link
          href="/"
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
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h1 className="text-2xl font-semibold text-slate-900">{state.meeting.title}</h1>
              {badge && (
                <span className={`rounded-full px-3 py-1 text-xs font-medium ${badge.className}`}>
                  {badge.label}
                </span>
              )}
            </div>
            <p className="mt-1 text-xs text-slate-600">
              Started {new Date(state.meeting.startedAt).toLocaleString()} &middot;{" "}
              {state.meeting.source} &middot; {state.meeting.language}
              {state.meeting.durationMs !== null
                ? ` · Duration ${formatTimestampMmSs(state.meeting.durationMs)}`
                : ""}
            </p>
          </header>

          {actionError && (
            <div
              role="alert"
              className="rounded-lg border border-red-200 bg-red-50 p-3.5 text-sm text-red-800"
            >
              {actionError}
            </div>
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
                    className="h-5 w-5 animate-spin rounded-full border-2 border-amber-700 border-t-transparent"
                  />
                  <div>
                    <p className="text-sm font-semibold">Generating notes...</p>
                    <p className="text-xs text-amber-800">
                      Summarizing the transcript and extracting decisions and action items.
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
                  Your full transcript is saved below. You can retry generating notes now.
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
                <div className="flex items-center justify-between gap-3">
                  <h2 className="text-lg font-semibold text-slate-900">Summary</h2>
                  <button
                    type="button"
                    disabled={regenerating}
                    onClick={() => void handleRegenerate()}
                    className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:opacity-50"
                  >
                    {regenerating ? "Regenerating..." : "Regenerate notes"}
                  </button>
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
                      {state.meeting.actionItems.map((item) => (
                        <li key={item.id} className="flex items-start justify-between gap-2">
                          <span>{item.text}</span>
                          <span className="shrink-0 rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
                            {item.owner ?? "Unassigned"}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>
            </>
          )}

          <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
            <h2 className="text-lg font-semibold text-slate-900">Transcript</h2>
            {state.meeting.segments.length === 0 ? (
              <p className="mt-3 text-sm text-slate-500">No transcript segments saved.</p>
            ) : (
              <div className="mt-4 space-y-3">
                {state.meeting.segments.map((seg) => {
                  const displaySpeaker = state.meeting.speakerNames[seg.speaker] ?? seg.speaker;
                  return (
                    <div key={seg.id} className="text-sm leading-relaxed text-slate-900">
                      <span className="mr-2 font-mono text-xs text-slate-500">
                        [{formatTimestampMmSs(seg.startMs)}]
                      </span>
                      <span className="mr-2 font-semibold text-slate-800">{displaySpeaker}:</span>
                      <span>{seg.text}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </article>
      )}
    </main>
  );
}
