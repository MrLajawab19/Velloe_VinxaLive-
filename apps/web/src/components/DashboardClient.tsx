"use client";

import {
  ApiErrorSchema,
  formatSpokenLanguageLabel,
  type HealthProviders,
  HealthResponseSchema,
  ListMeetingsResponseSchema,
  type Meeting,
  SearchResponseSchema,
  type SearchResultItem,
} from "@vinxa/shared";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  formatDurationHuman,
  formatMeetingSourceDisplay,
  formatProviderBadge,
  getApiBaseUrl,
} from "../lib/format";
import { normalizeSnippetParts } from "../lib/snippet";
import { AskPanel } from "./AskPanel";
import { ConfirmDialog } from "./ConfirmDialog";
import { focusSectionHeading } from "./LandingNav";
import { Logo } from "./Logo";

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

function getHomeStatusBadge(
  status: Meeting["status"],
  speakerRefinement?: Meeting["speakerRefinement"],
): { label: string; className: string } {
  switch (status) {
    case "recording":
      return { label: "Recording", className: "bg-red-100 text-red-800" };
    case "finalizing":
      return {
        label:
          speakerRefinement === "pending" ? "Improving speaker labels..." : "Generating notes...",
        className: "bg-amber-100 text-amber-800",
      };
    case "done":
      return { label: "Ready", className: "bg-emerald-100 text-emerald-800" };
    case "notes_failed":
      return { label: "Notes failed", className: "bg-red-100 text-red-800" };
  }
}

const DASHBOARD_SECTIONS = [
  { href: "#recordings", headingId: "recordings-heading", label: "Recordings" },
  { href: "#ask", headingId: "ask-heading", label: "Ask meetings" },
  { href: "#how-to-use", headingId: "how-to-use-heading", label: "How to use" },
] as const;

export function DashboardClient() {
  const [health, setHealth] = useState<HealthState>({ status: "loading" });
  const [meetingsState, setMeetingsState] = useState<MeetingsState>({ status: "loading" });
  const [searchInput, setSearchInput] = useState("");
  const [searchState, setSearchState] = useState<SearchState>({ status: "idle" });

  const [deleteTarget, setDeleteTarget] = useState<Meeting | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const searchAbortRef = useRef<AbortController | null>(null);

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
      className="mx-auto flex min-h-screen max-w-4xl flex-col px-4 py-6 sm:px-6 sm:py-8"
    >
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-5">
        <div className="flex flex-wrap items-center gap-3">
          <Link
            href="/"
            aria-label="Vinxa Live landing page"
            className="rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
          >
            <Logo size="md" />
          </Link>
          <span className="rounded-md bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">
            Dashboard
          </span>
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
          <Link
            href="/record"
            className="inline-flex items-center justify-center rounded-lg bg-red-600 px-4 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600 sm:text-sm"
          >
            Start recording
          </Link>
        </div>
      </header>

      <nav
        aria-label="Dashboard sections"
        className="mt-4 grid grid-cols-3 gap-1 rounded-lg border border-slate-200 bg-white p-1 shadow-xs sm:inline-flex sm:self-start"
      >
        {DASHBOARD_SECTIONS.map((sec) => (
          <a
            key={sec.href}
            href={sec.href}
            onClick={() => focusSectionHeading(sec.headingId)}
            className="rounded-md px-3 py-1.5 text-center text-xs font-medium text-slate-700 hover:bg-slate-100 hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 sm:text-sm"
          >
            {sec.label}
          </a>
        ))}
      </nav>

      <section
        id="recordings"
        aria-labelledby="recordings-heading"
        className="mt-6 scroll-mt-6 space-y-6 rounded-xl border border-slate-200 bg-white p-5 shadow-xs sm:p-6"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1
            id="recordings-heading"
            tabIndex={-1}
            className="text-xl font-semibold text-slate-900 focus:outline-none"
          >
            Recordings
          </h1>
          <p className="text-xs text-slate-500">
            Search transcripts, open notes, or delete locally
          </p>
        </div>

        <div aria-label="Meeting search">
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
        </div>

        {showingSearchResults ? (
          <div aria-label="Search results">
            <h2 className="text-base font-semibold text-slate-900">Search results</h2>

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
              <div className="mt-3 rounded-lg border border-dashed border-slate-300 bg-slate-50 p-6 text-center text-sm text-slate-600">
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
          </div>
        ) : (
          <div>
            <h2 className="text-base font-semibold text-slate-900">Recent meetings</h2>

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
              <div className="mt-3 rounded-lg border border-dashed border-slate-300 bg-slate-50 p-6 text-center text-sm text-slate-600">
                No meetings recorded yet. Click &ldquo;Start recording&rdquo; to begin.
              </div>
            )}

            {meetingsState.status === "ready" && meetingsState.meetings.length > 0 && (
              <ul className="mt-3 space-y-3">
                {meetingsState.meetings.map((meeting) => {
                  const badge = getHomeStatusBadge(meeting.status, meeting.speakerRefinement);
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
                          {formatSpokenLanguageLabel(meeting.language)}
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
          </div>
        )}
      </section>

      <div id="ask" className="mt-6 scroll-mt-6">
        <AskPanel scopeTitle="Ask your meetings" headingId="ask-heading" enableHistory />
      </div>

      <section
        id="how-to-use"
        aria-labelledby="how-to-use-heading"
        className="mt-6 scroll-mt-6 rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
      >
        <h2
          id="how-to-use-heading"
          tabIndex={-1}
          className="text-base font-semibold text-slate-900 focus:outline-none"
        >
          How to use
        </h2>
        <ol className="mt-3 grid gap-3 text-xs leading-relaxed text-slate-600 sm:grid-cols-3">
          <li className="rounded-lg bg-slate-50 p-3">
            <p className="font-semibold text-slate-900">1. Record with consent</p>
            <p className="mt-1">
              Click <span className="font-medium text-slate-800">Start recording</span>, choose Mic,
              Browser tab, Both, or Demo mode, and confirm participant consent before capture
              starts.
            </p>
          </li>
          <li className="rounded-lg bg-slate-50 p-3">
            <p className="font-semibold text-slate-900">2. Review &amp; export</p>
            <p className="mt-1">
              Stop recording to inspect the transcript and generated summary, rename Speaker N
              labels, export Markdown/PDF, or share a revocable read-only link.
            </p>
          </li>
          <li className="rounded-lg bg-slate-50 p-3">
            <p className="font-semibold text-slate-900">3. Search or Ask</p>
            <p className="mt-1">
              Search keywords across all recordings above or use Ask your meetings for grounded
              answers backed by saved chat history and clickable segment citations.
            </p>
          </li>
        </ol>
      </section>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Permanently delete meeting?"
        description={
          deleteTarget
            ? `Deleting "${deleteTarget.title}" permanently removes the meeting row, all transcript segments, AI notes (summary, decisions, action items), search index entries, share link, any saved Ask chat pairs referencing it, and any stored audio file. This action cannot be undone.`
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
