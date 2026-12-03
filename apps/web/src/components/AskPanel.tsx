"use client";

import {
  ApiErrorSchema,
  type AskResponse,
  AskResponseSchema,
  sanitizeSingleLineInput,
} from "@vinxa/shared";
import Link from "next/link";
import { type FormEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { buildAskSourceHref } from "../lib/ask";
import { formatTimestampMmSs, getApiBaseUrl } from "../lib/format";

const ASK_CLIENT_TIMEOUT_MS = 45_000;

export interface AskPanelProps {
  scopeTitle: string;
  meetingId?: string;
  placeholder?: string;
}

export function AskPanel({ scopeTitle, meetingId, placeholder }: AskPanelProps) {
  const inputId = useId();
  const [question, setQuestion] = useState("");
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<AskResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const activeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      activeAbortRef.current?.abort();
    };
  }, []);

  const normalizedLength = sanitizeSingleLineInput(question).length;
  const canSubmit = !loading && normalizedLength >= 3 && normalizedLength <= 500;

  const submitQuestion = async () => {
    const cleaned = sanitizeSingleLineInput(question);
    if (loading || cleaned.length < 3) {
      return;
    }

    activeAbortRef.current?.abort();
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;

    const controller = new AbortController();
    activeAbortRef.current = controller;

    let timedOut = false;
    const timeoutId = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ASK_CLIENT_TIMEOUT_MS);

    setLoading(true);
    setError(null);

    try {
      const response = await fetch(`${getApiBaseUrl()}/api/ask`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(meetingId ? { question: cleaned, meetingId } : { question: cleaned }),
        signal: controller.signal,
      });

      if (seq !== requestSeqRef.current) {
        return;
      }

      if (!response.ok) {
        let message = `Request failed (${response.status}).`;
        try {
          const json: unknown = await response.json();
          const parsedErr = ApiErrorSchema.safeParse(json);
          if (parsedErr.success) {
            message = parsedErr.data.message;
          }
        } catch {
          // Ignore malformed error body and fall back to status text.
        }
        setError(message);
        return;
      }

      const json: unknown = await response.json();
      const parsed = AskResponseSchema.safeParse(json);
      if (!parsed.success) {
        setError("Received an unexpected response format from the server.");
        return;
      }

      if (seq === requestSeqRef.current) {
        setResult(parsed.data);
      }
    } catch (err) {
      if (seq !== requestSeqRef.current) {
        return;
      }
      if (err instanceof Error && err.name === "AbortError") {
        if (timedOut) {
          setError("Request timed out. Please try again.");
        }
        return;
      }
      setError("Could not reach the server. Please make sure the server is running.");
    } finally {
      window.clearTimeout(timeoutId);
      if (seq === requestSeqRef.current) {
        setLoading(false);
        if (activeAbortRef.current === controller) {
          activeAbortRef.current = null;
        }
      }
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitQuestion();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (canSubmit) {
        void submitQuestion();
      }
    }
  };

  return (
    <section
      aria-label={scopeTitle}
      className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold text-slate-900">{scopeTitle}</h2>
        <span className="text-xs text-slate-500">Keyword-retrieved transcript Q&amp;A</span>
      </div>

      <form onSubmit={handleSubmit} className="mt-3 space-y-3">
        <div>
          <label htmlFor={inputId} className="sr-only">
            {scopeTitle}
          </label>
          <textarea
            id={inputId}
            rows={2}
            maxLength={500}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              placeholder ?? "Ask a question about decisions, action items, or topics..."
            }
            className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 shadow-xs placeholder:text-slate-400 focus:border-slate-500 focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-slate-500">
            Press Enter to ask &middot; Shift+Enter for new line
            {normalizedLength > 0 && normalizedLength < 3 ? " · Enter at least 3 characters" : ""}
          </p>
          <button
            type="submit"
            disabled={!canSubmit}
            className="inline-flex items-center justify-center rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {loading ? "Asking..." : "Ask"}
          </button>
        </div>
      </form>

      <div aria-live="polite" className="mt-4 space-y-3">
        {loading && (
          <p className="text-xs font-medium text-slate-600">
            Searching transcripts and preparing answer...
          </p>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-900"
          >
            {error}
          </div>
        )}

        {result && (
          <div className={loading ? "space-y-3 opacity-50 transition-opacity" : "space-y-3"}>
            {!result.found ? (
              <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-700">
                I couldn&apos;t find that in your saved meetings.
              </div>
            ) : (
              <>
                {result.mode === "passages_only" && (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2 text-xs font-medium text-amber-900">
                    Mock mode: showing matching passages only (no AI answer)
                  </div>
                )}

                {result.mode === "ai" && result.answer && (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-4">
                    <p className="whitespace-pre-line text-sm leading-relaxed text-slate-900">
                      {result.answer}
                    </p>
                    <p className="mt-2 text-xs text-slate-500">
                      AI-generated from your transcripts. Check the cited sources.
                    </p>
                  </div>
                )}

                {result.sources.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                      Cited sources ({result.sources.length})
                    </h3>
                    <ul className="space-y-2">
                      {result.sources.map((src) => (
                        <li
                          key={`${src.sourceId}-${src.meetingId}-${src.idx}`}
                          className="rounded-lg border border-slate-200 bg-white p-3 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-slate-700">
                                {src.sourceId}
                              </span>
                              <Link
                                href={buildAskSourceHref(src.meetingId, src.idx)}
                                className="font-semibold text-slate-900 underline decoration-slate-300 underline-offset-2 hover:text-slate-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
                              >
                                {src.meetingTitle}
                              </Link>
                            </div>
                            <span className="font-mono text-[11px] text-slate-500">
                              [{formatTimestampMmSs(src.startMs)}] {src.speaker}
                            </span>
                          </div>
                          <p className="mt-1.5 whitespace-pre-line leading-relaxed text-slate-700">
                            {src.text}
                          </p>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
