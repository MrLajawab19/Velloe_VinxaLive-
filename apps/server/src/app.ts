import type { Writable } from "node:stream";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import type { HealthResponse } from "@vinxa/shared";
import type Database from "better-sqlite3";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyRequest } from "fastify";
import { openDatabase } from "./db/connection.js";
import { createMeetingRepository, type MeetingRepository } from "./db/repository.js";
import type { ServerEnv } from "./env.js";
import { createSttProvider } from "./providers/factory.js";
import type { SttProvider } from "./providers/stt.js";
import { registerMeetingRoutes, sendApiError } from "./routes/meetings.js";
import { registerMeetingStreamRoute } from "./ws/stream.js";

export interface BuildAppOptions {
  db?: Database.Database;
  loggerStream?: Writable;
  createSttProvider?: (env: Pick<ServerEnv, "STT_PROVIDER">) => SttProvider;
  sttBackoffMs?: readonly number[];
  sttMaxBufferBytes?: number;
}

export interface BuiltApp {
  app: FastifyInstance;
  db: Database.Database;
  repo: MeetingRepository;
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
 * Builds and configures the Fastify server instance, SQLite connection, and routes.
 */
export async function buildApp(
  env: ServerEnv,
  options: BuildAppOptions = {},
): Promise<FastifyInstance> {
  const ownsDb = !options.db;
  const db = options.db ?? openDatabase(env.DATABASE_PATH);
  const repo = createMeetingRepository(db, { audioDir: env.AUDIO_DIR });
  const recoveredCount = repo.recoverStaleMeetings();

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
  });

  await app.register(websocket);

  if (recoveredCount > 0) {
    app.log.info({ recoveredCount }, "Recovered stale meetings from previous server run");
  }

  app.get("/api/health", async (): Promise<HealthResponse> => {
    return { status: "ok" };
  });

  registerMeetingRoutes(app, repo, { publicBaseUrl: env.PUBLIC_BASE_URL });
  registerMeetingStreamRoute(app, repo, {
    env,
    createSttProvider: options.createSttProvider ?? createSttProvider,
    ...(options.sttBackoffMs ? { sttBackoffMs: options.sttBackoffMs } : {}),
    ...(options.sttMaxBufferBytes ? { sttMaxBufferBytes: options.sttMaxBufferBytes } : {}),
  });

  // Register db.close() after stream routes so active WS finalizations complete before closing SQLite.
  if (ownsDb) {
    app.addHook("onClose", async () => {
      db.close();
    });
  }

  return app;
}
