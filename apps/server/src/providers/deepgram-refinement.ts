import { mapSpokenLanguageToProviderParams, SpokenLanguageSchema } from "@vinxa/shared";
import { scrubSttSecrets, SttAuthError } from "./deepgram-stt.js";

const DEFAULT_PRE_RECORDED_URL = "https://api.deepgram.com/v1/listen";
const DEFAULT_MODEL = "nova-3";

export type DeepgramRefinementDiarizeMode = "v2" | "legacy_true";

export interface RefinementWord {
  startMs: number;
  endMs: number;
  speaker: string;
}

export interface DiarizeWavResult {
  words: RefinementWord[];
  diarizeModeUsed: DeepgramRefinementDiarizeMode;
  httpStatus: number;
}

export class SttRefinementTransientError extends Error {
  readonly retryable = true;

  constructor(
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "SttRefinementTransientError";
  }
}

export class SttRefinementResponseError extends Error {
  constructor(
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "SttRefinementResponseError";
  }
}

export interface SpeakerRefinementClient {
  readonly name: string;
  readonly supportsRefinement: boolean;
  diarizeWav(args: {
    wavBuffer: Buffer;
    language: string;
    signal?: AbortSignal;
    model?: string;
    diarizeMode?: DeepgramRefinementDiarizeMode;
  }): Promise<DiarizeWavResult>;
}

/**
 * Builds the Deepgram pre-recorded API URL with mutually exclusive diarization parameters.
 */
export function buildDeepgramRefinementUrl(args: {
  language: string;
  model?: string;
  diarizeMode?: DeepgramRefinementDiarizeMode;
  baseUrl?: string;
}): string {
  const parsedMode = SpokenLanguageSchema.safeParse(args.language);
  const mapped = parsedMode.success
    ? mapSpokenLanguageToProviderParams(parsedMode.data, "deepgram")
    : { model: DEFAULT_MODEL, language: args.language.trim() || "en" };

  const url = new URL(args.baseUrl ?? DEFAULT_PRE_RECORDED_URL);
  url.searchParams.set("model", args.model ?? mapped.model);
  url.searchParams.set("punctuate", "true");
  url.searchParams.set("smart_format", "true");
  url.searchParams.set("language", mapped.language);

  if (args.diarizeMode === "legacy_true") {
    url.searchParams.set("diarize", "true");
  } else {
    url.searchParams.set("diarize_model", "v2");
  }
  return url.toString();
}

interface DeepgramBatchWord {
  start?: unknown;
  end?: unknown;
  speaker?: unknown;
}

interface DeepgramBatchResponse {
  results?: {
    channels?: Array<{
      alternatives?: Array<{
        words?: DeepgramBatchWord[];
      }>;
    }>;
  };
}

export function extractRefinementWords(payload: unknown): RefinementWord[] {
  if (!payload || typeof payload !== "object") {
    return [];
  }
  const typed = payload as DeepgramBatchResponse;
  const rawWords = typed.results?.channels?.[0]?.alternatives?.[0]?.words;
  if (!Array.isArray(rawWords)) {
    return [];
  }

  const out: RefinementWord[] = [];
  for (const w of rawWords) {
    if (
      typeof w.start !== "number" ||
      !Number.isFinite(w.start) ||
      w.start < 0 ||
      typeof w.end !== "number" ||
      !Number.isFinite(w.end) ||
      w.end < w.start
    ) {
      continue;
    }
    if (w.speaker === undefined || w.speaker === null) {
      continue;
    }
    const speaker = String(w.speaker).trim();
    if (!speaker) {
      continue;
    }
    out.push({
      startMs: Math.round(w.start * 1000),
      endMs: Math.round(w.end * 1000),
      speaker,
    });
  }
  return out;
}

export type FetchFn = typeof fetch;

export class DeepgramRefinementClient implements SpeakerRefinementClient {
  readonly name = "deepgram";
  readonly supportsRefinement = true;
  private readonly apiKey: string;
  private readonly model?: string;
  private readonly baseUrl?: string;
  private readonly fetchFn: FetchFn;

  constructor(options: { apiKey: string; model?: string; baseUrl?: string; fetchFn?: FetchFn }) {
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.baseUrl = options.baseUrl;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async diarizeWav(args: {
    wavBuffer: Buffer;
    language: string;
    signal?: AbortSignal;
    model?: string;
    diarizeMode?: DeepgramRefinementDiarizeMode;
  }): Promise<DiarizeWavResult> {
    const initialMode: DeepgramRefinementDiarizeMode = args.diarizeMode ?? "v2";
    return this.executeRequest({
      wavBuffer: args.wavBuffer,
      language: args.language,
      model: args.model ?? this.model,
      diarizeMode: initialMode,
      signal: args.signal,
      allowLegacyFallback: args.diarizeMode === undefined,
    });
  }

  private async executeRequest(args: {
    wavBuffer: Buffer;
    language: string;
    model?: string;
    diarizeMode: DeepgramRefinementDiarizeMode;
    signal?: AbortSignal;
    allowLegacyFallback: boolean;
  }): Promise<DiarizeWavResult> {
    const url = buildDeepgramRefinementUrl({
      language: args.language,
      model: args.model,
      diarizeMode: args.diarizeMode,
      baseUrl: this.baseUrl,
    });

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: "POST",
        headers: {
          Authorization: `Token ${this.apiKey}`,
          "Content-Type": "audio/wav",
        },
        body: new Uint8Array(args.wavBuffer),
        signal: args.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw err;
      }
      const msg = scrubSttSecrets(
        err instanceof Error ? err.message : "Pre-recorded diarization request failed",
        this.apiKey,
      );
      throw new SttRefinementTransientError(msg);
    }

    if (response.status === 401 || response.status === 403) {
      throw new SttAuthError("Speech service rejected the API key");
    }

    // If diarize_model=v2 is rejected with HTTP 400 for this account/model, fall back once to plain diarize=true.
    if (response.status === 400 && args.diarizeMode === "v2" && args.allowLegacyFallback) {
      return this.executeRequest({
        ...args,
        diarizeMode: "legacy_true",
        allowLegacyFallback: false,
      });
    }

    if (response.status === 429 || response.status >= 500) {
      throw new SttRefinementTransientError(
        `Deepgram pre-recorded API returned HTTP ${response.status}`,
        response.status,
      );
    }

    if (!response.ok) {
      throw new SttRefinementResponseError(
        `Deepgram pre-recorded API returned HTTP ${response.status}`,
        response.status,
      );
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new SttRefinementResponseError(
        "Deepgram pre-recorded API returned invalid JSON",
        response.status,
      );
    }

    return {
      words: extractRefinementWords(parsed),
      diarizeModeUsed: args.diarizeMode,
      httpStatus: response.status,
    };
  }
}
