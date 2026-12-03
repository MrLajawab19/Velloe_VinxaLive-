import { type SharedMeetingView, SharedMeetingViewSchema } from "@vinxa/shared";
import { z } from "zod";

const InternalApiEnvSchema = z.object({
  API_INTERNAL_URL: z.preprocess(
    (val) => (val === "" || val === undefined ? undefined : val),
    z.string().url().default("http://localhost:4000"),
  ),
});

export function parseInternalApiUrl(rawEnv: Record<string, string | undefined>): string {
  const parsed = InternalApiEnvSchema.parse(rawEnv);
  return parsed.API_INTERNAL_URL.replace(/\/+$/, "");
}

export type SharedMeetingFetchResult =
  { status: "ok"; meeting: SharedMeetingView } | { status: "not_found" } | { status: "error" };

/**
 * Fetches a read-only shared meeting from the Fastify API via API_INTERNAL_URL on the server.
 * Never throws or includes raw share tokens or internal URLs in returned state or errors.
 */
export async function fetchSharedMeetingByToken(token: string): Promise<SharedMeetingFetchResult> {
  const trimmed = token.trim();
  if (!trimmed) {
    return { status: "not_found" };
  }

  let baseUrl: string;
  try {
    baseUrl = parseInternalApiUrl(process.env);
  } catch {
    return { status: "error" };
  }

  try {
    const res = await fetch(`${baseUrl}/api/shared/${encodeURIComponent(trimmed)}`, {
      cache: "no-store",
    });

    if (res.status === 404 || res.status === 400) {
      return { status: "not_found" };
    }
    if (!res.ok) {
      return { status: "error" };
    }

    const parsed = SharedMeetingViewSchema.safeParse(await res.json());
    if (!parsed.success) {
      return { status: "error" };
    }

    return { status: "ok", meeting: parsed.data };
  } catch {
    // Swallow network/fetch errors without exposing token or internal URL.
    return { status: "error" };
  }
}
