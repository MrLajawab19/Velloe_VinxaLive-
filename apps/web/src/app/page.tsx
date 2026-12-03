"use client";

import {
  ApiErrorSchema,
  type HealthProviders,
  HealthResponseSchema,
  ListMeetingsResponseSchema,
  type Meeting,
  SearchResponseSchema,
  type SearchResultItem,
} from "@vinxa/shared";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { AskPanel } from "../components/AskPanel";
import { ConfirmDialog } from "../components/ConfirmDialog";
import {
  formatDurationHuman,
  formatMeetingSourceDisplay,
  formatProviderBadge,
  getApiBaseUrl,
} from "../lib/format";
import { normalizeSnippetParts } from "../lib/snippet";

type HealthState =
  | { status: "loading" }
  | { status: "connected"; providers: HealthProviders }
  | { status: "error"; message: string };

type MeetingsState =
  | { status: "loading" }
  | { status: "ready"; meetings: Meeting[] }
  | { status: "error"; message: string };

type SearchState =
  | { status: "idle" }
  | { status: "too_short" }
  | { status: "loading" }
  | { status: "ready"; results: SearchResultItem[]; query: string }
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
  const [searchInput, setSearchInput] = useState("");
  const [searchState, setSearchState] = useState<SearchState>({ status: "idle" });

  const [deleteTarget, setDeleteTarget] = useState<Meeting | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const searchAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    document.title = "Meetings — Vinxa Live";
  }, []);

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
            setHealth({ status: "connected", providers: parsed.data.providers });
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
          cache: "no-store",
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

  // Debounced search effect: aborts previous request cleanly when query changes.
  useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed.length < 2) {
      return;
    }

    const timer = window.setTimeout(() => {
      searchAbortRef.current?.abort();
      const controller = new AbortController();
      searchAbortRef.current = controller;
      setSearchState({ status: "loading" });

      void (async () => {
        try {
          const res = await fetch(
            `${getApiBaseUrl()}/api/search?q=${encodeURIComponent(trimmed)}`,
            {
              signal: controller.signal,
              cache: "no-store",
            },
          );
          if (!res.ok) {
            const errBody = ApiErrorSchema.safeParse(await res.json().catch(() => null));
            setSearchState({
              status: "error",
              message: errBody.success
                ? errBody.data.message
                : `Search failed (status ${res.status}).`,
            });
            return;
          }
          const parsed = SearchResponseSchema.safeParse(await res.json());
          if (!parsed.success) {
            setSearchState({
              status: "error",
              message: "Unexpected search response format.",
            });
            return;
          }
          setSearchState({ status: "ready", results: parsed.data.results, query: trimmed });
        } catch (err) {
          if (!controller.signal.aborted) {
            setSearchState({
              status: "error",
              message: err instanceof Error ? err.message : "Search request failed.",
            });
          }
        }
      })();
    }, 250);

    return () => {
      window.clearTimeout(timer);
      searchAbortRef.current?.abort();
    };
  }, [searchInput]);

  const handleSearchChange = (value: string) => {
    setSearchInput(value);
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      searchAbortRef.current?.abort();
      setSearchState({ status: "idle" });
    } else if (trimmed.length === 1) {
      searchAbortRef.current?.abort();
      setSearchState({ status: "too_short" });
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deletePending) {
      return;
    }
    const targetId = deleteTarget.id;
    setDeletePending(true);
    setDeleteError(null);
    try {
      const res = await fetch(`${getApiBaseUrl()}/api/meetings/${encodeURIComponent(targetId)}`, {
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
      setMeetingsState((prev) =>
        prev.status === "ready"
          ? { status: "ready", meetings: prev.meetings.filter((m) => m.id !== targetId) }
          : prev,
      );
      setSearchState((prev) =>
        prev.status === "ready"
          ? {
              ...prev,
              results: prev.results.filter((r) => r.meetingId !== targetId),
            }
          : prev,
      );
      setDeleteTarget(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : "Failed to delete meeting.");
    } finally {
      setDeletePending(false);
    }
  };

  const showingSearchResults = searchInput.trim().length >= 2;
  const searchLiveAnnouncement =
    searchState.status === "loading"
      ? "Searching meetings"
      : searchState.status === "ready"
        ? searchState.results.length === 0
          ? "No meetings match"
          : `${searchState.results.length} matching ${searchState.results.length === 1 ? "meeting" : "meetings"}`
        : searchState.status === "error"
          ? `Search error: ${searchState.message}`
          : "";

  const providerBadge =
    health.status === "connected" ? formatProviderBadge(health.providers) : null;

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="mx-auto flex min-h-screen max-w-3xl flex-col px-4 py-8 sm:px-6 sm:py-10"
    >
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-6">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight text-slate-900">Vinxa Live</h1>
          <p className="mt-1 text-sm text-slate-600">Open a tab. Start talking.</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {providerBadge && (
            <span
              title={providerBadge.tooltip}
              className={`rounded-full border px-3 py-1.5 text-xs font-medium shadow-xs ${
                providerBadge.isMock
                  ? "border-amber-200 bg-amber-50 text-amber-900"
                  : "border-sky-200 bg-sky-50 text-sky-900"
              }`}
            >
              {providerBadge.label}
            </span>
          )}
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

      <section className="mt-8" aria-label="Meeting search">
        <label htmlFor="meeting-search" className="block text-sm font-semibold text-slate-900">
          Search meetings
        </label>
        <div className="mt-2 flex items-center gap-2">
          <input
            id="meeting-search"
            type="search"
            value={searchInput}
            onChange={(e) => handleSearchChange(e.target.value)}
            placeholder="Search titles, summaries, transcripts, decisions, or action items..."
            className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 shadow-xs placeholder:text-slate-400 focus:border-slate-500 focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
          />
          {searchInput.length > 0 && (
            <button
              type="button"
              onClick={() => handleSearchChange("")}
              className="shrink-0 rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
            >
              Clear
            </button>
          )}
        </div>
        {searchState.status === "too_short" && (
          <p className="mt-1.5 text-xs text-slate-500">Type at least 2 characters to search.</p>
        )}
        <div aria-live="polite" className="sr-only">
          {searchLiveAnnouncement}
        </div>
      </section>

      <div className="mt-6">
        <AskPanel scopeTitle="Ask your meetings" />
      </div>

      {showingSearchResults ? (
        <section className="mt-6" aria-label="Search results">
          <h2 className="text-lg font-semibold text-slate-900">Search results</h2>

          {searchState.status === "loading" && (
            <p className="mt-3 text-sm text-slate-600">Searching...</p>
          )}

          {searchState.status === "error" && (
            <div
              role="alert"
              className="mt-3 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800"
            >
              {searchState.message}
            </div>
          )}

          {searchState.status === "ready" && searchState.results.length === 0 && (
            <div className="mt-3 rounded-lg border border-dashed border-slate-300 bg-white p-6 text-center text-sm text-slate-600">
              No meetings match
            </div>
          )}

          {searchState.status === "ready" && searchState.results.length > 0 && (
            <ul className="mt-3 space-y-3">
              {searchState.results.map((hit) => {
                const badge = getHomeStatusBadge(hit.status);
                const snippetParts = normalizeSnippetParts(hit.snippet);
                return (
                  <li key={hit.meetingId}>
                    <Link
                      href={`/meetings/${hit.meetingId}`}
                      className="block rounded-lg border border-slate-200 bg-white px-4 py-3.5 shadow-xs transition hover:border-slate-300 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="font-medium text-slate-900">{hit.title}</p>
                        <span
                          className={`rounded-full px-2.5 py-1 text-xs font-medium ${badge.className}`}
                        >
                          {badge.label}
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs text-slate-500">
                        {new Date(hit.createdAt).toLocaleString()}
                      </p>
                      {snippetParts.length > 0 && (
                        <p className="mt-2 text-sm leading-relaxed text-slate-700">
                          {snippetParts.map((part) =>
                            part.match ? (
                              <mark
                                key={part.key}
                                className="rounded bg-amber-200 px-0.5 text-slate-950"
                              >
                                {part.text}
                              </mark>
                            ) : (
                              <span key={part.key}>{part.text}</span>
                            ),
                          )}
                        </p>
                      )}
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      ) : (
        <section className="mt-8">
          <h2 className="text-lg font-semibold text-slate-900">Recent meetings</h2>

          {meetingsState.status === "loading" && (
            <p className="mt-3 text-sm text-slate-600">Loading meetings...</p>
          )}

          {meetingsState.status === "error" && (
            <div
              role="alert"
              className="mt-3 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800"
            >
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
                  <li
                    key={meeting.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white px-4 py-3.5 shadow-xs transition hover:border-slate-300"
                  >
                    <Link
                      href={`/meetings/${meeting.id}`}
                      className="min-w-0 flex-1 rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
                    >
                      <p className="truncate font-medium text-slate-900 hover:underline">
                        {meeting.title}
                      </p>
                      <p className="mt-0.5 text-xs text-slate-600">
                        {new Date(meeting.startedAt).toLocaleString()} &middot;{" "}
                        {formatMeetingSourceDisplay(meeting.source, meeting.isDemo)} &middot;{" "}
                        {meeting.language}
                        {meeting.durationMs !== null
                          ? ` · ${formatDurationHuman(meeting.durationMs)}`
                          : ""}
                      </p>
                    </Link>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {meeting.isDemo && (
                        <span className="rounded-full border border-amber-200 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-900">
                          Demo (simulated)
                        </span>
                      )}
                      <span
                        className={`rounded-full px-2.5 py-1 text-xs font-medium ${badge.className}`}
                      >
                        {badge.label}
                      </span>
                      <button
                        type="button"
                        aria-label={`Delete ${meeting.title}`}
                        onClick={() => {
                          setDeleteError(null);
                          setDeleteTarget(meeting);
                        }}
                        className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-red-700 hover:border-red-300 hover:bg-red-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600"
                      >
                        Delete
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Permanently delete meeting?"
        description={
          deleteTarget
            ? `Deleting "${deleteTarget.title}" permanently removes the meeting row, all transcript segments, AI notes (summary, decisions, action items), search index entries, share link, and any stored audio file. This action cannot be undone.`
            : ""
        }
        confirmLabel="Delete permanently"
        pending={deletePending}
        error={deleteError}
        onConfirm={handleConfirmDelete}
        onCancel={() => {
          if (!deletePending) {
            setDeleteError(null);
            setDeleteTarget(null);
          }
        }}
      />
    </main>
  );
}
