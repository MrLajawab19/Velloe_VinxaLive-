"use client";

import {
  type BotTranscriptStatus,
  formatTranscriptLineParts,
  type MeetingSegment,
  type SpeakerNameMap,
  type TranslationStatus,
} from "@vinxa/shared";
import { useState } from "react";

export interface SharedTranscriptViewProps {
  segments: readonly MeetingSegment[];
  speakerNames: SpeakerNameMap;
  hasCompleteTranslation: boolean;
  translationStatus: TranslationStatus | null;
  botTranscriptStatus?: BotTranscriptStatus | null;
}

export function SharedTranscriptView({
  segments,
  speakerNames,
  hasCompleteTranslation,
  translationStatus,
  botTranscriptStatus = null,
}: SharedTranscriptViewProps) {
  const [view, setView] = useState<"en" | "original">(hasCompleteTranslation ? "en" : "original");

  const effectiveView = hasCompleteTranslation ? view : "original";

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-lg font-semibold text-slate-900">Transcript</h2>
          {hasCompleteTranslation && (
            <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-800">
              {effectiveView === "en" ? "Translated to English" : "As spoken"}
            </span>
          )}
          {!hasCompleteTranslation && translationStatus === "pending" && (
            <span className="rounded-full bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-800">
              Translating...
            </span>
          )}
          {botTranscriptStatus === "incomplete" && (
            <span className="rounded-full bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-900">
              Incomplete transcript (live segments preserved)
            </span>
          )}
        </div>

        {hasCompleteTranslation && (
          <div
            role="group"
            aria-label="Transcript language view"
            className="inline-flex rounded-lg border border-slate-300 bg-slate-50 p-0.5 text-xs"
          >
            <button
              type="button"
              aria-pressed={effectiveView === "en"}
              onClick={() => setView("en")}
              className={`rounded-md px-2.5 py-1 font-medium transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 ${
                effectiveView === "en"
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              English
            </button>
            <button
              type="button"
              aria-pressed={effectiveView === "original"}
              onClick={() => setView("original")}
              className={`rounded-md px-2.5 py-1 font-medium transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 ${
                effectiveView === "original"
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              As spoken
            </button>
          </div>
        )}
      </div>

      {segments.length === 0 ? (
        <p className="mt-3 text-sm text-slate-500">No transcript segments saved.</p>
      ) : (
        <div className="mt-4 space-y-3">
          {segments.map((seg) => {
            const segText = effectiveView === "en" ? (seg.textEn ?? seg.text) : seg.text;
            const lineParts = formatTranscriptLineParts({
              startMs: seg.startMs,
              speaker: seg.speaker,
              speakerNames,
              text: segText,
            });
            return (
              <div key={seg.id} className="text-sm leading-relaxed text-slate-900">
                <span className="mr-2 font-mono text-xs text-slate-500">{lineParts.timestamp}</span>
                <span className="mr-2 font-semibold text-slate-800">{lineParts.speaker}:</span>
                <span>{lineParts.text}</span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
