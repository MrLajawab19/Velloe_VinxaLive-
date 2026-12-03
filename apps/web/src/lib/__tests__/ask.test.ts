import { describe, expect, it } from "vitest";
import { buildAskSourceHref, parseSegmentHashIdx } from "../ask.js";

describe("Ask web navigation helpers", () => {
  it("builds segment deep-link hrefs safely", () => {
    expect(buildAskSourceHref("meeting-123", 4)).toBe("/meetings/meeting-123#seg-4");
    expect(buildAskSourceHref("id with space", 0)).toBe("/meetings/id%20with%20space#seg-0");
    expect(buildAskSourceHref("m1", -3)).toBe("/meetings/m1#seg-0");
  });

  it("parses valid #seg-N hashes and ignores unrelated or malformed hashes", () => {
    expect(parseSegmentHashIdx("#seg-0")).toBe(0);
    expect(parseSegmentHashIdx("#seg-14")).toBe(14);
    expect(parseSegmentHashIdx("seg-7")).toBe(7);
    expect(parseSegmentHashIdx("")).toBeNull();
    expect(parseSegmentHashIdx("#seg--1")).toBeNull();
    expect(parseSegmentHashIdx("#seg-abc")).toBeNull();
    expect(parseSegmentHashIdx("#other")).toBeNull();
  });
});
