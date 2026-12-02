"use client";

import { type MeetingDetail, MeetingDetailSchema } from "@vinxa/shared";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { formatTimestampMmSs, getApiBaseUrl } from "../../../lib/format";

type DetailState =
  | { status: "loading" }
  | { status: "ready"; meeting: MeetingDetail }
  | { status: "error"; message: string };

export default function MeetingDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params?.id ?? "";
  const [state, setState] = useState<DetailState>({ status: "loading" });

  useEffect(() => {
    if (!id) {
      return;
    }
    const controller = new AbortController();

    async function loadMeeting() {
      try {
        const res = await fetch(`${getApiBaseUrl()}/api/meetings/${encodeURIComponent(id)}`, {
          signal: controller.signal,
        });
        if (res.status === 404) {
          setState({ status: "error", message: "Meeting not found." });
          return;
        }
        if (!res.ok) {
          setState({
            status: "error",
            message: `Failed to load meeting (status ${res.status}).`,
          });
          return;
        }
        const parsed = MeetingDetailSchema.safeParse(await res.json());
        if (!parsed.success) {
          setState({ status: "error", message: "Unexpected meeting format returned by server." });
          return;
        }
        setState({ status: "ready", meeting: parsed.data });
      } catch (err) {
        if (!controller.signal.aborted) {
          setState({
            status: "error",
            message: err instanceof Error ? err.message : "Failed to load meeting.",
          });
        }
      }
    }

    void loadMeeting();
    return () => controller.abort();
  }, [id]);

  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col px-6 py-8">
      <div className="flex items-center justify-between">
        <Link href="/" className="text-sm font-medium text-slate-600 hover:text-slate-900">
          &larr; Back to meetings
        </Link>
        <Link
          href="/record"
          className="rounded-lg bg-red-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-red-700"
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
              <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-medium text-slate-700">
                {state.meeting.status}
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-600">
              Started {new Date(state.meeting.startedAt).toLocaleString()} &middot;{" "}
              {state.meeting.source} &middot; {state.meeting.language}
              {state.meeting.durationMs !== null
                ? ` · Duration ${formatTimestampMmSs(state.meeting.durationMs)}`
                : ""}
            </p>
          </header>

          <section className="grid gap-4 sm:grid-cols-3">
            <div className="rounded-lg border border-slate-200 bg-white p-4">
              <h2 className="text-sm font-semibold text-slate-900">Summary</h2>
              <p className="mt-2 text-sm text-slate-500">Notes will appear here</p>
            </div>
            <div className="rounded-lg border border-slate-200 bg-white p-4">
              <h2 className="text-sm font-semibold text-slate-900">Decisions</h2>
              <p className="mt-2 text-sm text-slate-500">Notes will appear here</p>
            </div>
            <div className="rounded-lg border border-slate-200 bg-white p-4">
              <h2 className="text-sm font-semibold text-slate-900">Action items</h2>
              <p className="mt-2 text-sm text-slate-500">Notes will appear here</p>
            </div>
          </section>

          <section className="rounded-xl border border-slate-200 bg-white p-6">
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
