import {
  formatDurationHuman,
  formatMeetingSourceDisplay,
  formatNotesLanguageLabel,
  formatSpokenLanguageLabel,
  formatTranscriptLineParts,
  resolveSpeakerDisplayName,
} from "@vinxa/shared";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { fetchSharedMeetingByToken } from "../../../lib/server-api";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Shared Notes — Vinxa Live",
  robots: {
    index: false,
    follow: false,
  },
};

export default async function SharedMeetingPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const result = await fetchSharedMeetingByToken(token);

  if (result.status === "not_found") {
    notFound();
  }

  if (result.status === "error") {
    return (
      <main
        id="main-content"
        tabIndex={-1}
        className="mx-auto flex min-h-screen max-w-3xl flex-col px-4 py-8 sm:px-6 sm:py-10"
      >
        <div
          role="banner"
          className="mb-6 rounded-lg border border-slate-300 bg-slate-100 px-4 py-2 text-xs font-medium text-slate-700"
        >
          Shared read-only notes
        </div>
        <div className="rounded-xl border border-red-200 bg-red-50 p-6 text-sm text-red-900">
          Unable to load shared notes right now. Please try refreshing in a moment.
        </div>
      </main>
    );
  }

  const { meeting } = result;
  const notesUnavailable = meeting.status === "notes_failed" || !meeting.summary;

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="mx-auto flex min-h-screen max-w-3xl flex-col px-4 py-8 sm:px-6"
    >
      <div
        role="banner"
        className="mb-6 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-200 bg-sky-50 px-4 py-2.5 text-xs font-semibold text-sky-900"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span>Shared read-only notes</span>
          {meeting.isDemo && (
            <span className="rounded-full border border-amber-300 bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-950">
              Demo (simulated)
            </span>
          )}
        </div>
        <span className="text-sky-700">Vinxa Live</span>
      </div>

      <article className="space-y-6">
        <header className="border-b border-slate-200 pb-4">
          <h1 className="text-2xl font-semibold text-slate-900">{meeting.title}</h1>
          <p className="mt-1 text-xs text-slate-600">
            {new Date(meeting.startedAt).toUTCString()} &middot;{" "}
            {formatMeetingSourceDisplay(meeting.source, meeting.isDemo)} &middot;{" "}
            {formatSpokenLanguageLabel(meeting.language)} &middot; Notes:{" "}
            {formatNotesLanguageLabel(meeting.notesLanguage)}
            {meeting.durationMs !== null
              ? ` · Duration ${formatDurationHuman(meeting.durationMs)}`
              : ""}
          </p>
        </header>

        {meeting.status === "finalizing" && (
          <section className="rounded-xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900">
            Notes are still being generated. Refresh shortly to see the summary.
          </section>
        )}

        {meeting.status !== "finalizing" && notesUnavailable && meeting.segments.length > 0 && (
          <section className="rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-600">
            Structured notes are unavailable for this recording. Full transcript is below.
          </section>
        )}

        {meeting.status !== "finalizing" && !notesUnavailable && (
          <>
            <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
              <h2 className="text-lg font-semibold text-slate-900">Summary</h2>
              <p className="mt-3 text-sm leading-relaxed text-slate-800">{meeting.summary}</p>
            </section>

            <section className="grid gap-4 sm:grid-cols-2">
              <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
                <h2 className="text-base font-semibold text-slate-900">Decisions</h2>
                {meeting.decisions.length === 0 ? (
                  <p className="mt-2 text-sm text-slate-500">No decisions were recorded</p>
                ) : (
                  <ul className="mt-3 list-disc space-y-2 pl-5 text-sm text-slate-800">
                    {meeting.decisions.map((decision) => (
                      <li key={decision.id}>{decision.text}</li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
                <h2 className="text-base font-semibold text-slate-900">Action items</h2>
                {meeting.actionItems.length === 0 ? (
                  <p className="mt-2 text-sm text-slate-500">No action items were recorded</p>
                ) : (
                  <ul className="mt-3 space-y-2.5 text-sm text-slate-800">
                    {meeting.actionItems.map((item) => {
                      const ownerLabel = item.owner
                        ? resolveSpeakerDisplayName(meeting.speakerNames, item.owner)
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

        <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
          <h2 className="text-lg font-semibold text-slate-900">Transcript</h2>
          {meeting.segments.length === 0 ? (
            <p className="mt-3 text-sm text-slate-500">No transcript segments saved.</p>
          ) : (
            <div className="mt-4 space-y-3">
              {meeting.segments.map((seg) => {
                const lineParts = formatTranscriptLineParts({
                  startMs: seg.startMs,
                  speaker: seg.speaker,
                  speakerNames: meeting.speakerNames,
                  text: seg.text,
                });
                return (
                  <div key={seg.id} className="text-sm leading-relaxed text-slate-900">
                    <span className="mr-2 font-mono text-xs text-slate-500">
                      {lineParts.timestamp}
                    </span>
                    <span className="mr-2 font-semibold text-slate-800">{lineParts.speaker}:</span>
                    <span>{lineParts.text}</span>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </article>
    </main>
  );
}
