import type { Writable } from "node:stream";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import type { BotCapabilitiesResponse, HealthResponse, SpokenLanguage } from "@vinxa/shared";
import type Database from "better-sqlite3";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest } from "fastify";
import { BotLifecycleManager } from "./bot/manager.js";
import { MockBotProvider } from "./bot/mock-bot.js";
import { getBotLanguageCapabilities, type MeetingBotProvider } from "./bot/types.js";
import { openDatabase } from "./db/connection.js";
import { createMeetingRepository } from "./db/repository.js";
import type { ServerEnv } from "./env.js";
import { NotesJobManager } from "./notes/pipeline.js";
import type { SpeakerRefinementClient } from "./providers/deepgram-refinement.js";
import type { EmbeddingProvider } from "./providers/embedding.js";
import {
  createEmbeddingProvider,
  createRealBotProvider,
  createResolveProviders,
  createSpeakerRefinementClient,
  type ResolveProvidersFn,
} from "./providers/factory.js";
import type { LlmProvider } from "./providers/llm.js";
import type { SttProvider } from "./providers/stt.js";
import { RagIndexManager } from "./rag/indexer.js";
import { registerAskRoutes } from "./routes/ask.js";
import { registerMeetingRoutes, sendApiError } from "./routes/meetings.js";
import {
  GlobalRefinementBufferTracker,
  REFINEMENT_BYTES_PER_SECOND,
  SpeakerRefinementManager,
} from "./stt/refinement.js";
import { TranslationJobManager } from "./translation/pipeline.js";
import { registerMeetingStreamRoute } from "./ws/stream.js";

export interface BuildAppOptions {
  db?: Database.Database;
  loggerStream?: Writable;
  resolveProviders?: ResolveProvidersFn;
  createSttProvider?: (env: ServerEnv) => SttProvider;
  createLlmProvider?: (env: ServerEnv) => LlmProvider;
  createEmbeddingProvider?: (env: ServerEnv) => EmbeddingProvider;
  createRefinementClient?: (env: ServerEnv) => SpeakerRefinementClient | null;
  createBotProvider?: (env: ServerEnv) => MeetingBotProvider | null;
  mockBotProvider?: MockBotProvider;
  botManager?: BotLifecycleManager;
  mockStepDelayMs?: number;
  botPollIntervalMs?: number;
  botRateLimitMax?: number;
  botNow?: () => number;
  botMaxReconcileRetries?: number;
  botReconcileRetryDelayMs?: number;
  startBotPolling?: boolean;
  notesManager?: NotesJobManager;
  refinementManager?: SpeakerRefinementManager;
  translationManager?: TranslationJobManager;
  ragIndexManager?: RagIndexManager;
  runStartupNotes?: boolean;
  notesAttemptTimeoutMs?: number;
  notesMaxConcurrency?: number;
  translationAttemptTimeoutMs?: number;
  translationMaxConcurrency?: number;
  translationMaxBatchChars?: number;
  translateNow?: () => number;
  translateRateLimitMax?: number;
  refinementAttemptTimeoutMs?: number;
  refinementMaxConcurrency?: number;
  maxRefinementSessionBytes?: number;
  maxRefinementTotalBytes?: number;
  disabledSpokenLanguages?: Partial<Record<SpokenLanguage, string>>;
  sttBackoffMs?: readonly number[];
  sttMaxBufferBytes?: number;
  maxRecordingMs?: number;
  askNow?: () => number;
  askRateLimitMax?: number;
  askAttemptTimeoutMs?: number;
}

const appBotManagers = new WeakMap<FastifyInstance, BotLifecycleManager>();

/**
 * Returns the BotLifecycleManager bound to a Fastify app instance created by buildApp.
 */
export function getAppBotManager(app: FastifyInstance): BotLifecycleManager | undefined {
  return appBotManagers.get(app);
}

/**
 * Masks share tokens in logged request URLs so tokens never appear in server logs.
 */
export function redactShareTokenUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) {
    return rawUrl;
  }
  return rawUrl.replace(/^(\/api\/shared\/)[^/?#]+/, "$1[REDACTED]");
}

/**
 * Builds and configures the Fastify server instance, SQLite connection, notes queue, and routes.
 */
export async function buildApp(
  env: ServerEnv,
  options: BuildAppOptions = {},
): Promise<FastifyInstance> {
  const ownsDb = !options.db;
  const db = options.db ?? openDatabase(env.DATABASE_PATH);
  const repo = createMeetingRepository(db, { audioDir: env.AUDIO_DIR });
  const recovery = repo.recoverStaleMeetings();

  const app = Fastify({
    logger: {
      level: "info",
      ...(options.loggerStream ? { stream: options.loggerStream } : {}),
      redact: {
        paths: ["req.headers.authorization", "req.headers.cookie", "*.shareToken", "*.token"],
        censor: "[REDACTED]",
      },
      serializers: {
        req(request: FastifyRequest) {
          return {
            method: request.method,
            url: redactShareTokenUrl(request.url),
            host: request.headers.host,
            remoteAddress: request.ip,
          };
        },
      },
    },
  });

  const resolveProviders =
    options.resolveProviders ??
    createResolveProviders(env, {
      createSttProvider: options.createSttProvider,
      createLlmProvider: options.createLlmProvider,
    });
  const embeddingProvider = options.createEmbeddingProvider
    ? options.createEmbeddingProvider(env)
    : createEmbeddingProvider(env);
  const ragIndexManager =
    options.ragIndexManager ??
    new RagIndexManager({
      repo,
      getEmbeddingProvider: () => embeddingProvider,
      isDbOpen: () => db.open,
      logger: app.log,
    });
  const translationManager =
    options.translationManager ??
    new TranslationJobManager({
      repo,
      getLlmProvider: (meeting) => resolveProviders(meeting).llm(),
      ragIndexManager,
      isDbOpen: () => db.open,
      logger: app.log,
      attemptTimeoutMs: options.translationAttemptTimeoutMs,
      maxConcurrency: options.translationMaxConcurrency,
      maxBatchChars: options.translationMaxBatchChars,
    });

  const notesManager =
    options.notesManager ??
    new NotesJobManager({
      repo,
      getLlmProvider: (meeting) => resolveProviders(meeting).llm(),
      translationManager,
      ragIndexManager,
      isDbOpen: () => db.open,
      logger: app.log,
      attemptTimeoutMs: options.notesAttemptTimeoutMs,
      maxConcurrency: options.notesMaxConcurrency,
    });

  const realBotProvider = options.createBotProvider
    ? options.createBotProvider(env)
    : createRealBotProvider(env);
  const realtimeWebhookUrl = env.PUBLIC_WEBHOOK_URL.trim()
    ? `${env.PUBLIC_WEBHOOK_URL.replace(/\/+$/, "")}/api/webhooks/recall`
    : null;

  const botManager =
    options.botManager ??
    new BotLifecycleManager({
      repo,
      notesManager,
      getRealBotProvider: () => realBotProvider,
      mockBotProvider: options.mockBotProvider,
      isDbOpen: () => db.open,
      logger: app.log,
      botName: env.BOT_NAME,
      realtimeWebhookUrl,
      waitingRoomTimeoutSec: env.BOT_WAITING_ROOM_TIMEOUT_SEC,
      nooneJoinedTimeoutSec: env.BOT_NOONE_JOINED_TIMEOUT_SEC,
      inactivityTimeoutSec: env.BOT_INACTIVITY_TIMEOUT_SEC,
      autoDeleteMedia: env.BOT_AUTO_DELETE_MEDIA,
      maxRecordingMs: options.maxRecordingMs ?? env.MAX_RECORDING_MINUTES * 60 * 1000,
      pollIntervalMs: options.botPollIntervalMs,
      mockStepDelayMs: options.mockStepDelayMs,
      maxReconcileRetries: options.botMaxReconcileRetries,
      reconcileRetryDelayMs: options.botReconcileRetryDelayMs,
    });
  appBotManagers.set(app, botManager);

  const getBotCapabilities = (): BotCapabilitiesResponse =>
    getBotLanguageCapabilities({
      botProvider: realBotProvider ? "recall" : "mock",
      recallTranscriptionProvider: env.RECALL_TRANSCRIPTION_PROVIDER,
      realtimeWebhooksEnabled: Boolean(realtimeWebhookUrl),
      activeRealBotsCount: repo.countActiveRealBots(),
    });

  const getRefinementClient = (meeting: { isDemo: boolean }): SpeakerRefinementClient | null => {
    if (meeting.isDemo || env.SPEAKER_REFINEMENT === "off") {
      return null;
    }
    if (options.createRefinementClient) {
      return options.createRefinementClient(env);
    }
    return createSpeakerRefinementClient(env);
  };

  const maxRefinementSessionBytes =
    options.maxRefinementSessionBytes ??
    env.SPEAKER_REFINEMENT_MAX_MINUTES * 60 * REFINEMENT_BYTES_PER_SECOND;
  const maxRefinementTotalBytes =
    options.maxRefinementTotalBytes ?? env.SPEAKER_REFINEMENT_MAX_TOTAL_MB * 1024 * 1024;
  const refinementBufferTracker = new GlobalRefinementBufferTracker(
    maxRefinementSessionBytes,
    maxRefinementTotalBytes,
  );
  const refinementManager =
    options.refinementManager ??
    new SpeakerRefinementManager({
      repo,
      getRefinementClient,
      notesManager,
      isDbOpen: () => db.open,
      logger: app.log,
      attemptTimeoutMs: options.refinementAttemptTimeoutMs,
      maxConcurrency: options.refinementMaxConcurrency,
    });

  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_req, body, done) => {
      if (typeof body === "string" && body.trim() === "") {
        done(null, undefined);
        return;
      }
      const err = new Error("Unsupported Media Type: send application/json") as FastifyError;
      err.statusCode = 415;
      done(err, undefined);
    },
  );

  app.setErrorHandler((err: FastifyError, _request, reply) => {
    const statusCode = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    const errorCode = statusCode >= 500 ? "internal_error" : "bad_request";
    const message = statusCode >= 500 ? "Internal server error" : err.message;
    return sendApiError(reply, statusCode, errorCode, message);
  });

  app.setNotFoundHandler((_request, reply) => {
    return sendApiError(reply, 404, "not_found", "Route not found");
  });

  await app.register(cors, {
    origin: [env.WEB_ORIGIN],
    methods: ["GET", "HEAD", "POST", "PATCH", "DELETE", "OPTIONS"],
    exposedHeaders: ["Content-Disposition"],
  });

  await app.register(websocket);

  if (recovery.recoveredCount > 0 || recovery.activeBotMeetingIds.length > 0) {
    app.log.info(
      {
        recoveredCount: recovery.recoveredCount,
        queuedNotes: recovery.notesPendingIds.length,
        activeBotMeetings: recovery.activeBotMeetingIds.length,
      },
      "Recovered stale meetings from previous server run",
    );
  }

  if (options.runStartupNotes ?? true) {
    for (const meetingId of recovery.notesPendingIds) {
      notesManager.enqueue(meetingId);
    }
    if (recovery.activeBotMeetingIds.length > 0) {
      void botManager.reconcileOnStartup(recovery.activeBotMeetingIds);
    }
  }

  if ((options.startBotPolling ?? true) && realBotProvider !== null) {
    botManager.startBackgroundPolling();
  }

  app.get("/api/health", async (): Promise<HealthResponse> => {
    return {
      status: "ok",
      providers: {
        stt: env.STT_PROVIDER,
        llm: env.LLM_PROVIDER,
        ...(realBotProvider ? { bot: realBotProvider.name } : {}),
      },
    };
  });

  app.get("/api/rag/status", async () => {
    const ragMeta = repo.getRagVectorMeta();
    return {
      vectorDb: "sqlite-vec",
      llmProvider: env.LLM_PROVIDER,
      embeddingProvider: embeddingProvider.name,
      embeddingDimensions: ragMeta?.dimensions ?? null,
    };
  });

  let isStreamActive = (_meetingId: string) => false;

  registerMeetingRoutes(app, repo, {
    publicBaseUrl: env.PUBLIC_BASE_URL,
    webOrigin: env.WEB_ORIGIN,
    notesManager,
    refinementManager,
    translationManager,
    ragIndexManager,
    botManager,
    getBotCapabilities,
    botNow: options.botNow,
    botRateLimitMax: options.botRateLimitMax ?? env.BOT_RATE_LIMIT_PER_MIN,
    getLlmProvider: (meeting) => resolveProviders(meeting).llm(),
    translateNow: options.translateNow,
    translateRateLimitMax: options.translateRateLimitMax,
    isStreamActive: (meetingId) => isStreamActive(meetingId),
    disabledSpokenLanguages: options.disabledSpokenLanguages,
  });
  registerAskRoutes(app, repo, {
    getLlmProvider: () => resolveProviders({ isDemo: false }).llm(),
    getEmbeddingProvider: () => embeddingProvider,
    ragIndexManager,
    now: options.askNow,
    maxRequestsPerMinute: options.askRateLimitMax,
    attemptTimeoutMs: options.askAttemptTimeoutMs,
  });
  const streamHandle = registerMeetingStreamRoute(app, repo, {
    env,
    resolveProviders,
    notesManager,
    refinementManager,
    bufferTracker: refinementBufferTracker,
    getRefinementClient,
    ...(options.sttBackoffMs ? { sttBackoffMs: options.sttBackoffMs } : {}),
    ...(options.sttMaxBufferBytes ? { sttMaxBufferBytes: options.sttMaxBufferBytes } : {}),
    ...(options.maxRecordingMs ? { maxRecordingMs: options.maxRecordingMs } : {}),
  });
  isStreamActive = streamHandle.isStreamActive;

  // Wait for active WS finalizations, bot workers, refinement, notes, and translation jobs,
  // and only then close SQLite.
  app.addHook("onClose", async () => {
    await botManager.shutdown(5_000);
    await refinementManager.shutdown(10_000);
    await notesManager.shutdown(10_000);
    await translationManager.shutdown(10_000);
    await ragIndexManager.shutdown(10_000);
    if (ownsDb && db.open) {
      db.close();
    }
  });

  return app;
}
