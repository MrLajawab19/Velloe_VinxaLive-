import crypto from "node:crypto";
import {
  ClientWsMessageSchema,
  MeetingIdParamsSchema,
  type ServerWsMessage,
  type SttResult,
  UNKNOWN_PARTIAL_SPEAKER_LABEL,
} from "@vinxa/shared";
import type { FastifyInstance } from "fastify";
import type { MeetingRepository } from "../db/repository.js";
import type { ServerEnv } from "../env.js";
import type { NotesJobManager } from "../notes/pipeline.js";
import type { SpeakerRefinementClient } from "../providers/deepgram-refinement.js";
import { isTerminalSttError, scrubSttSecrets } from "../providers/deepgram-stt.js";
import type { ResolveProvidersFn } from "../providers/factory.js";
import { ResilientSttSession } from "../providers/resilient-stt.js";
import type { SttSession } from "../providers/stt.js";
import { sendApiError } from "../routes/meetings.js";
import type {
  GlobalRefinementBufferTracker,
  SessionAudioBuffer,
  SpeakerRefinementManager,
} from "../stt/refinement.js";

const MAX_AUDIO_FRAME_BYTES = 64 * 1024;
const WS_READY_STATE_OPEN = 1;

/**
 * Normalizes provider speaker IDs to "Speaker 1", "Speaker 2", ... in order of first appearance.
 */
export class SpeakerNormalizer {
  private readonly map = new Map<string, string>();
  private nextIndex = 1;

  normalize(rawSpeaker?: string): string {
    const key = rawSpeaker?.trim();
    if (!key) {
      return "Speaker 1";
    }
    const existing = this.map.get(key);
    if (existing) {
      return existing;
    }
    const label = `Speaker ${this.nextIndex++}`;
    this.map.set(key, label);
    return label;
  }
}

function rawDataToBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data as Buffer[]);
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data);
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return Buffer.from(String(data), "utf-8");
}

function sendWs(
  socket: { readyState: number; send(data: string): void },
  message: ServerWsMessage,
): void {
  if (socket.readyState === WS_READY_STATE_OPEN) {
    socket.send(JSON.stringify(message));
  }
}

export interface StreamRouteOptions {
  env: ServerEnv;
  resolveProviders: ResolveProvidersFn;
  notesManager: NotesJobManager;
  refinementManager?: SpeakerRefinementManager;
  bufferTracker?: GlobalRefinementBufferTracker;
  getRefinementClient?: (meeting: { isDemo: boolean }) => SpeakerRefinementClient | null;
  sttBackoffMs?: readonly number[];
  sttMaxBufferBytes?: number;
  maxRecordingMs?: number;
}

export interface StreamRouteHandle {
  isStreamActive: (meetingId: string) => boolean;
}

/**
 * Registers the live meeting transcription WebSocket route at /ws/meetings/:id/stream.
 */
export function registerMeetingStreamRoute(
  app: FastifyInstance,
  repo: MeetingRepository,
  options: StreamRouteOptions,
): StreamRouteHandle {
  const activeStreams = new Set<string>();
  const pendingFinalizations = new Set<Promise<void>>();

  app.addHook("onClose", async () => {
    await Promise.allSettled(Array.from(pendingFinalizations));
  });

  app.get(
    "/ws/meetings/:id/stream",
    {
      websocket: true,
      preValidation: async (request, reply) => {
        const origin = request.headers.origin;
        if (origin !== undefined && origin !== options.env.WEB_ORIGIN) {
          return sendApiError(reply, 403, "forbidden_origin", "WebSocket origin not allowed");
        }

        const params = MeetingIdParamsSchema.safeParse(request.params);
        if (!params.success) {
          return sendApiError(reply, 400, "validation_error", "Invalid meeting id");
        }

        const meetingId = params.data.id;
        const meeting = repo.getMeeting(meetingId);
        if (!meeting) {
          return sendApiError(reply, 404, "not_found", "Meeting not found");
        }
        if (meeting.source === "google_meet_bot") {
          return sendApiError(
            reply,
            409,
            "invalid_state",
            "Meeting-bot recordings are transcribed via the bot provider and cannot use the browser audio stream.",
          );
        }
        if (meeting.status !== "recording") {
          return sendApiError(
            reply,
            409,
            "invalid_state",
            `Meeting is in "${meeting.status}" status and cannot stream`,
          );
        }
        if (activeStreams.has(meetingId)) {
          return sendApiError(
            reply,
            409,
            "stream_active",
            "Another stream is already active for this meeting",
          );
        }
      },
    },
    (socket, request) => {
      const params = MeetingIdParamsSchema.safeParse(request.params);
      if (!params.success) {
        socket.close(1008, "Invalid meeting id");
        return;
      }

      const meetingId = params.data.id;
      if (activeStreams.has(meetingId)) {
        socket.close(1008, "Stream already active");
        return;
      }

      activeStreams.add(meetingId);

      const existing = repo.getMeeting(meetingId);
      if (!existing || existing.status !== "recording" || existing.source === "google_meet_bot") {
        activeStreams.delete(meetingId);
        socket.close(1008, "Meeting not recording");
        return;
      }

      const normalizer = new SpeakerNormalizer();
      let started = false;
      let starting = false;
      let startedWithNonMockStt = false;
      let session: SttSession | null = null;
      let sessionAudioBuffer: SessionAudioBuffer | null = null;
      let transferredToRefinement = false;
      let segmentIdx = existing.segments.length;
      let currentTurnId = crypto.randomUUID();
      let lastKnownSpeaker: string | undefined;
      const distinctProviderSpeakers = new Set<string>();
      const segmentsPerSpeaker = new Map<string, number>();
      let finalizePromise: Promise<void> | null = null;
      let maxRecordingTimer: NodeJS.Timeout | null = null;

      app.log.info({ meetingId, event: "ws_connected" }, "Meeting stream connected");

      const clearMaxRecordingTimer = () => {
        if (maxRecordingTimer) {
          clearTimeout(maxRecordingTimer);
          maxRecordingTimer = null;
        }
      };

      const finalize = async (reason: "stop" | "close" | "error"): Promise<void> => {
        if (finalizePromise) {
          return finalizePromise;
        }

        finalizePromise = (async () => {
          clearMaxRecordingTimer();
          try {
            repo.setStatus(meetingId, "finalizing");
            app.log.info({ meetingId, state: "finalizing", reason }, "Finalizing meeting stream");

            if (session) {
              const activeSession = session;
              session = null;
              await activeSession.close();
            }

            const endedAt = new Date().toISOString();
            const latest = repo.getMeeting(meetingId);
            const startedMs = latest ? Date.parse(latest.startedAt) : Date.now();
            const durationMs = Number.isFinite(startedMs)
              ? Math.max(0, Date.parse(endedAt) - startedMs)
              : 0;
            const hasSegments = (latest?.segments.length ?? 0) > 0;
            const hasCustomSpeakerNames = Object.keys(latest?.speakerNames ?? {}).length > 0;
            const refinementClient = latest
              ? (options.getRefinementClient?.(latest) ?? null)
              : null;
            const canRefine =
              hasSegments &&
              latest !== null &&
              !latest.isDemo &&
              options.env.SPEAKER_REFINEMENT !== "off" &&
              startedWithNonMockStt &&
              !hasCustomSpeakerNames &&
              Boolean(refinementClient?.supportsRefinement) &&
              Boolean(options.refinementManager) &&
              sessionAudioBuffer !== null &&
              !sessionAudioBuffer.exceeded &&
              sessionAudioBuffer.totalBytes > 0;

            if (!hasSegments) {
              sessionAudioBuffer?.release();
              repo.finalizeMeeting(meetingId, {
                endedAt,
                durationMs,
                status: "done",
                speakerRefinement: "skipped",
              });
              app.log.info(
                {
                  meetingId,
                  state: "done",
                  durationMs,
                  segments: 0,
                  distinctProviderSpeakerCount: distinctProviderSpeakers.size,
                  segmentsPerSpeaker: Object.fromEntries(segmentsPerSpeaker),
                },
                "Meeting stream finalized without speech",
              );
            } else if (canRefine) {
              const ownedAudio = sessionAudioBuffer!.takeOwnership();
              if (ownedAudio) {
                repo.finalizeMeeting(meetingId, {
                  endedAt,
                  durationMs,
                  status: "finalizing",
                  speakerRefinement: "pending",
                });
                repo.indexMeeting(meetingId);
                transferredToRefinement = true;
                options.refinementManager!.enqueue(meetingId, ownedAudio);
                app.log.info(
                  {
                    meetingId,
                    state: "finalizing",
                    speakerRefinement: "pending",
                    durationMs,
                    segments: latest?.segments.length,
                    distinctProviderSpeakerCount: distinctProviderSpeakers.size,
                    segmentsPerSpeaker: Object.fromEntries(segmentsPerSpeaker),
                  },
                  "Transcript saved; speaker refinement queued",
                );
              } else {
                repo.finalizeMeeting(meetingId, {
                  endedAt,
                  durationMs,
                  status: "finalizing",
                  speakerRefinement: "skipped",
                });
                repo.indexMeeting(meetingId);
                options.notesManager.enqueue(meetingId);
                app.log.info(
                  {
                    meetingId,
                    state: "finalizing",
                    speakerRefinement: "skipped",
                    durationMs,
                    segments: latest?.segments.length,
                    distinctProviderSpeakerCount: distinctProviderSpeakers.size,
                    segmentsPerSpeaker: Object.fromEntries(segmentsPerSpeaker),
                  },
                  "Transcript saved; notes generation queued",
                );
              }
            } else {
              sessionAudioBuffer?.release();
              repo.finalizeMeeting(meetingId, {
                endedAt,
                durationMs,
                status: "finalizing",
                speakerRefinement: "skipped",
              });
              repo.indexMeeting(meetingId);
              options.notesManager.enqueue(meetingId);
              app.log.info(
                {
                  meetingId,
                  state: "finalizing",
                  speakerRefinement: "skipped",
                  durationMs,
                  segments: latest?.segments.length,
                  distinctProviderSpeakerCount: distinctProviderSpeakers.size,
                  segmentsPerSpeaker: Object.fromEntries(segmentsPerSpeaker),
                },
                "Transcript saved; notes generation queued",
              );
            }

            if (reason === "stop" && socket.readyState === WS_READY_STATE_OPEN) {
              sendWs(socket, { type: "status", state: "done" });
              socket.close(1000, "Recording stopped");
            }
          } finally {
            if (!transferredToRefinement) {
              sessionAudioBuffer?.release();
            }
            activeStreams.delete(meetingId);
          }
        })();

        pendingFinalizations.add(finalizePromise);
        void finalizePromise.finally(() => {
          pendingFinalizations.delete(finalizePromise!);
        });

        return finalizePromise;
      };

      const attachSessionListeners = (sttSession: ResilientSttSession): void => {
        sttSession.on("partial", (result: SttResult) => {
          if (finalizePromise) {
            return;
          }
          const rawSpeaker = result.speaker?.trim();
          const speaker = rawSpeaker
            ? normalizer.normalize(rawSpeaker)
            : (lastKnownSpeaker ?? UNKNOWN_PARTIAL_SPEAKER_LABEL);
          if (rawSpeaker) {
            lastKnownSpeaker = speaker;
          }
          sendWs(socket, {
            type: "partial",
            id: currentTurnId,
            speaker,
            text: result.text,
            startMs: result.startMs,
            endMs: result.endMs,
          });
        });

        sttSession.on("final", (result: SttResult) => {
          const rawSpeaker = result.speaker?.trim();
          if (rawSpeaker) {
            distinctProviderSpeakers.add(rawSpeaker);
          }
          const speaker = normalizer.normalize(result.speaker);
          lastKnownSpeaker = speaker;
          segmentsPerSpeaker.set(speaker, (segmentsPerSpeaker.get(speaker) ?? 0) + 1);
          const saved = repo.insertSegment({
            meetingId,
            idx: segmentIdx++,
            speaker,
            startMs: result.startMs,
            endMs: result.endMs,
            text: result.text,
          });
          currentTurnId = crypto.randomUUID();
          if (socket.readyState === WS_READY_STATE_OPEN) {
            sendWs(socket, {
              type: "final",
              id: saved.id,
              speaker: saved.speaker,
              text: saved.text,
              startMs: saved.startMs,
              endMs: saved.endMs,
            });
          }
        });

        sttSession.on("reconnecting", ({ attempt }) => {
          // Discard any in-flight partial from the dead session so the next turn gets a fresh ID.
          currentTurnId = crypto.randomUUID();
          app.log.warn({ meetingId, state: "reconnecting", attempt }, "STT reconnecting");
          sendWs(socket, {
            type: "status",
            state: "reconnecting",
            message: `Reconnecting to speech service (attempt ${attempt}/5)...`,
          });
        });

        sttSession.on("reconnected", () => {
          app.log.info({ meetingId, state: "live" }, "STT reconnected");
          sendWs(socket, { type: "status", state: "live" });
        });

        sttSession.on("error", (err: Error) => {
          const safeMsg = isTerminalSttError(err)
            ? "Speech service rejected the API key"
            : scrubSttSecrets(err.message || "Speech recognition error", options.env.STT_API_KEY);
          app.log.error({ meetingId, errorClass: err.name, error: safeMsg }, "STT session error");
          sendWs(socket, {
            type: "status",
            state: "error",
            message: safeMsg,
          });
          if (socket.readyState === WS_READY_STATE_OPEN) {
            socket.close(1011, "STT connection failed");
          }
          void finalize("error");
        });

        sttSession.on("close", () => {
          if (session === sttSession) {
            session = null;
          }
        });
      };

      // Attach socket listeners synchronously so no initial messages or errors are lost.
      socket.on("error", (err: Error) => {
        app.log.error({ meetingId, error: err.message }, "WebSocket transport error");
        void finalize("error");
      });

      socket.on("close", () => {
        app.log.info({ meetingId, event: "ws_closed" }, "Meeting stream disconnected");
        void finalize("close");
      });

      socket.on("message", async (rawData: unknown, isBinary: boolean) => {
        if (finalizePromise) {
          return;
        }

        if (isBinary) {
          const chunk = rawDataToBuffer(rawData);
          if (chunk.byteLength > MAX_AUDIO_FRAME_BYTES) {
            app.log.warn(
              { meetingId, byteLength: chunk.byteLength },
              "Rejected oversized binary audio frame",
            );
            sendWs(socket, {
              type: "status",
              state: "error",
              message: "Audio frame exceeds 64 KB limit",
            });
            socket.close(1009, "Audio frame exceeds 64 KB limit");
            void finalize("error");
            return;
          }

          if (!started || !session) {
            return;
          }

          app.log.debug({ meetingId, byteLength: chunk.byteLength }, "Forwarded audio chunk");
          sessionAudioBuffer?.push(chunk);
          session.sendAudio(chunk);
          return;
        }

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawDataToBuffer(rawData).toString("utf-8"));
        } catch {
          sendWs(socket, {
            type: "status",
            state: "error",
            message: "Invalid JSON message",
          });
          return;
        }

        const parsedMsg = ClientWsMessageSchema.safeParse(parsedJson);
        if (!parsedMsg.success) {
          sendWs(socket, {
            type: "status",
            state: "error",
            message: "Invalid WebSocket message format",
          });
          return;
        }

        const msg = parsedMsg.data;
        if (msg.type === "start") {
          if (started || starting) {
            sendWs(socket, {
              type: "status",
              state: "error",
              message: "Stream already started",
            });
            return;
          }

          starting = true;
          sendWs(socket, { type: "status", state: "connecting" });
          app.log.info({ meetingId, state: "connecting", language: msg.language }, "Starting STT");

          try {
            const sttProvider = options.resolveProviders(existing).stt();
            startedWithNonMockStt = sttProvider.name !== "mock";
            const refinementClient = options.getRefinementClient?.(existing) ?? null;
            if (
              options.bufferTracker &&
              options.refinementManager &&
              !existing.isDemo &&
              options.env.SPEAKER_REFINEMENT !== "off" &&
              startedWithNonMockStt &&
              refinementClient?.supportsRefinement
            ) {
              sessionAudioBuffer = options.bufferTracker.createSessionBuffer();
            }
            const resilient = new ResilientSttSession(sttProvider, {
              language: msg.language,
              ...(options.sttBackoffMs ? { backoffMs: options.sttBackoffMs } : {}),
              ...(options.sttMaxBufferBytes ? { maxBufferBytes: options.sttMaxBufferBytes } : {}),
            });
            attachSessionListeners(resilient);
            await resilient.start();

            if (finalizePromise || socket.readyState !== WS_READY_STATE_OPEN) {
              sessionAudioBuffer?.release();
              await resilient.close();
              return;
            }

            session = resilient;
            started = true;
            starting = false;

            sendWs(socket, { type: "ready", provider: sttProvider.name });
            sendWs(socket, { type: "status", state: "live" });
            app.log.info({ meetingId, state: "live", provider: sttProvider.name }, "Stream live");

            const capMs = options.maxRecordingMs ?? options.env.MAX_RECORDING_MINUTES * 60 * 1000;
            maxRecordingTimer = setTimeout(() => {
              maxRecordingTimer = null;
              if (finalizePromise) {
                return;
              }
              app.log.info(
                { meetingId, maxRecordingMs: capMs },
                "Maximum recording length reached",
              );
              sendWs(socket, {
                type: "status",
                state: "finalizing",
                message: "Maximum recording length reached",
              });
              void finalize("stop");
            }, capMs);
            if (typeof maxRecordingTimer.unref === "function") {
              maxRecordingTimer.unref();
            }
          } catch (err) {
            starting = false;
            const message = isTerminalSttError(err)
              ? "Speech service rejected the API key"
              : scrubSttSecrets(
                  err instanceof Error ? err.message : "Failed to initialize speech-to-text",
                  options.env.STT_API_KEY,
                );
            app.log.error(
              {
                meetingId,
                errorClass: err instanceof Error ? err.name : "Error",
                error: message,
              },
              "Failed to start STT session",
            );
            sendWs(socket, { type: "status", state: "error", message });
            if (socket.readyState === WS_READY_STATE_OPEN) {
              socket.close(1011, "STT initialization failed");
            }
            await finalize("error");
          }
          return;
        }

        if (msg.type === "stop") {
          await finalize("stop");
        }
      });
    },
  );

  return {
    isStreamActive: (meetingId: string) => activeStreams.has(meetingId),
  };
}
