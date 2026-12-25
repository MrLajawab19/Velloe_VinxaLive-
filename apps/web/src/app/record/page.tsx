"use client";

import {
  type BotCapabilitiesResponse,
  BotCapabilitiesResponseSchema,
  type BotMediaDeletionStatus,
  type BotProvider,
  type BotStatus,
  BotStatusResponseSchema,
  computeLagMs,
  CreateBotMeetingResponseSchema,
  CreateMeetingResponseSchema,
  formatNotesLanguageLabel,
  HealthResponseSchema,
  isPdfNotesLanguageSupported,
  LanguagesResponseSchema,
  type LatencyStats,
  type MeetingParticipant,
  type MeetingSource,
  NOTES_LANGUAGE_META,
  NOTES_LANGUAGES,
  type NotesLanguage,
  parseSafeGoogleMeetUrl,
  resolveSpeakerDisplayName,
  RollingLatencyTracker,
  ServerWsMessageSchema,
  type SpeakerNameMap,
  SPOKEN_LANGUAGE_META,
  SPOKEN_LANGUAGES,
  type SpokenLanguage,
  type SpokenLanguageCapability,
  type WsConnectionState,
} from "@vinxa/shared";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  type CaptureController,
  isBrowserCaptureSupported,
  isDisplayMediaSupported,
  startAudioCapture,
} from "../../lib/audio";
import {
  describeCaptureError,
  formatActiveSourceLabel,
  formatTimestampMmSs,
  formatTranscriptLineParts,
  getApiBaseUrl,
  getConsentCopy,
  getLatencyBadgeTone,
  getMeetingWsUrl,
} from "../../lib/format";

interface TranscriptLine {
  id: string;
  speaker: string;
  text: string;
  startMs: number;
  endMs: number;
}

type CaptureMode = MeetingSource | "demo";
type Phase = "setup" | "starting" | "recording" | "stopping" | "ended_with_error" | "bot_live";
type ServerHealthStatus = "checking" | "healthy" | "unreachable";

const STOP_TIMEOUT_MS = 10_000;
const HEALTH_TIMEOUT_MS = 3_000;
const HEALTH_POLL_INTERVAL_MS = 5_000;
const emptySubscribe = () => () => {};

async function probeServerHealth(outerSignal?: AbortSignal): Promise<"healthy" | "unreachable"> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  const onOuterAbort = () => controller.abort();
  outerSignal?.addEventListener("abort", onOuterAbort);

  try {
    const res = await fetch(`${getApiBaseUrl()}/api/health`, {
      signal: controller.signal,
      cache: "no-store",
    });
    if (!res.ok) {
      return "unreachable";
    }
    const parsed = HealthResponseSchema.safeParse(await res.json());
    return parsed.success ? "healthy" : "unreachable";
  } catch {
    return "unreachable";
  } finally {
    window.clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

export default function RecordPage() {
  const router = useRouter();
  const browserSupported = useSyncExternalStore(
    emptySubscribe,
    () => isBrowserCaptureSupported(),
    () => null,
  );
  const displayMediaSupported = useSyncExternalStore(
    emptySubscribe,
    () => isDisplayMediaSupported(),
    () => null,
  );

  const [mode, setMode] = useState<CaptureMode>("mic");
  const [language, setLanguage] = useState<SpokenLanguage>("en");
  const [notesLanguage, setNotesLanguage] = useState<NotesLanguage>("en");
  const [meetUrl, setMeetUrl] = useState("");
  const [botConsentChecked, setBotConsentChecked] = useState(false);
  const [botSimulateDemo, setBotSimulateDemo] = useState(false);
  const [botCapabilities, setBotCapabilities] = useState<BotCapabilitiesResponse | null>(null);
  const [botProviderActive, setBotProviderActive] = useState<BotProvider>("mock");
  const [botRealtimeMode, setBotRealtimeMode] = useState(false);
  const [botStatus, setBotStatus] = useState<BotStatus | null>(null);
  const [botTranscriptStatus, setBotTranscriptStatus] = useState<string | null>(null);
  const [botErrorCode, setBotErrorCode] = useState<string | null>(null);
  const [botMediaDeletionStatus, setBotMediaDeletionStatus] =
    useState<BotMediaDeletionStatus | null>(null);
  const [botParticipants, setBotParticipants] = useState<MeetingParticipant[]>([]);
  const [botSpeakerNames, setBotSpeakerNames] = useState<SpeakerNameMap>({});
  const [botDispatching, setBotDispatching] = useState(false);
  const [leavingBot, setLeavingBot] = useState(false);
  const [spokenOptions, setSpokenOptions] = useState<SpokenLanguageCapability[]>(() =>
    SPOKEN_LANGUAGES.map((code) => {
      const meta = SPOKEN_LANGUAGE_META[code];
      return {
        code,
        label: meta.label,
        enabled: true,
        ...(meta.note ? { note: meta.note } : {}),
      };
    }),
  );
  const [phase, setPhase] = useState<Phase>("setup");
  const [serverHealth, setServerHealth] = useState<ServerHealthStatus>("checking");
  const [connectionState, setConnectionState] = useState<WsConnectionState>("connecting");
  const [providerName, setProviderName] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [showTryAgain, setShowTryAgain] = useState(false);
  const [sourceNotice, setSourceNotice] = useState<string | null>(null);
  const [activeSources, setActiveSources] = useState<{ mic: boolean; tab: boolean }>({
    mic: true,
    tab: false,
  });
  const [meetingId, setMeetingId] = useState<string | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [finals, setFinals] = useState<TranscriptLine[]>([]);
  const [partial, setPartial] = useState<TranscriptLine | null>(null);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [latencyStats, setLatencyStats] = useState<LatencyStats>({
    count: 0,
    p50Ms: null,
    p95Ms: null,
    maxMs: null,
    lastMs: null,
  });

  const isStartingRef = useRef(false);
  const isStoppingRef = useRef(false);
  const hasStartedRef = useRef(false);
  const reachedLiveRef = useRef(false);
  const finalsCountRef = useRef(0);
  const firstAudioSentAtRef = useRef<number | null>(null);
  const providerNameRef = useRef<string | null>(null);
  const latencyTrackerRef = useRef(new RollingLatencyTracker(50));
  const meetingIdRef = useRef<string | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const captureRef = useRef<CaptureController | null>(null);
  const originalTitleRef = useRef<string>("Vinxa Live");
  const transcriptBoxRef = useRef<HTMLDivElement | null>(null);
  const atBottomRef = useRef(true);
  const stopResolverRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    originalTitleRef.current = document.title;
  }, []);

  // Check /api/health when entering setup.
  useEffect(() => {
    if (phase !== "setup") {
      return;
    }

    const controller = new AbortController();
    void probeServerHealth(controller.signal).then((status) => {
      if (!controller.signal.aborted) {
        setServerHealth(status);
      }
    });

    void fetch(`${getApiBaseUrl()}/api/languages`, {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (res) => {
        if (!res.ok) {
          return null;
        }
        return LanguagesResponseSchema.safeParse(await res.json());
      })
      .then((parsed) => {
        if (!controller.signal.aborted && parsed?.success) {
          setSpokenOptions(parsed.data.spokenLanguages);
          setLanguage((current) => {
            const match = parsed.data.spokenLanguages.find((opt) => opt.code === current);
            if (match?.enabled) {
              return current;
            }
            return parsed.data.spokenLanguages.find((opt) => opt.enabled)?.code ?? "en";
          });
        }
      })
      .catch(() => {});

    void fetch(`${getApiBaseUrl()}/api/bot/capabilities`, {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (res) => {
        if (!res.ok) {
          return null;
        }
        return BotCapabilitiesResponseSchema.safeParse(await res.json());
      })
      .then((parsed) => {
        if (!controller.signal.aborted && parsed?.success) {
          setBotCapabilities(parsed.data);
        }
      })
      .catch(() => {});

    return () => {
      controller.abort();
    };
  }, [phase]);

  // Re-check /api/health every 5 seconds while unreachable on setup.
  useEffect(() => {
    if (phase !== "setup" || serverHealth !== "unreachable") {
      return;
    }

    const controller = new AbortController();
    const intervalId = window.setInterval(() => {
      void probeServerHealth(controller.signal).then((status) => {
        if (!controller.signal.aborted) {
          setServerHealth(status);
        }
      });
    }, HEALTH_POLL_INTERVAL_MS);

    return () => {
      controller.abort();
      window.clearInterval(intervalId);
    };
  }, [phase, serverHealth]);

  const handleRetryHealth = () => {
    setServerHealth("checking");
    void probeServerHealth().then((status) => {
      setServerHealth(status);
    });
  };

  // Update browser tab title while recording is active.
  useEffect(() => {
    if (
      phase === "recording" ||
      phase === "starting" ||
      phase === "stopping" ||
      (phase === "bot_live" && botStatus !== "done" && botStatus !== "failed")
    ) {
      document.title =
        mode === "demo" ||
        (mode === "google_meet_bot" && (botSimulateDemo || botProviderActive === "mock"))
          ? "● Simulated Bot — Vinxa Live"
          : "● Recording — Vinxa Live";
    } else {
      document.title = "New Recording — Vinxa Live";
    }
    return () => {
      document.title = originalTitleRef.current;
    };
  }, [botProviderActive, botSimulateDemo, botStatus, mode, phase]);

  // Subscribe to SSE live bot events + fallback polling while on bot_live phase.
  useEffect(() => {
    if (phase !== "bot_live" || !meetingId) {
      return;
    }

    let closed = false;
    const sse = new EventSource(
      `${getApiBaseUrl()}/api/meetings/${encodeURIComponent(meetingId)}/bot/events`,
    );

    sse.addEventListener("snapshot", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent<string>).data) as {
          botStatus?: BotStatus | null;
          botTranscriptStatus?: string | null;
          botErrorCode?: string | null;
          botMediaDeletionStatus?: BotMediaDeletionStatus | null;
          participants?: MeetingParticipant[];
          speakerNames?: SpeakerNameMap;
          segments?: Array<{
            id: string;
            speaker: string;
            text: string;
            startMs: number;
            endMs: number;
          }>;
        };
        if (data.botStatus) setBotStatus(data.botStatus);
        if (data.botTranscriptStatus !== undefined)
          setBotTranscriptStatus(data.botTranscriptStatus);
        if (data.botErrorCode !== undefined) setBotErrorCode(data.botErrorCode);
        if (data.botMediaDeletionStatus !== undefined)
          setBotMediaDeletionStatus(data.botMediaDeletionStatus);
        if (data.participants) setBotParticipants(data.participants);
        if (data.speakerNames) setBotSpeakerNames(data.speakerNames);
        if (data.segments) {
          setFinals(
            data.segments.map((s) => ({
              id: s.id,
              speaker: s.speaker,
              text: s.text,
              startMs: s.startMs,
              endMs: s.endMs,
            })),
          );
        }
      } catch {
        // Ignore malformed SSE payload.
      }
    });

    sse.addEventListener("status", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent<string>).data) as {
          botStatus: BotStatus;
          botTranscriptStatus?: string | null;
          botErrorCode?: string | null;
          botMediaDeletionStatus?: BotMediaDeletionStatus | null;
        };
        setBotStatus(data.botStatus);
        if (data.botTranscriptStatus !== undefined)
          setBotTranscriptStatus(data.botTranscriptStatus);
        if (data.botErrorCode !== undefined) setBotErrorCode(data.botErrorCode);
        if (data.botMediaDeletionStatus !== undefined)
          setBotMediaDeletionStatus(data.botMediaDeletionStatus);
      } catch {
        // Ignore
      }
    });

    sse.addEventListener("participants", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent<string>).data) as {
          participants: MeetingParticipant[];
          speakerNames: SpeakerNameMap;
        };
        setBotParticipants(data.participants);
        setBotSpeakerNames(data.speakerNames);
      } catch {
        // Ignore
      }
    });

    sse.addEventListener("partial", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent<string>).data) as {
          speakerKey: string;
          displayName: string;
          text: string;
          startMs: number;
        };
        setPartial({
          id: "bot-partial",
          speaker: data.displayName || data.speakerKey,
          text: data.text,
          startMs: data.startMs,
          endMs: data.startMs,
        });
      } catch {
        // Ignore
      }
    });

    sse.addEventListener("final", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent<string>).data) as {
          segment: {
            id: string;
            speaker: string;
            text: string;
            startMs: number;
            endMs: number;
          };
          speakerNames: SpeakerNameMap;
        };
        setPartial(null);
        setBotSpeakerNames(data.speakerNames);
        setFinals((prev) => {
          if (prev.some((s) => s.id === data.segment.id)) {
            return prev;
          }
          return [
            ...prev,
            {
              id: data.segment.id,
              speaker: data.segment.speaker,
              text: data.segment.text,
              startMs: data.segment.startMs,
              endMs: data.segment.endMs,
            },
          ];
        });
      } catch {
        // Ignore
      }
    });

    const pollTimer = window.setInterval(() => {
      if (closed) return;
      void fetch(`${getApiBaseUrl()}/api/meetings/${encodeURIComponent(meetingId)}/bot`, {
        cache: "no-store",
      })
        .then(async (res) => {
          if (!res.ok) return null;
          return BotStatusResponseSchema.safeParse(await res.json());
        })
        .then((parsed) => {
          if (!closed && parsed?.success) {
            setBotStatus(parsed.data.botStatus);
            setBotTranscriptStatus(parsed.data.botTranscriptStatus);
            setBotErrorCode(parsed.data.botErrorCode);
            setBotMediaDeletionStatus(parsed.data.botMediaDeletionStatus);
            setBotParticipants(parsed.data.participants);
          }
        })
        .catch(() => {});
    }, 2500);

    return () => {
      closed = true;
      window.clearInterval(pollTimer);
      sse.close();
    };
  }, [meetingId, phase]);

  // Elapsed recording timer.
  useEffect(() => {
    if (
      phase !== "recording" &&
      !(phase === "bot_live" && botStatus !== "done" && botStatus !== "failed")
    ) {
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setElapsedMs(Date.now() - startedAt);
    }, 250);
    return () => window.clearInterval(timer);
  }, [botStatus, phase]);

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

  // Release every track, AudioContext, and socket on pagehide / beforeunload / unmount.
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

  const handleTerminalFailureOrDrop = useCallback(
    async (message: string, allowRetrySetup = false) => {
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
      if (id && finalsCountRef.current === 0 && (!reachedLiveRef.current || allowRetrySetup)) {
        await deleteEmptyMeeting(id);
        meetingIdRef.current = null;
        setMeetingId(null);
        hasStartedRef.current = false;
        isStartingRef.current = false;
        isStoppingRef.current = false;
        setPhase("setup");
        setErrorMessage(message);
        setShowTryAgain(true);
        return;
      }

      if (id && finalsCountRef.current >= 1) {
        setPhase("ended_with_error");
        setErrorMessage(message);
        finishAndNavigate(id);
        return;
      }

      if (id && finalsCountRef.current === 0) {
        await deleteEmptyMeeting(id);
        meetingIdRef.current = null;
        setMeetingId(null);
        hasStartedRef.current = false;
        isStartingRef.current = false;
        isStoppingRef.current = false;
        setPhase("setup");
        setErrorMessage(message);
        setShowTryAgain(true);
        return;
      }

      setPhase("ended_with_error");
      setErrorMessage(message);
    },
    [deleteEmptyMeeting, finishAndNavigate, stopResources],
  );

  // Recording starts ONLY from this explicit consent click handler (never useEffect).
  const handleConsentAndStart = async () => {
    if (isStartingRef.current || hasStartedRef.current) {
      return;
    }
    const isDemo = mode === "demo";
    if (mode === "google_meet_bot") {
      if (!botConsentChecked) {
        setErrorMessage("Please confirm the consent checkbox before sending Vinxa Bot.");
        return;
      }
      if (parseSafeGoogleMeetUrl(meetUrl) === null) {
        setErrorMessage("Enter a valid Google Meet link (https://meet.google.com/xxx-xxxx-xxx).");
        return;
      }
      setBotDispatching(true);
      setErrorMessage(null);
      setShowTryAgain(false);
      setFinals([]);
      setPartial(null);
      setBotParticipants([]);
      setBotSpeakerNames({});
      setElapsedMs(0);

      try {
        const res = await fetch(`${getApiBaseUrl()}/api/meetings/bot`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            consent: true,
            meetingUrl: meetUrl.trim(),
            language,
            notesLanguage,
            demo: botSimulateDemo,
          }),
        });
        const raw = (await res.json().catch(() => null)) as {
          message?: string;
        } | null;
        if (!res.ok) {
          throw new Error(raw?.message ?? `Could not dispatch Vinxa Bot (${res.status})`);
        }
        const parsed = CreateBotMeetingResponseSchema.safeParse(raw);
        if (!parsed.success) {
          throw new Error("Unexpected bot dispatch response from server.");
        }
        meetingIdRef.current = parsed.data.id;
        setMeetingId(parsed.data.id);
        setBotStatus(parsed.data.botStatus);
        setBotProviderActive(parsed.data.botProvider);
        setBotRealtimeMode(parsed.data.botRealtimeMode);
        setBotTranscriptStatus("pending");
        setBotErrorCode(null);
        setBotMediaDeletionStatus(
          botSimulateDemo || parsed.data.botProvider === "mock" ? "not_applicable" : "pending",
        );
        setPhase("bot_live");
      } catch (err) {
        setErrorMessage(err instanceof Error ? err.message : "Failed to dispatch Vinxa Bot.");
      } finally {
        setBotDispatching(false);
      }
      return;
    }

    const apiSource: MeetingSource = isDemo ? "mic" : mode;
    if (!isDemo && browserSupported !== true) {
      setErrorMessage(
        "Live audio capture is not supported in this browser. Select Demo mode or open Chrome/Edge.",
      );
      return;
    }

    isStartingRef.current = true;
    isStoppingRef.current = false;
    setErrorMessage(null);
    setShowTryAgain(false);
    setSourceNotice(null);
    setPhase("starting");
    setConnectionState("connecting");
    setProviderName(null);
    providerNameRef.current = null;
    firstAudioSentAtRef.current = null;
    latencyTrackerRef.current = new RollingLatencyTracker(50);
    setLatencyStats(latencyTrackerRef.current.snapshot());
    setElapsedMs(0);
    setFinals([]);
    setPartial(null);
    setActiveSources({
      mic: !isDemo && (apiSource === "mic" || apiSource === "both"),
      tab: !isDemo && (apiSource === "tab" || apiSource === "both"),
    });
    reachedLiveRef.current = false;
    finalsCountRef.current = 0;

    let createdId: string | null = null;

    try {
      const res = await fetch(`${getApiBaseUrl()}/api/meetings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          consent: true,
          source: apiSource,
          language,
          notesLanguage,
          demo: isDemo,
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

      // In live mode, consent is recorded — now request mic/tab audio and resume AudioContext.
      // In Demo mode, nothing is recorded and no browser media APIs are called.
      if (!isDemo) {
        const capture = await startAudioCapture({
          source: apiSource,
          consented: true,
          onChunk: (pcm16Chunk) => {
            const activeWs = wsRef.current;
            if (activeWs && activeWs.readyState === WebSocket.OPEN) {
              if (firstAudioSentAtRef.current === null) {
                firstAudioSentAtRef.current = performance.now();
              }
              activeWs.send(pcm16Chunk);
            }
          },
          onSourceStatusChange: (status) => {
            setActiveSources({ mic: status.micActive, tab: status.tabActive });
            setSourceNotice(status.notice);
          },
          onAllSourcesEnded: (reason) => {
            void handleStopWithNotice(reason);
          },
        });
        captureRef.current = capture;
      }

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
          const provider = msg.provider ?? null;
          providerNameRef.current = provider;
          setProviderName(provider);
          return;
        }
        if (msg.type === "status") {
          setConnectionState(msg.state);
          if (msg.state === "live") {
            reachedLiveRef.current = true;
          } else if (msg.state === "reconnecting") {
            setPartial(null);
          } else if (msg.state === "done") {
            stopResolverRef.current?.();
          } else if (msg.state === "error") {
            void handleTerminalFailureOrDrop(
              msg.message ?? "Speech-to-text connection failed.",
              !reachedLiveRef.current,
            );
          }
          return;
        }
        if (msg.type === "partial" || msg.type === "final") {
          if (providerNameRef.current !== "mock" && firstAudioSentAtRef.current !== null) {
            const elapsedSinceFirstAudio = performance.now() - firstAudioSentAtRef.current;
            const lagMs = computeLagMs(elapsedSinceFirstAudio, msg.endMs);
            latencyTrackerRef.current.push(lagMs);
            setLatencyStats(latencyTrackerRef.current.snapshot());
          }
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
          void handleTerminalFailureOrDrop(
            "WebSocket connection error. Any saved transcript segments have been kept.",
            !reachedLiveRef.current,
          );
        }
      };

      ws.onclose = () => {
        if (stopResolverRef.current) {
          stopResolverRef.current();
          return;
        }
        if (!isStoppingRef.current) {
          void handleTerminalFailureOrDrop(
            "Connection closed unexpectedly. Any saved transcript segments have been kept.",
            !reachedLiveRef.current,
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
      const described = describeCaptureError(err, mode === "demo" ? "mic" : mode);
      setErrorMessage(described.message);
      setShowTryAgain(described.canRetry);
    }
  };

  const handleStopWithNotice = async (reason: string) => {
    setSourceNotice(reason);
    await handleStop();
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

  const handleLeaveBot = async () => {
    if (!meetingId || leavingBot) {
      return;
    }
    setLeavingBot(true);
    setErrorMessage(null);
    try {
      const res = await fetch(
        `${getApiBaseUrl()}/api/meetings/${encodeURIComponent(meetingId)}/bot/leave`,
        { method: "POST" },
      );
      if (!res.ok) {
        const raw = (await res.json().catch(() => null)) as { message?: string } | null;
        setErrorMessage(raw?.message ?? "Failed to remove Vinxa Bot.");
        return;
      }
      setBotStatus("call_ended");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to remove Vinxa Bot.");
    } finally {
      setLeavingBot(false);
    }
  };

  const isDemoMode = mode === "demo";
  const isBotMode = mode === "google_meet_bot";
  const activeLanguageOptions =
    isBotMode && !botSimulateDemo && botCapabilities
      ? botCapabilities.spokenLanguages
      : spokenOptions;
  const activeSourceLabel = isDemoMode
    ? "Simulated"
    : formatActiveSourceLabel(
        mode,
        phase === "recording" || phase === "stopping" ? activeSources : undefined,
      );
  const startDisabled =
    serverHealth !== "healthy" ||
    (!isDemoMode && !isBotMode && browserSupported !== true) ||
    (isBotMode &&
      (botDispatching || !botConsentChecked || parseSafeGoogleMeetUrl(meetUrl) === null));
  const isMockProvider = isDemoMode || providerName === "mock" || providerName === null;
  const latencyTone = latencyStats.p95Ms !== null ? getLatencyBadgeTone(latencyStats.p95Ms) : null;
  const latencyBadgeClass =
    latencyTone === "green"
      ? "bg-emerald-50 text-emerald-800 border-emerald-200"
      : latencyTone === "amber"
        ? "bg-amber-50 text-amber-800 border-amber-200"
        : latencyTone === "red"
          ? "bg-red-50 text-red-800 border-red-200"
          : "bg-slate-100 text-slate-700 border-slate-200";

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="mx-auto flex min-h-screen max-w-3xl flex-col px-4 py-8 sm:px-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link
          href="/dashboard"
          className="text-sm font-medium text-slate-600 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
        >
          &larr; Back to meetings
        </Link>
        {(phase === "recording" || phase === "starting" || phase === "stopping") && (
          <div
            role="status"
            aria-live="polite"
            className={`inline-flex items-center gap-2.5 rounded-full border px-3.5 py-1.5 text-sm font-medium ${
              isDemoMode
                ? "border-amber-300 bg-amber-50 text-amber-900"
                : "border-red-200 bg-red-50 text-red-800"
            }`}
          >
            <span
              className={`h-2.5 w-2.5 animate-pulse rounded-full motion-reduce:animate-none ${
                isDemoMode ? "bg-amber-600" : "bg-red-600"
              }`}
            />
            <span>{isDemoMode ? "Demo (simulated)" : "Recording"}</span>
            <span className={`text-xs ${isDemoMode ? "text-amber-800" : "text-red-700"}`}>
              &middot; {activeSourceLabel}
            </span>
            <span className={`font-mono text-xs ${isDemoMode ? "text-amber-800" : "text-red-700"}`}>
              {formatTimestampMmSs(elapsedMs)}
            </span>
          </div>
        )}
      </div>

      {phase === "setup" && (
        <section className="mt-6 rounded-xl border border-slate-200 bg-white p-5 shadow-xs sm:p-6">
          <h1 className="text-2xl font-semibold text-slate-900">New meeting recording</h1>
          <p className="mt-1 text-sm text-slate-600">
            Choose your audio source, confirm consent, and start live transcription.
          </p>

          {serverHealth === "unreachable" && (
            <div
              role="alert"
              className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-300 bg-red-50 p-3.5 text-sm text-red-900"
            >
              <div>
                <p className="font-semibold">Cannot reach the server</p>
                <p className="mt-0.5 text-xs text-red-800">
                  Make sure the Vinxa Live server is running. Retrying automatically every 5
                  seconds.
                </p>
              </div>
              <button
                type="button"
                onClick={handleRetryHealth}
                className="rounded-md bg-red-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700"
              >
                Retry
              </button>
            </div>
          )}

          {browserSupported === false && (
            <div
              role="status"
              className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3.5 text-sm text-amber-950"
            >
              Live audio capture requires <code>getUserMedia</code> and <code>AudioWorklet</code> in
              desktop Chrome or Edge. You can still use Demo mode below without a microphone.
            </div>
          )}

          {errorMessage && (
            <div
              role="alert"
              className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 p-3.5 text-sm text-red-800"
            >
              <span>{errorMessage}</span>
              {showTryAgain && (
                <button
                  type="button"
                  onClick={() => void handleConsentAndStart()}
                  className="rounded-md bg-red-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-800"
                >
                  Try again
                </button>
              )}
            </div>
          )}

          <fieldset className="mt-6">
            <legend className="text-sm font-semibold text-slate-900">Audio source</legend>
            <div className="mt-2 grid gap-3 sm:grid-cols-2">
              <label
                className={`flex items-center gap-2 rounded-lg border-2 px-3.5 py-3 text-sm font-medium ${
                  browserSupported === false
                    ? "cursor-not-allowed border-slate-200 bg-slate-100 text-slate-400"
                    : mode === "mic"
                      ? "cursor-pointer border-slate-900 bg-slate-50 text-slate-900"
                      : "cursor-pointer border-slate-200 bg-white text-slate-700"
                }`}
              >
                <input
                  type="radio"
                  name="capture-mode"
                  value="mic"
                  disabled={browserSupported === false}
                  checked={mode === "mic"}
                  onChange={() => setMode("mic")}
                />
                <span>Microphone</span>
              </label>

              <label
                className={`flex items-center gap-2 rounded-lg border-2 px-3.5 py-3 text-sm font-medium ${
                  browserSupported === false || displayMediaSupported === false
                    ? "cursor-not-allowed border-slate-200 bg-slate-100 text-slate-400"
                    : mode === "tab"
                      ? "cursor-pointer border-slate-900 bg-slate-50 text-slate-900"
                      : "cursor-pointer border-slate-200 bg-white text-slate-700"
                }`}
              >
                <input
                  type="radio"
                  name="capture-mode"
                  value="tab"
                  disabled={browserSupported === false || displayMediaSupported === false}
                  checked={mode === "tab"}
                  onChange={() => setMode("tab")}
                />
                <span>Browser tab</span>
              </label>

              <label
                className={`flex items-center gap-2 rounded-lg border-2 px-3.5 py-3 text-sm font-medium ${
                  browserSupported === false || displayMediaSupported === false
                    ? "cursor-not-allowed border-slate-200 bg-slate-100 text-slate-400"
                    : mode === "both"
                      ? "cursor-pointer border-slate-900 bg-slate-50 text-slate-900"
                      : "cursor-pointer border-slate-200 bg-white text-slate-700"
                }`}
              >
                <input
                  type="radio"
                  name="capture-mode"
                  value="both"
                  disabled={browserSupported === false || displayMediaSupported === false}
                  checked={mode === "both"}
                  onChange={() => setMode("both")}
                />
                <span>Both (Mic + Tab)</span>
              </label>

              <label
                className={`flex items-center justify-between gap-2 rounded-lg border-2 px-3.5 py-3 text-sm font-medium ${
                  mode === "google_meet_bot"
                    ? "cursor-pointer border-slate-900 bg-slate-50 text-slate-900"
                    : "cursor-pointer border-slate-200 bg-white text-slate-700"
                }`}
              >
                <span className="flex items-center gap-2">
                  <input
                    type="radio"
                    name="capture-mode"
                    value="google_meet_bot"
                    checked={mode === "google_meet_bot"}
                    onChange={() => setMode("google_meet_bot")}
                  />
                  <span>Google Meet Bot</span>
                </span>
                <span className="rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-semibold text-slate-700 uppercase">
                  {botCapabilities?.botProvider === "recall" ? "Recall" : "Mock"}
                </span>
              </label>
            </div>

            {isBotMode && (
              <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label
                    htmlFor="google-meet-url-input"
                    className="text-sm font-semibold text-slate-900"
                  >
                    Google Meet URL
                  </label>
                  <span className="rounded-full bg-slate-200 px-2.5 py-0.5 text-xs font-medium text-slate-800">
                    {botSimulateDemo || botCapabilities?.botProvider !== "recall"
                      ? "Simulated bot mode"
                      : botCapabilities.realtimeWebhooksEnabled
                        ? "Live webhook mode"
                        : "Post-meeting retrieval only (no live webhooks)"}
                  </span>
                </div>
                <input
                  id="google-meet-url-input"
                  type="url"
                  value={meetUrl}
                  onChange={(e) => setMeetUrl(e.target.value)}
                  placeholder="https://meet.google.com/abc-defg-hij"
                  className="mt-2 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
                />
                {meetUrl.trim().length > 0 && parseSafeGoogleMeetUrl(meetUrl) === null && (
                  <p className="mt-1 text-xs text-red-700">
                    Enter a valid Google Meet link like https://meet.google.com/abc-defg-hij.
                  </p>
                )}
                <label className="mt-3 flex cursor-pointer items-center gap-2 text-xs text-slate-700">
                  <input
                    type="checkbox"
                    checked={botSimulateDemo}
                    onChange={(e) => setBotSimulateDemo(e.target.checked)}
                  />
                  <span>
                    Simulate bot locally (3 named speakers + overlapping speech, no Recall API call)
                  </span>
                </label>
                {botCapabilities &&
                  botCapabilities.botProvider === "recall" &&
                  !botSimulateDemo &&
                  botCapabilities.activeRealBotsCount >= botCapabilities.maxActiveRealBots && (
                    <p className="mt-2 text-xs font-medium text-amber-900">
                      Active bot limit reached ({botCapabilities.activeRealBotsCount}/
                      {botCapabilities.maxActiveRealBots}). Wait for the active bot to finish or
                      remove it first.
                    </p>
                  )}
              </div>
            )}
            {mode === "both" && (
              <p className="mt-2 text-xs text-slate-600">
                Tip: Use headphones in Both mode to prevent tab audio from echoing into your
                microphone.
              </p>
            )}
            {(mode === "tab" || mode === "both") && (
              <p className="mt-1 text-xs text-slate-600">
                In the browser picker, select a <strong>Browser Tab</strong> and make sure{" "}
                <strong>Share tab audio</strong> is checked.
              </p>
            )}

            <div className="mt-4 border-t border-slate-200 pt-4">
              <p className="mb-2 text-xs font-semibold tracking-wide text-slate-600 uppercase">
                No-mic fallback
              </p>
              <label
                className={`flex cursor-pointer items-start gap-2.5 rounded-lg border-2 px-3.5 py-3 text-sm ${
                  mode === "demo"
                    ? "border-amber-600 bg-amber-50 text-amber-950"
                    : "border-dashed border-slate-300 bg-slate-50 text-slate-800 hover:border-slate-400"
                }`}
              >
                <input
                  type="radio"
                  name="capture-mode"
                  value="demo"
                  checked={mode === "demo"}
                  onChange={() => setMode("demo")}
                  className="mt-0.5"
                />
                <span>
                  <span className="block font-semibold">
                    Demo mode (simulated conversation, no microphone)
                  </span>
                  <span className="mt-0.5 block text-xs text-slate-600">
                    Plays a built-in simulated meeting transcript and mock notes without opening
                    your microphone or browser tab.
                  </span>
                </span>
              </label>
            </div>
          </fieldset>

          <fieldset className="mt-5">
            <legend className="text-sm font-semibold text-slate-900">Spoken language mode</legend>
            <div className="mt-2 grid gap-3 sm:grid-cols-3">
              {activeLanguageOptions.map((opt) => {
                const disabled = !opt.enabled || isDemoMode || (isBotMode && botSimulateDemo);
                const checked = language === opt.code;
                return (
                  <label
                    key={opt.code}
                    className={`flex flex-col gap-1 rounded-lg border-2 px-3.5 py-2.5 text-sm ${
                      disabled
                        ? "cursor-not-allowed border-slate-200 bg-slate-100 text-slate-500"
                        : checked
                          ? "cursor-pointer border-slate-900 bg-slate-50 text-slate-900"
                          : "cursor-pointer border-slate-200 bg-white text-slate-700"
                    }`}
                  >
                    <span className="flex items-center gap-2 font-medium">
                      <input
                        type="radio"
                        name="spoken-language"
                        value={opt.code}
                        disabled={disabled}
                        checked={checked}
                        onChange={() => setLanguage(opt.code)}
                      />
                      <span>{opt.label}</span>
                    </span>
                    {!opt.enabled && opt.reason && (
                      <span className="pl-5 text-xs text-red-700">{opt.reason}</span>
                    )}
                  </label>
                );
              })}
            </div>
            {(language === "hi" || language === "multi") && !isDemoMode && (
              <p className="mt-2 text-xs text-slate-600">{SPOKEN_LANGUAGE_META[language].note}</p>
            )}
            {isDemoMode && (
              <p className="mt-2 text-xs text-slate-600">
                Demo mode uses the built-in simulated fixture and is labeled{" "}
                <strong>Simulated</strong> regardless of spoken-language selection.
              </p>
            )}
          </fieldset>

          <div className="mt-5">
            <label
              htmlFor="notes-language-select"
              className="block text-sm font-semibold text-slate-900"
            >
              Notes language (optional)
            </label>
            <select
              id="notes-language-select"
              value={notesLanguage}
              onChange={(e) => setNotesLanguage(e.target.value as NotesLanguage)}
              className="mt-2 block w-full max-w-xs rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-900"
            >
              {NOTES_LANGUAGES.map((code) => (
                <option key={code} value={code}>
                  {NOTES_LANGUAGE_META[code].label}
                </option>
              ))}
            </select>
            {!isPdfNotesLanguageSupported(notesLanguage) && (
              <p className="mt-1.5 text-xs text-amber-800">
                PDF export is unavailable for {formatNotesLanguageLabel(notesLanguage)} notes
                (bundled fonts cover Latin and Devanagari scripts only). Markdown export and the web
                view work normally.
              </p>
            )}
          </div>

          <div className="mt-6 rounded-lg border border-slate-200 bg-slate-50 p-4">
            <h2 className="text-sm font-semibold text-slate-900">
              {isDemoMode ? "Demo playback confirmation" : "Recording consent"}
            </h2>
            <p className="mt-1 text-sm text-slate-700">
              {isDemoMode
                ? "Nothing is recorded from your microphone or browser tab. The conversation played below is simulated for demonstration."
                : getConsentCopy(mode)}
            </p>
            {isBotMode && (
              <label
                htmlFor="bot-consent-checkbox"
                className="mt-3 flex cursor-pointer items-start gap-2.5 text-sm text-slate-800"
              >
                <input
                  id="bot-consent-checkbox"
                  type="checkbox"
                  checked={botConsentChecked}
                  onChange={(e) => setBotConsentChecked(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  I confirm all participants are informed that <strong>Vinxa Bot</strong> will join
                  visibly, may wait for host admission, and audio/transcripts will be processed by
                  external providers.
                </span>
              </label>
            )}
            <button
              type="button"
              disabled={startDisabled}
              onClick={() => void handleConsentAndStart()}
              className="mt-4 inline-flex items-center justify-center rounded-lg bg-red-600 px-5 py-3 text-sm font-semibold text-white shadow-xs transition hover:bg-red-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isBotMode
                ? botDispatching
                  ? "Sending Vinxa Bot..."
                  : "Send Vinxa Bot"
                : isDemoMode
                  ? "Start simulated demo"
                  : "I understand and everyone present has agreed"}
            </button>
            {serverHealth === "checking" && (
              <p className="mt-2 text-xs text-slate-600">Checking server availability...</p>
            )}
          </div>
        </section>
      )}

      {phase === "bot_live" && meetingId && (
        <section className="mt-6 flex flex-1 flex-col rounded-xl border border-slate-200 bg-white p-5 shadow-xs sm:p-6">
          {(botSimulateDemo || botProviderActive === "mock") && (
            <div
              role="status"
              aria-live="polite"
              className="mb-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm font-semibold text-amber-950"
            >
              Simulated Vinxa Bot (offline mock), not a real Google Meet call
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
            <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-slate-600">
              <span className="rounded-md bg-slate-100 px-2.5 py-1 text-slate-800">
                {botSimulateDemo || botProviderActive === "mock"
                  ? "Simulated Bot"
                  : botRealtimeMode
                    ? "Live Real Bot"
                    : "Real Bot (Post-meeting retrieval)"}
              </span>
              <span className="rounded-md bg-slate-100 px-2.5 py-1 text-slate-800">
                Bot status: {botStatus ?? "queued"}
              </span>
              <span className="font-mono text-xs text-slate-500">
                {formatTimestampMmSs(elapsedMs)}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {botStatus !== "done" && botStatus !== "failed" && (
                <button
                  type="button"
                  disabled={leavingBot}
                  onClick={() => void handleLeaveBot()}
                  className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
                >
                  {leavingBot ? "Removing..." : "Remove Vinxa Bot"}
                </button>
              )}
              <Link
                href={`/meetings/${meetingId}`}
                className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50"
              >
                Open meeting report &rarr;
              </Link>
            </div>
          </div>

          {botStatus === "in_waiting_room" && (
            <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3.5 text-sm text-amber-950">
              <strong>Waiting for host admission:</strong> Ask the Google Meet host to admit{" "}
              <strong>Vinxa Bot</strong>.
            </div>
          )}

          {botStatus === "transcript_processing" && (
            <div className="mt-4 rounded-lg border border-blue-200 bg-blue-50 p-3.5 text-sm text-blue-950">
              Call ended — processing and reconciling authoritative final transcript before
              generating notes...
            </div>
          )}

          {botTranscriptStatus === "incomplete" && (
            <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3.5 text-sm text-amber-950">
              Final transcript artifact unavailable; preserved live segments are shown below.
            </div>
          )}

          {botStatus === "failed" && (
            <div className="mt-4 rounded-lg border border-red-200 bg-red-50 p-3.5 text-sm text-red-900">
              Vinxa Bot stopped with an error{botErrorCode ? ` (${botErrorCode})` : ""}.{" "}
              <Link href={`/meetings/${meetingId}`} className="underline">
                View details
              </Link>
            </div>
          )}

          {botParticipants.length > 0 && (
            <div className="mt-4">
              <p className="text-xs font-semibold text-slate-700">
                Participants ({botParticipants.length})
              </p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {botParticipants.map((p) => (
                  <span
                    key={p.id}
                    className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-xs text-slate-800"
                  >
                    {resolveSpeakerDisplayName(botSpeakerNames, p.speakerKey)}
                    {p.isHost ? " (Host)" : ""}
                  </span>
                ))}
              </div>
              <p className="mt-1 text-[11px] text-slate-500">
                Participant labels map from platform streams; accuracy is not 100% if multiple
                speakers share a microphone or room.
              </p>
            </div>
          )}

          <div className="mt-4 h-96 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 p-4">
            {finals.length === 0 && !partial ? (
              <p className="text-sm text-slate-500">
                {botStatus === "in_waiting_room" || botStatus === "joining"
                  ? "Waiting for Vinxa Bot to enter the meeting and receive speech..."
                  : !botRealtimeMode && botProviderActive === "recall" && !botSimulateDemo
                    ? "Post-meeting retrieval mode: transcript will appear after the call finishes and reconciles."
                    : "Waiting for spoken transcript..."}
              </p>
            ) : (
              <div className="space-y-3">
                {finals.map((line) => (
                  <div key={line.id} className="text-sm leading-relaxed text-slate-900">
                    <span className="mr-2 font-mono text-xs text-slate-500">
                      [{formatTimestampMmSs(line.startMs)}]
                    </span>
                    <span className="mr-2 font-semibold text-slate-800">
                      {resolveSpeakerDisplayName(botSpeakerNames, line.speaker)}:
                    </span>
                    <span>{line.text}</span>
                  </div>
                ))}
                {partial && (
                  <div className="flex flex-wrap items-baseline gap-2 rounded-md border border-amber-200 bg-amber-50/70 px-2.5 py-1.5 text-sm text-slate-700 italic">
                    <span className="font-mono text-xs text-slate-500 not-italic">
                      [{formatTimestampMmSs(partial.startMs)}]
                    </span>
                    <span className="font-semibold text-slate-700 not-italic">
                      {partial.speaker}:
                    </span>
                    <span>{partial.text}</span>
                  </div>
                )}
              </div>
            )}
          </div>
          {botMediaDeletionStatus === "deleted" && (
            <p className="mt-2 text-xs text-emerald-700">
              Provider-hosted recording media deleted after transcript retrieval.
            </p>
          )}
        </section>
      )}

      {(phase === "starting" ||
        phase === "recording" ||
        phase === "stopping" ||
        phase === "ended_with_error") && (
        <section className="mt-6 flex flex-1 flex-col rounded-xl border border-slate-200 bg-white p-5 shadow-xs sm:p-6">
          {isDemoMode && (
            <div
              role="status"
              aria-live="polite"
              className="mb-4 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm font-semibold text-amber-950"
            >
              Demo (simulated), not your voice
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4">
            <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-slate-600">
              <span className="rounded-md bg-slate-100 px-2.5 py-1 text-slate-800">
                Source: {activeSourceLabel}
              </span>
              <span className="rounded-md bg-slate-100 px-2.5 py-1 text-slate-800">
                Status: {connectionState}
              </span>
              {isMockProvider ? (
                <span className="rounded-md border border-slate-200 bg-slate-100 px-2.5 py-1 text-slate-700">
                  Latency: n/a (mock)
                </span>
              ) : (
                <span
                  className={`rounded-md border px-2.5 py-1 ${latencyBadgeClass}`}
                  title={
                    latencyStats.p95Ms !== null
                      ? `p95 lag: ${Math.round(latencyStats.p95Ms)} ms (target < 2000 ms)`
                      : "Waiting for first transcript timing sample"
                  }
                >
                  {latencyStats.p50Ms !== null
                    ? `Latency: ${Math.round(latencyStats.p50Ms)} ms`
                    : "Latency: measuring..."}
                </span>
              )}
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

          {connectionState === "reconnecting" && (
            <div
              role="status"
              aria-live="polite"
              className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3.5 text-sm font-medium text-amber-950"
            >
              Reconnecting... Buffering audio locally while restoring transcription.
            </div>
          )}

          {sourceNotice && (
            <div
              role="status"
              className="mt-4 rounded-lg border border-blue-200 bg-blue-50 p-3.5 text-sm text-blue-950"
            >
              {sourceNotice}
            </div>
          )}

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
                  {finals.map((line) => {
                    const lineParts = formatTranscriptLineParts({
                      startMs: line.startMs,
                      speaker: line.speaker,
                      text: line.text,
                    });
                    return (
                      <div key={line.id} className="text-sm leading-relaxed text-slate-900">
                        <span className="mr-2 font-mono text-xs text-slate-500">
                          {lineParts.timestamp}
                        </span>
                        <span className="mr-2 font-semibold text-slate-800">
                          {lineParts.speaker}:
                        </span>
                        <span>{lineParts.text}</span>
                      </div>
                    );
                  })}
                  {partial &&
                    (() => {
                      const liveParts = formatTranscriptLineParts({
                        startMs: partial.startMs,
                        speaker: partial.speaker,
                        text: partial.text,
                        isPartial: true,
                      });
                      return (
                        <div className="flex flex-wrap items-baseline gap-2 rounded-md border border-amber-200 bg-amber-50/70 px-2.5 py-1.5 text-sm leading-relaxed text-slate-700 italic">
                          <span className="inline-flex items-center gap-1 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-amber-900 uppercase not-italic">
                            <span
                              className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-600"
                              aria-hidden="true"
                            />
                            Live
                          </span>
                          <span className="font-mono text-xs text-slate-500 not-italic">
                            {liveParts.timestamp}
                          </span>
                          <span className="font-semibold text-slate-700 not-italic">
                            {liveParts.speaker}:
                          </span>
                          <span>{liveParts.text}</span>
                        </div>
                      );
                    })()}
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
