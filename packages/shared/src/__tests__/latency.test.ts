import { describe, expect, it } from "vitest";
import { computeLagMs, computePercentile, RollingLatencyTracker } from "../latency.js";

describe("latency helpers", () => {
  it("computes lag as wallClockElapsedMs - transcriptEndMs", () => {
    expect(computeLagMs(1850, 1200)).toBe(650);
    expect(computeLagMs(500, 500)).toBe(0);
    expect(computeLagMs(400, 600)).toBe(-200);
  });

  it("computes p50 and p95 percentiles accurately", () => {
    expect(computePercentile([], 50)).toBeNull();
    const values = Array.from({ length: 20 }, (_, i) => (i + 1) * 100); // 100..2000
    expect(computePercentile(values, 50)).toBe(1000);
    expect(computePercentile(values, 95)).toBe(1900);
    expect(computePercentile([420], 95)).toBe(420);
  });

  it("maintains a rolling window over the last N lag values", () => {
    const tracker = new RollingLatencyTracker(3);
    expect(tracker.snapshot()).toEqual({
      count: 0,
      p50Ms: null,
      p95Ms: null,
      maxMs: null,
      lastMs: null,
    });

    tracker.push(5000);
    tracker.push(400);
    tracker.push(600);
    tracker.push(800); // evicts 5000

    const snap = tracker.snapshot();
    expect(snap.count).toBe(3);
    expect(snap.p50Ms).toBe(600);
    expect(snap.p95Ms).toBe(800);
    expect(snap.maxMs).toBe(800);
    expect(snap.lastMs).toBe(800);
  });
});
