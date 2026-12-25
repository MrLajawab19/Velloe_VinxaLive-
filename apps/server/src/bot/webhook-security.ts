import crypto from "node:crypto";

export interface WebhookVerifyResult {
  ok: true;
  eventId: string;
  timestampSec: number;
}

export interface WebhookVerifyFailure {
  ok: false;
  reason: "missing_headers" | "invalid_timestamp" | "expired_timestamp" | "invalid_signature";
}

function getHeaderCaseInsensitive(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | null {
  const target = name.toLowerCase();
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      if (Array.isArray(val)) {
        return val[0]?.trim() ?? null;
      }
      return typeof val === "string" ? val.trim() : null;
    }
  }
  return null;
}

function decodeWebhookSecret(secret: string): Buffer {
  const trimmed = secret.trim();
  if (trimmed.startsWith("whsec_")) {
    return Buffer.from(trimmed.slice("whsec_".length), "base64");
  }
  return Buffer.from(trimmed, "utf8");
}

/**
 * Generates Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature`)
 * for test suites and local `check:providers --bot` verification self-tests.
 */
export function createStandardWebhookHeaders(args: {
  secret: string;
  rawBody: Buffer | string;
  eventId?: string;
  timestampSec?: number;
}): Record<string, string> {
  const eventId = args.eventId ?? `msg_${crypto.randomUUID()}`;
  const timestampSec = args.timestampSec ?? Math.floor(Date.now() / 1000);
  const bodyBuf = Buffer.isBuffer(args.rawBody) ? args.rawBody : Buffer.from(args.rawBody, "utf8");
  const key = decodeWebhookSecret(args.secret);
  const signedPrefix = Buffer.from(`${eventId}.${timestampSec}.`, "utf8");
  const sigBase64 = crypto
    .createHmac("sha256", key)
    .update(Buffer.concat([signedPrefix, bodyBuf]))
    .digest("base64");

  return {
    "webhook-id": eventId,
    "webhook-timestamp": String(timestampSec),
    "webhook-signature": `v1,${sigBase64}`,
  };
}

/**
 * Verifies Recall.ai Standard Webhooks (`webhook-*`) or legacy Svix (`svix-*`) HMAC-SHA256
 * signatures against the exact raw request Buffer with constant-time comparison and replay window.
 */
export function verifyRecallWebhookSignature(args: {
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
  secret: string;
  nowSec?: number;
  maxSkewSec?: number;
}): WebhookVerifyResult | WebhookVerifyFailure {
  if (!args.secret.trim()) {
    return { ok: false, reason: "invalid_signature" };
  }

  const webhookId = getHeaderCaseInsensitive(args.headers, "webhook-id");
  const webhookTs = getHeaderCaseInsensitive(args.headers, "webhook-timestamp");
  const webhookSig = getHeaderCaseInsensitive(args.headers, "webhook-signature");

  const svixId = getHeaderCaseInsensitive(args.headers, "svix-id");
  const svixTs = getHeaderCaseInsensitive(args.headers, "svix-timestamp");
  const svixSig = getHeaderCaseInsensitive(args.headers, "svix-signature");

  let msgId: string | null = null;
  let tsRaw: string | null = null;
  let sigHeader: string | null = null;

  if (webhookId && webhookTs && webhookSig) {
    msgId = webhookId;
    tsRaw = webhookTs;
    sigHeader = webhookSig;
  } else if (svixId && svixTs && svixSig) {
    msgId = svixId;
    tsRaw = svixTs;
    sigHeader = svixSig;
  } else {
    return { ok: false, reason: "missing_headers" };
  }

  if (!/^\d+$/.test(tsRaw)) {
    return { ok: false, reason: "invalid_timestamp" };
  }
  const timestampSec = Number.parseInt(tsRaw, 10);
  if (!Number.isSafeInteger(timestampSec) || timestampSec <= 0) {
    return { ok: false, reason: "invalid_timestamp" };
  }

  const nowSec = args.nowSec ?? Math.floor(Date.now() / 1000);
  const maxSkewSec = args.maxSkewSec ?? 300;
  if (Math.abs(nowSec - timestampSec) > maxSkewSec) {
    return { ok: false, reason: "expired_timestamp" };
  }

  const key = decodeWebhookSecret(args.secret);
  const signedPrefix = Buffer.from(`${msgId}.${timestampSec}.`, "utf8");
  const expectedSig = crypto
    .createHmac("sha256", key)
    .update(Buffer.concat([signedPrefix, args.rawBody]))
    .digest();

  const entries = sigHeader.split(/\s+/).filter(Boolean);
  for (const entry of entries) {
    const commaIdx = entry.indexOf(",");
    if (commaIdx <= 0) {
      continue;
    }
    const version = entry.slice(0, commaIdx);
    const sigBase64 = entry.slice(commaIdx + 1);
    if (version !== "v1" || !sigBase64) {
      continue;
    }

    let candidateBuf: Buffer;
    try {
      candidateBuf = Buffer.from(sigBase64, "base64");
    } catch {
      continue;
    }

    if (
      candidateBuf.length === expectedSig.length &&
      crypto.timingSafeEqual(expectedSig, candidateBuf)
    ) {
      return { ok: true, eventId: msgId, timestampSec };
    }
  }

  return { ok: false, reason: "invalid_signature" };
}
