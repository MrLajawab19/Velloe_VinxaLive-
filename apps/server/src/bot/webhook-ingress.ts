import type { Writable } from "node:stream";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import { type BotLifecycleManager, RecallWebhookEnvelopeSchema } from "./manager.js";
import { verifyRecallWebhookSignature } from "./webhook-security.js";

export interface BuildWebhookIngressOptions {
  botManager: BotLifecycleManager;
  webhookSecret: string;
  loggerStream?: Writable;
  nowSec?: () => number;
  maxSkewSec?: number;
  bodyLimitBytes?: number;
}

/**
 * Builds the restricted public webhook ingress server. Exposes ONLY POST /api/webhooks/recall
 * so tunnels never expose private meetings, Ask, search, chat, exports, or health endpoints.
 */
export async function buildWebhookIngressApp(
  options: BuildWebhookIngressOptions,
): Promise<FastifyInstance> {
  const bodyLimitBytes = options.bodyLimitBytes ?? 256 * 1024;
  const app = Fastify({
    bodyLimit: bodyLimitBytes,
    logger: {
      level: "info",
      ...(options.loggerStream ? { stream: options.loggerStream } : {}),
      redact: {
        paths: [
          "req.headers.authorization",
          "req.headers.cookie",
          "req.headers['webhook-signature']",
          "req.headers['svix-signature']",
        ],
        censor: "[REDACTED]",
      },
    },
  });

  // Keep raw JSON bytes untouched so HMAC verification runs on the exact wire payload.
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });

  app.setErrorHandler((err: FastifyError, _req, reply) => {
    const statusCode = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (statusCode === 413) {
      return reply
        .code(413)
        .send({ error: "payload_too_large", message: "Webhook payload too large" });
    }
    if (statusCode === 415) {
      return reply
        .code(415)
        .send({ error: "unsupported_media_type", message: "Expected application/json" });
    }
    return reply.code(statusCode >= 500 ? 500 : statusCode).send({
      error: statusCode >= 500 ? "internal_error" : "bad_request",
      message: statusCode >= 500 ? "Internal server error" : "Invalid webhook request",
    });
  });

  app.setNotFoundHandler((_req, reply) => {
    return reply.code(404).send({ error: "not_found", message: "Not found" });
  });

  app.post("/api/webhooks/recall", async (request, reply) => {
    if (!Buffer.isBuffer(request.body)) {
      return reply.code(400).send({ error: "invalid_body", message: "Expected JSON body" });
    }

    const verified = verifyRecallWebhookSignature({
      headers: request.headers as Record<string, string | string[] | undefined>,
      rawBody: request.body,
      secret: options.webhookSecret,
      nowSec: options.nowSec?.(),
      maxSkewSec: options.maxSkewSec,
    });

    if (!verified.ok) {
      app.log.warn({ reason: verified.reason }, "Rejected Recall webhook signature check");
      return reply.code(401).send({
        error: "invalid_webhook_signature",
        message: "Webhook signature verification failed",
      });
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(request.body.toString("utf8"));
    } catch {
      return reply.code(400).send({ error: "invalid_json", message: "Malformed JSON payload" });
    }

    const parsedEnvelope = RecallWebhookEnvelopeSchema.safeParse(parsedJson);
    if (!parsedEnvelope.success) {
      return reply.code(400).send({
        error: "validation_error",
        message: "Invalid Recall webhook payload schema",
      });
    }

    const result = options.botManager.ingestVerifiedWebhook(verified.eventId, parsedEnvelope.data);
    app.log.info(
      {
        eventType: parsedEnvelope.data.event,
        duplicate: result.duplicate,
      },
      "Accepted Recall webhook event",
    );

    return reply.code(200).send({ ok: true, duplicate: result.duplicate });
  });

  return app;
}
