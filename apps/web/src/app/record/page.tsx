"use client";

import {
  CreateMeetingResponseSchema,
  ServerWsMessageSchema,
  type WsConnectionState,
} from "@vinxa/shared";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  isBrowserCaptureSupported,
  type MicCaptureController,
  startMicCapture,
} from "../../lib/audio";
import {
  describeMicrophoneError,
  formatTimestampMmSs,
  getApiBaseUrl,
  getMeetingWsUrl,
} from "../../lib/format";

interface TranscriptLine {
  id: string;
  speaker: string;
  text: string;
  startMs: number;
  endMs: number;
}

type Phase = "setup" | "starting" | "recording" | "stopping" | "ended_with_error";

const STOP_TIMEOUT_MS = 10_000;
const emptySubscribe = () => () => {};

export default function RecordPage() {
  const router = useRouter();
  const browserSupported = useSyncExternalStore(
    emptySubscribe,
    () => isBrowserCaptureSupported(),
    () => null,
  );
  const [language, setLanguage] = useState("en");
  const [phase, setPhase] = useState<Phase>("setup");
  const [connectionState, setConnectionState] = useState<WsConnectionState>("connecting");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [meetingId, setMeetingId] = useState<string | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [finals, setFinals] = useState<TranscriptLine[]>([]);
  const [partial, setPartial] = useState<TranscriptLine | null>(null);
  const [isAtBottom, setIsAtBottom] = useState(true);

  const isStartingRef = useRef(false);
  const isStoppingRef = useRef(false);
  const hasStartedRef = useRef(false);
  const reachedLiveRef = useRef(false);
  const finalsCountRef = useRef(0);
  const meetingIdRef = useRef<string | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const captureRef = useRef<MicCaptureController | null>(null);
  const originalTitleRef = useRef<string>("Vinxa Live");
  const transcriptBoxRef = useRef<HTMLDivElement | null>(null);
  const atBottomRef = useRef(true);
  const stopResolverRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    originalTitleRef.current = document.title;
  }, []);

  // Update browser tab title while recording is active.
  useEffect(() => {
    if (phase === "recording" || phase === "starting" || phase === "stopping") {
      document.title = "● Recording";
    } else {
      document.title = originalTitleRef.current;
    }
    return () => {
      document.title = originalTitleRef.current;
    };
  }, [phase]);

  // Elapsed recording timer.
  useEffect(() => {
    if (phase !== "recording") {
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setElapsedMs(Date.now() - startedAt);
    }, 250);
    return () => window.clearInterval(timer);
  }, [phase]);

  // Auto-scroll transcript when user stays near bottom.
  useEffect(() => {
    if (atBottomRef.current && transcriptBoxRef.current) {
      transcriptBoxRef.current.scrollTop = transcriptBoxRef.current.scrollHeight;
    }
  }, [finals, partial]);

  const deleteEmptyMeeting = useCallback(async (id: string) => {
    try {
      await fetch(`${getApiBaseUrl()}/api/meetings/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
    } catch {
      // Best-effort cleanup of empty pre-live meetings.
    }
  }, []);

  const stopResources = useCallback(async () => {
    const capture = captureRef.current;
    captureRef.current = null;
    if (capture) {
      await capture.stop();
    }
  }, []);

  // Close socket on pagehide / beforeunload / unmount so server finalizes cleanly.
  useEffect(() => {
    const handlePageExit = () => {
      const ws = wsRef.current;
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.close(1000, "Page unloaded");
      }
      const capture = captureRef.current;
      captureRef.current = null;
      if (capture) {
        void capture.stop();
      }
    };

    window.addEventListener("pagehide", handlePageExit);
    window.addEventListener("beforeunload", handlePageExit);
    return () => {
      window.removeEventListener("pagehide", handlePageExit);
      window.removeEventListener("beforeunload", handlePageExit);
      handlePageExit();
    };
  }, []);

  const finishAndNavigate = useCallback(
    (targetId: string) => {
      document.title = originalTitleRef.current;
      router.push(`/meetings/${targetId}`);
    },
    [router],
  );

  const handleStop = useCallback(async () => {
    if (isStoppingRef.current) {
      return;
    }
    isStoppingRef.current = true;
    setPhase("stopping");
    setConnectionState("finalizing");

    await stopResources();

    const ws = wsRef.current;
    const id = meetingIdRef.current;

    if (ws && ws.readyState === WebSocket.OPEN) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) {
            return;
          }
          settled = true;
          stopResolverRef.current = null;
          window.clearTimeout(timeoutId);
          resolve();
        };

        const timeoutId = window.setTimeout(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.close(1000, "Stop timeout fallback");
          }
          done();
        }, STOP_TIMEOUT_MS);

        stopResolverRef.current = done;
        ws.send(JSON.stringify({ type: "stop" }));
      });
    }

    if (id) {
      finishAndNavigate(id);
    }
  }, [finishAndNavigate, stopResources]);

  const handleTrackOrSocketDrop = useCallback(
    async (message: string) => {
      if (isStoppingRef.current) {
        return;
      }
      isStoppingRef.current = true;
      await stopResources();

      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "stop" }));
      }

      const id = meetingIdRef.current;
      if (id && !reachedLiveRef.current && finalsCountRef.current === 0) {
        await deleteEmptyMeeting(id);
        meetingIdRef.current = null;
        setMeetingId(null);
        hasStartedRef.current = false;
        isStartingRef.current = false;
        isStoppingRef.current = false;
        setPhase("setup");
        setErrorMessage(message);
        return;
      }

      setPhase("ended_with_error");
      setErrorMessage(message);
    },
    [deleteEmptyMeeting, stopResources],
  );

  // Recording starts ONLY from this explicit consent click handler (never useEffect).
  const handleConsentAndStart = async () => {
    if (isStartingRef.current || hasStartedRef.current) {
      return;
    }
    isStartingRef.current = true;
    setErrorMessage(null);
    setPhase("starting");
    setConnectionState("connecting");
    setElapsedMs(0);
    setFinals([]);
    setPartial(null);
    reachedLiveRef.current = false;
    finalsCountRef.current = 0;

    let createdId: string | null = null;

    try {
      const res = await fetch(`${getApiBaseUrl()}/api/meetings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          consent: true,
          source: "mic",
          language,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { message?: string } | null;
        throw new Error(body?.message ?? `Failed to create meeting (status ${res.status})`);
      }

      const parsed = CreateMeetingResponseSchema.safeParse(await res.json());
      if (!parsed.success) {
        throw new Error("Server returned an unexpected meeting response.");
      }

      createdId = parsed.data.id;
      meetingIdRef.current = createdId;
      setMeetingId(createdId);

      // Consent has been recorded on the server; now capture the microphone.
      const capture = await startMicCapture({
        consented: true,
        onChunk: (pcm16Chunk) => {
          const activeWs = wsRef.current;
          if (activeWs && activeWs.readyState === WebSocket.OPEN) {
            activeWs.send(pcm16Chunk);
          }
        },
        onTrackEnded: () => {
          void handleTrackOrSocketDrop(
            "Microphone disconnected. Any saved transcript segments have been kept.",
          );
        },
      });
      captureRef.current = capture;

      const ws = new WebSocket(getMeetingWsUrl(createdId));
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;
      hasStartedRef.current = true;

      ws.onopen = () => {
        ws.send(JSON.stringify({ type: "start", language }));
        setPhase("recording");
      };

      ws.onmessage = (event) => {
        if (typeof event.data !== "string") {
          return;
        }
        let json: unknown;
        try {
          json = JSON.parse(event.data);
        } catch {
          return;
        }
        const msgParsed = ServerWsMessageSchema.safeParse(json);
        if (!msgParsed.success) {
          return;
        }

        const msg = msgParsed.data;
        if (msg.type === "ready") {
          reachedLiveRef.current = true;
          return;
        }
        if (msg.type === "status") {
          setConnectionState(msg.state);
          if (msg.state === "live") {
            reachedLiveRef.current = true;
          } else if (msg.state === "done") {
            stopResolverRef.current?.();
          } else if (msg.state === "error") {
            if (!reachedLiveRef.current && finalsCountRef.current === 0) {
              void handleTrackOrSocketDrop(
                msg.message ?? "Speech-to-text failed before streaming started.",
              );
            } else {
              setErrorMessage(msg.message ?? "Transcription error occurred.");
            }
          }
          return;
        }
        if (msg.type === "partial") {
          setPartial({
            id: msg.id,
            speaker: msg.speaker,
            text: msg.text,
            startMs: msg.startMs,
            endMs: msg.endMs,
          });
          return;
        }
        if (msg.type === "final") {
          finalsCountRef.current += 1;
          setPartial(null);
          setFinals((prev) => [
            ...prev,
            {
              id: msg.id,
              speaker: msg.speaker,
              text: msg.text,
              startMs: msg.startMs,
              endMs: msg.endMs,
            },
          ]);
        }
      };

      ws.onerror = () => {
        if (!isStoppingRef.current) {
          void handleTrackOrSocketDrop(
            "WebSocket connection error. Any saved transcript segments have been kept.",
          );
        }
      };

      ws.onclose = () => {
        if (stopResolverRef.current) {
          stopResolverRef.current();
          return;
        }
        if (!isStoppingRef.current) {
          void handleTrackOrSocketDrop(
            "Connection closed unexpectedly. Any saved transcript segments have been kept.",
          );
        }
      };
    } catch (err) {
      await stopResources();
      if (createdId) {
        await deleteEmptyMeeting(createdId);
      }
      meetingIdRef.current = null;
      setMeetingId(null);
      hasStartedRef.current = false;
      isStartingRef.current = false;
      setPhase("setup");
      setErrorMessage(describeMicrophoneError(err));
    }
  };

  const handleTranscriptScroll = () => {
    const box = transcriptBoxRef.current;
    if (!box) {
      return;
    }
    const distanceFromBottom = box.scrollHeight - box.scrollTop - box.clientHeight;
    const nearBottom = distanceFromBottom <= 40;
    atBottomRef.current = nearBottom;
    setIsAtBottom(nearBottom);
  };

  const jumpToLive = () => {
    const box = transcriptBoxRef.current;
    if (!box) {
      return;
    }
    atBottomRef.current = true;
    setIsAtBottom(true);
    box.scrollTop = box.scrollHeight;
  };

  if (browserSupported === false) {
    return (
      <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center px-6 py-10">
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-6 text-amber-950">
          <h1 className="text-xl font-semibold">Browser not supported</h1>
          <p className="mt-2 text-sm">
            Live audio capture requires <code>getUserMedia</code> and <code>AudioWorklet</code>.
            Please open Vinxa Live in the latest desktop version of Google Chrome or Microsoft Edge.
          </p>
          <Link
            href="/"
            className="mt-4 inline-block rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800"
          >
            Back to home
          </Link>
        </div>
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-3xl flex-col px-6 py-8">
      <div className="flex items-center justify-between">
        <Link href="/" className="text-sm font-medium text-slate-600 hover:text-slate-900">
          &larr; Back to meetings
        </Link>
        {(phase === "recording" || phase === "starting" || phase === "stopping") && (
          <div
            role="status"
            aria-live="polite"
            className="inline-flex items-center gap-2.5 rounded-full border border-red-200 bg-red-50 px-3.5 py-1.5 text-sm font-medium text-red-800"
          >
            <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-red-600" />
            <span>Recording</span>
            <span className="font-mono text-xs text-red-700">{formatTimestampMmSs(elapsedMs)}</span>
          </div>
        )}
      </div>

      {phase === "setup" && (
        <section className="mt-6 rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
          <h1 className="text-2xl font-semibold text-slate-900">New meeting recording</h1>
          <p className="mt-1 text-sm text-slate-600">
            Choose your audio source, confirm consent, and start live transcription.
          </p>

          {errorMessage && (
            <div
              role="alert"
              className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3.5 text-sm text-red-800"
            >
              {errorMessage}
            </div>
          )}

          <fieldset className="mt-6">
            <legend className="text-sm font-semibold text-slate-900">Audio source</legend>
            <div className="mt-2 grid gap-3 sm:grid-cols-3">
              <label className="flex cursor-pointer items-center gap-2 rounded-lg border-2 border-slate-900 bg-slate-50 px-3.5 py-3 text-sm font-medium text-slate-900">
                <input type="radio" name="source" value="mic" defaultChecked readOnly />
                <span>Microphone</span>
              </label>

              <label className="flex cursor-not-allowed items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-100 px-3.5 py-3 text-sm text-slate-500">
                <span className="flex items-center gap-2">
                  <input type="radio" name="source" value="tab" disabled />
                  <span>Browser tab</span>
                </span>
                <span className="text-xs">coming soon</span>
              </label>

              <label className="flex cursor-not-allowed items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-100 px-3.5 py-3 text-sm text-slate-500">
                <span className="flex items-center gap-2">
                  <input type="radio" name="source" value="both" disabled />
                  <span>Both</span>
                </span>
                <span className="text-xs">coming soon</span>
              </label>
            </div>
          </fieldset>

          <div className="mt-5">
            <label htmlFor="language-select" className="block text-sm font-semibold text-slate-900">
              Language
            </label>
            <select
              id="language-select"
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              className="mt-2 block w-full max-w-xs rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
            >
              <option value="en">English (en)</option>
              <option value="es">Spanish (es)</option>
              <option value="fr">French (fr)</option>
              <option value="hi">Hindi (hi)</option>
            </select>
          </div>

          <div className="mt-6 rounded-lg border border-slate-200 bg-slate-50 p-4">
            <h2 className="text-sm font-semibold text-slate-900">Recording consent</h2>
            <p className="mt-1 text-sm text-slate-700">
              Audio will be captured from your microphone and transcribed live. Everyone in the
              conversation must know and agree before recording starts.
            </p>
            <button
              type="button"
              disabled={browserSupported !== true}
              onClick={() => void handleConsentAndStart()}
              className="mt-4 inline-flex items-center justify-center rounded-lg bg-red-600 px-5 py-3 text-sm font-semibold text-white shadow-xs transition hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600 disabled:cursor-not-allowed disabled:opacity-50"
            >
              I understand and everyone present has agreed
            </button>
          </div>
        </section>
      )}

      {(phase === "starting" ||
        phase === "recording" ||
        phase === "stopping" ||
        phase === "ended_with_error") && (
        <section className="mt-6 flex flex-1 flex-col rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
            <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-slate-600">
              <span className="rounded-md bg-slate-100 px-2.5 py-1 text-slate-800">
                Source: Microphone
              </span>
              <span className="rounded-md bg-slate-100 px-2.5 py-1 text-slate-800">
                Status: {connectionState}
              </span>
            </div>

            {phase !== "ended_with_error" ? (
              <button
                type="button"
                disabled={phase === "stopping"}
                onClick={() => void handleStop()}
                className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900 disabled:opacity-50"
              >
                {phase === "stopping" ? "Stopping..." : "Stop recording"}
              </button>
            ) : (
              meetingId && (
                <Link
                  href={`/meetings/${meetingId}`}
                  className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800"
                >
                  View saved meeting
                </Link>
              )
            )}
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3.5 text-sm text-amber-950"
            >
              {errorMessage}
            </div>
          )}

          <div className="relative mt-4 flex-1">
            <div
              ref={transcriptBoxRef}
              onScroll={handleTranscriptScroll}
              aria-live="polite"
              aria-label="Live transcript"
              className="h-96 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 p-4"
            >
              {finals.length === 0 && !partial ? (
                <p className="text-sm text-slate-500">Listening for speech...</p>
              ) : (
                <div className="space-y-3">
                  {finals.map((line) => (
                    <div key={line.id} className="text-sm leading-relaxed text-slate-900">
                      <span className="mr-2 font-mono text-xs text-slate-500">
                        [{formatTimestampMmSs(line.startMs)}]
                      </span>
                      <span className="mr-2 font-semibold text-slate-800">{line.speaker}:</span>
                      <span>{line.text}</span>
                    </div>
                  ))}
                  {partial && (
                    <div className="text-sm leading-relaxed text-slate-500 italic">
                      <span className="mr-2 font-mono text-xs text-slate-400">
                        [{formatTimestampMmSs(partial.startMs)}]
                      </span>
                      <span className="mr-2 font-medium text-slate-600">{partial.speaker}:</span>
                      <span>{partial.text}</span>
                    </div>
                  )}
                </div>
              )}
            </div>

            {!isAtBottom && (
              <button
                type="button"
                onClick={jumpToLive}
                className="absolute right-4 bottom-4 rounded-full bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-white shadow-md hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
              >
                Jump to live
              </button>
            )}
          </div>
        </section>
      )}
    </main>
  );
}
