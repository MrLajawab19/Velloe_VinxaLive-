"use client";

import { HealthResponseSchema, ListMeetingsResponseSchema, type Meeting } from "@vinxa/shared";
import Link from "next/link";
import { useEffect, useState } from "react";
import { formatTimestampMmSs, getApiBaseUrl } from "../lib/format";

type HealthState =
  { status: "loading" } | { status: "connected" } | { status: "error"; message: string };

type MeetingsState =
  | { status: "loading" }
  | { status: "ready"; meetings: Meeting[] }
  | { status: "error"; message: string };

function getHomeStatusBadge(status: Meeting["status"]): { label: string; className: string } {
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

export default function HomePage() {
  const [health, setHealth] = useState<HealthState>({ status: "loading" });
  const [meetingsState, setMeetingsState] = useState<MeetingsState>({ status: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    const apiBase = getApiBaseUrl();

    async function loadInitial() {
      try {
        const res = await fetch(`${apiBase}/api/health`, {
          signal: controller.signal,
        });
        if (!res.ok) {
          setHealth({
            status: "error",
            message: `Health check failed with status ${res.status}`,
          });
        } else {
          const parsed = HealthResponseSchema.safeParse(await res.json());
          if (!parsed.success) {
            setHealth({
              status: "error",
              message: "Unexpected health response format",
            });
          } else {
            setHealth({ status: "connected" });
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setHealth({
            status: "error",
            message: err instanceof Error ? err.message : "Failed to reach server",
          });
        }
      }

      try {
        const res = await fetch(`${apiBase}/api/meetings`, {
          signal: controller.signal,
        });
        if (!res.ok) {
          setMeetingsState({
            status: "error",
            message: `Could not load meetings (status ${res.status})`,
          });
          return;
        }
        const parsed = ListMeetingsResponseSchema.safeParse(await res.json());
        if (!parsed.success) {
          setMeetingsState({
            status: "error",
            message: "Unexpected meetings response format",
          });
          return;
        }
        setMeetingsState({ status: "ready", meetings: parsed.data.meetings });
      } catch (err) {
        if (!controller.signal.aborted) {
          setMeetingsState({
            status: "error",
            message: err instanceof Error ? err.message : "Failed to load meetings",
          });
        }
      }
    }

    void loadInitial();
    return () => controller.abort();
  }, []);

  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col px-6 py-10">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-6">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight text-slate-900">Vinxa Live</h1>
          <p className="mt-1 text-sm text-slate-600">Open a tab. Start talking.</p>
        </div>

        <div
          aria-live="polite"
          className="rounded-full border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-medium shadow-xs"
        >
          {health.status === "loading" && (
            <span className="text-slate-600">Checking server connection...</span>
          )}
          {health.status === "connected" && (
            <span className="text-emerald-700">Server connected</span>
          )}
          {health.status === "error" && (
            <span className="text-red-700">Error: {health.message}</span>
          )}
        </div>
      </header>

      <section className="mt-8 rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
        <div className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">Ready to capture a call?</h2>
            <p className="mt-1 text-sm text-slate-600">
              Confirm consent, stream live speech with speaker labels, and review your transcript.
            </p>
          </div>
          <Link
            href="/record"
            className="inline-flex items-center justify-center rounded-lg bg-red-600 px-5 py-3 text-sm font-semibold text-white shadow-xs transition hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600"
          >
            Start recording
          </Link>
        </div>
      </section>

      <section className="mt-8">
        <h2 className="text-lg font-semibold text-slate-900">Recent meetings</h2>

        {meetingsState.status === "loading" && (
          <p className="mt-3 text-sm text-slate-600">Loading meetings...</p>
        )}

        {meetingsState.status === "error" && (
          <div className="mt-3 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800">
            {meetingsState.message}
          </div>
        )}

        {meetingsState.status === "ready" && meetingsState.meetings.length === 0 && (
          <div className="mt-3 rounded-lg border border-dashed border-slate-300 bg-white p-6 text-center text-sm text-slate-600">
            No meetings recorded yet. Click &ldquo;Start recording&rdquo; to begin.
          </div>
        )}

        {meetingsState.status === "ready" && meetingsState.meetings.length > 0 && (
          <ul className="mt-3 space-y-3">
            {meetingsState.meetings.map((meeting) => {
              const badge = getHomeStatusBadge(meeting.status);
              return (
                <li key={meeting.id}>
                  <Link
                    href={`/meetings/${meeting.id}`}
                    className="flex items-center justify-between rounded-lg border border-slate-200 bg-white px-4 py-3.5 shadow-xs transition hover:border-slate-300 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
                  >
                    <div>
                      <p className="font-medium text-slate-900">{meeting.title}</p>
                      <p className="mt-0.5 text-xs text-slate-600">
                        {new Date(meeting.startedAt).toLocaleString()} &middot; {meeting.source}{" "}
                        &middot; {meeting.language}
                        {meeting.durationMs !== null
                          ? ` · ${formatTimestampMmSs(meeting.durationMs)}`
                          : ""}
                      </p>
                    </div>
                    <span
                      className={`rounded-full px-2.5 py-1 text-xs font-medium ${badge.className}`}
                    >
                      {badge.label}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </main>
  );
}
