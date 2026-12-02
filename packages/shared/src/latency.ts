/**
 * Computes end-to-end transcription lag in milliseconds:
 * wallClockElapsedMs (time since first audio chunk sent) minus transcriptEndMs.
 */
export function computeLagMs(wallClockElapsedMs: number, transcriptEndMs: number): number {
  return wallClockElapsedMs - transcriptEndMs;
}

/**
 * Computes the nearest-rank percentile (0..100) over a list of numeric samples.
 */
export function computePercentile(values: readonly number[], percentile: number): number | null {
  if (values.length === 0) {
    return null;
  }
  const clampedP = Math.max(0, Math.min(100, percentile));
  const sorted = [...values].sort((a, b) => a - b);
  if (clampedP === 0) {
    return sorted[0] ?? null;
  }
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((clampedP / 100) * sorted.length) - 1),
  );
  return sorted[index] ?? null;
}

export interface LatencyStats {
  count: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
  lastMs: number | null;
}

/**
 * Tracks a rolling window of the last N lag measurements and exposes p50, p95, and max.
 */
export class RollingLatencyTracker {
  private readonly samples: number[] = [];

  constructor(private readonly maxSamples = 50) {
    if (maxSamples < 1) {
      throw new Error("maxSamples must be at least 1");
    }
  }

  push(lagMs: number): void {
    if (!Number.isFinite(lagMs)) {
      return;
    }
    this.samples.push(lagMs);
    if (this.samples.length > this.maxSamples) {
      this.samples.shift();
    }
  }

  snapshot(): LatencyStats {
    if (this.samples.length === 0) {
      return {
        count: 0,
        p50Ms: null,
        p95Ms: null,
        maxMs: null,
        lastMs: null,
      };
    }

    let max = this.samples[0]!;
    for (const s of this.samples) {
      if (s > max) {
        max = s;
      }
    }

    return {
      count: this.samples.length,
      p50Ms: computePercentile(this.samples, 50),
      p95Ms: computePercentile(this.samples, 95),
      maxMs: max,
      lastMs: this.samples[this.samples.length - 1] ?? null,
    };
  }
}
