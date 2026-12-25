"use client";

import {
  ApiErrorSchema,
  ASK_MOCK_PASSAGES_MESSAGE,
  ASK_NOT_FOUND_MESSAGE,
  type AskResponse,
  AskResponseSchema,
  ChatHistoryResponseSchema,
  type ChatMessage,
  sanitizeSingleLineInput,
} from "@vinxa/shared";
import Link from "next/link";
import { type FormEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { buildAskSourceHref } from "../lib/ask";
import { formatTimestampMmSs, getApiBaseUrl } from "../lib/format";
import { ConfirmDialog } from "./ConfirmDialog";

const ASK_CLIENT_TIMEOUT_MS = 45_000;

export interface AskPanelProps {
  scopeTitle: string;
  headingId?: string;
  meetingId?: string;
  folderId?: string;
  placeholder?: string;
  enableHistory?: boolean;
}

function buildLocalChatPair(
  question: string,
  response: AskResponse,
  meetingId?: string,
  folderId?: string,
): [ChatMessage, ChatMessage] {
  const nowMs = Date.now();
  const baseId = `${nowMs}-${Math.random().toString(16).slice(2, 8)}`;
  const assistantContent = !response.found
    ? ASK_NOT_FOUND_MESSAGE
    : response.mode === "passages_only"
      ? ASK_MOCK_PASSAGES_MESSAGE
      : (response.answer ?? ASK_NOT_FOUND_MESSAGE);

  return [
    {
      id: `${baseId}-u`,
      pairId: baseId,
      meetingId: meetingId ?? null,
      folderId: meetingId ? null : (folderId ?? null),
      role: "user",
      content: question,
      mode: null,
      found: null,
      createdAt: new Date(nowMs).toISOString(),
      sources: [],
    },
    {
      id: `${baseId}-a`,
      pairId: baseId,
      meetingId: meetingId ?? null,
      folderId: meetingId ? null : (folderId ?? null),
      role: "assistant",
      content: assistantContent,
      mode: response.mode,
      found: response.found,
      createdAt: new Date(nowMs + 1).toISOString(),
      sources: response.sources,
    },
  ];
}

export function AskPanel({
  scopeTitle,
  headingId,
  meetingId,
  folderId,
  placeholder,
  enableHistory = false,
}: AskPanelProps) {
  const inputId = useId();
  const [question, setQuestion] = useState("");
  const [loading, setLoading] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [historyLoading, setHistoryLoading] = useState(enableHistory);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [clearDialogOpen, setClearDialogOpen] = useState(false);
  const [clearPending, setClearPending] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);

  const requestSeqRef = useRef(0);
  const historySeqRef = useRef(0);
  const activeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!enableHistory) {
      return;
    }

    const seq = historySeqRef.current + 1;
    historySeqRef.current = seq;
    const controller = new AbortController();

    const chatUrl = meetingId
      ? `${getApiBaseUrl()}/api/chat?meetingId=${encodeURIComponent(meetingId)}`
      : folderId
        ? `${getApiBaseUrl()}/api/chat?folderId=${encodeURIComponent(folderId)}`
        : `${getApiBaseUrl()}/api/chat`;

    void (async () => {
      setHistoryLoading(true);
      setMessages([]);
      setError(null);
      try {
        const res = await fetch(chatUrl, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (controller.signal.aborted || seq !== historySeqRef.current) {
          return;
        }
        if (!res.ok) {
          setHistoryError(`Could not load chat history (status ${res.status}).`);
          return;
        }
        const json: unknown = await res.json();
        if (controller.signal.aborted || seq !== historySeqRef.current) {
          return;
        }
        const parsed = ChatHistoryResponseSchema.safeParse(json);
        if (!parsed.success) {
          setHistoryError("Unexpected chat history format returned by server.");
          return;
        }
        setMessages(parsed.data.messages);
        setHistoryError(null);
      } catch (err) {
        if (controller.signal.aborted || seq !== historySeqRef.current) {
          return;
        }
        if (err instanceof Error && err.name !== "AbortError") {
          setHistoryError("Could not load saved chat history right now.");
        }
      } finally {
        if (!controller.signal.aborted && seq === historySeqRef.current) {
          setHistoryLoading(false);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [enableHistory, folderId, meetingId]);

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
        body: JSON.stringify(
          meetingId
            ? { question: cleaned, meetingId, save: enableHistory }
            : folderId
              ? { question: cleaned, folderId, save: enableHistory }
              : { question: cleaned, save: enableHistory },
        ),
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
        const pair = buildLocalChatPair(cleaned, parsed.data, meetingId, folderId);
        setMessages((prev) => [...prev, pair[0], pair[1]].slice(-100));
        setQuestion("");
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

  const handleConfirmClearChat = async () => {
    if (clearPending) {
      return;
    }
    setClearPending(true);
    setClearError(null);
    const clearChatUrl = meetingId
      ? `${getApiBaseUrl()}/api/chat?meetingId=${encodeURIComponent(meetingId)}`
      : folderId
        ? `${getApiBaseUrl()}/api/chat?folderId=${encodeURIComponent(folderId)}`
        : `${getApiBaseUrl()}/api/chat`;

    try {
      const res = await fetch(clearChatUrl, { method: "DELETE" });
      if (!res.ok) {
        const errBody = ApiErrorSchema.safeParse(await res.json().catch(() => null));
        setClearError(
          errBody.success ? errBody.data.message : `Could not clear chat (status ${res.status}).`,
        );
        return;
      }
      setMessages([]);
      setError(null);
      setClearDialogOpen(false);
    } catch (err) {
      setClearError(err instanceof Error ? err.message : "Failed to clear chat history.");
    } finally {
      setClearPending(false);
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
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2
            id={headingId}
            tabIndex={headingId ? -1 : undefined}
            className="text-base font-semibold text-slate-900 focus:outline-none"
          >
            {scopeTitle}
          </h2>
          <span className="text-xs text-slate-500">
            Hybrid Vector RAG (sqlite-vec + FTS5) Q&amp;A
          </span>
        </div>

        {enableHistory && messages.length > 0 && (
          <button
            type="button"
            onClick={() => {
              setClearError(null);
              setClearDialogOpen(true);
            }}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
          >
            Clear chat
          </button>
        )}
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

        {historyLoading && messages.length === 0 && (
          <p className="text-xs text-slate-500">Loading saved chat history...</p>
        )}

        {historyError && (
          <div
            role="alert"
            className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2 text-xs text-amber-900"
          >
            {historyError}
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-900"
          >
            {error}
          </div>
        )}

        {messages.length > 0 && (
          <div className={loading ? "space-y-3 opacity-50 transition-opacity" : "space-y-3"}>
            {messages.map((msg) => {
              if (msg.role === "user") {
                return (
                  <div
                    key={msg.id}
                    className="rounded-lg border border-slate-200 bg-slate-100 px-3.5 py-2.5"
                  >
                    <p className="text-[11px] font-semibold tracking-wide text-slate-500 uppercase">
                      You
                    </p>
                    <p className="mt-1 whitespace-pre-line text-sm text-slate-900">{msg.content}</p>
                  </div>
                );
              }

              return (
                <div
                  key={msg.id}
                  className="space-y-2.5 rounded-lg border border-slate-200 bg-slate-50 p-4"
                >
                  {msg.found === false ? (
                    <p className="text-sm text-slate-700">{msg.content}</p>
                  ) : (
                    <>
                      {msg.mode === "passages_only" && (
                        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-900">
                          {msg.content}
                        </div>
                      )}

                      {msg.mode === "ai" && (
                        <div>
                          <p className="whitespace-pre-line text-sm leading-relaxed text-slate-900">
                            {msg.content}
                          </p>
                          <p className="mt-2 text-xs text-slate-500">
                            AI-generated from your transcripts. Check the cited sources.
                          </p>
                        </div>
                      )}

                      {msg.sources.length > 0 && (
                        <div className="space-y-2">
                          <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                            Cited sources ({msg.sources.length})
                          </h3>
                          <ul className="space-y-2">
                            {msg.sources.map((src) => (
                              <li
                                key={`${msg.id}-${src.sourceId}-${src.meetingId}-${src.idx}`}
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
              );
            })}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={clearDialogOpen}
        title="Clear chat history?"
        description={
          meetingId
            ? "Clearing this meeting's chat permanently deletes all saved questions and answers in this meeting's Q&A thread. Saved transcript segments, notes, and other threads are not affected."
            : folderId
              ? "Clearing this folder's chat permanently deletes all saved questions and answers for this folder. Meetings, transcripts, and notes are not affected."
              : "Clearing global chat permanently deletes all saved questions and answers in the Dashboard Q&A thread. Saved meetings, transcripts, notes, and folder/meeting threads are not affected."
        }
        confirmLabel="Clear chat"
        pending={clearPending}
        error={clearError}
        onConfirm={handleConfirmClearChat}
        onCancel={() => {
          if (!clearPending) {
            setClearError(null);
            setClearDialogOpen(false);
          }
        }}
      />
    </section>
  );
}
