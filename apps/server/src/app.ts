import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import type { HealthResponse } from "@vinxa/shared";
import Fastify, { type FastifyInstance } from "fastify";
import type { ServerEnv } from "./env.js";

/**
 * Builds and configures the Fastify server instance without binding a port.
 */
export async function buildApp(env: ServerEnv): Promise<FastifyInstance> {
  const app = Fastify({
    logger: true,
  });

  await app.register(cors, {
    origin: [env.WEB_ORIGIN],
  });

  await app.register(websocket);

  app.get("/api/health", async (): Promise<HealthResponse> => {
    return { status: "ok" };
  });

  return app;
}
