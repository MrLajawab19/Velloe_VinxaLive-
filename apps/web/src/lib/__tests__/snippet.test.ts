import { parseContentDispositionFilename } from "@vinxa/shared";
import { describe, expect, it } from "vitest";
import { parseInternalApiUrl } from "../server-api.js";
import { buildOwnerShareUrl, normalizeSnippetParts } from "../snippet.js";

describe("Web Phase 5 pure utilities", () => {
  it("normalizes snippet parts without altering XSS text strings or emitting HTML", () => {
    const parts = normalizeSnippetParts([
      { text: "User entered <script>", match: false },
      { text: "alert", match: true },
      { text: "(1)</script> ", match: false },
      { text: "today", match: false },
      { text: "", match: true },
    ]);

    expect(parts).toEqual([
      { key: "0-p", text: "User entered <script>", match: false },
      { key: "1-m", text: "alert", match: true },
      { key: "2-p", text: "(1)</script> today", match: false },
    ]);
  });

  it("extracts preferred filename* from Content-Disposition headers with safe fallback", () => {
    const header =
      "attachment; filename=\"Q4-Review.md\"; filename*=UTF-8''Q4%20Review%20%E0%A4%B9%E0%A4%BF%E0%A4%82%E0%A4%A6%E0%A5%80.md";
    expect(parseContentDispositionFilename(header, "fallback.md")).toBe("Q4 Review हिंदी.md");
    expect(parseContentDispositionFilename(null, "fallback.pdf")).toBe("fallback.pdf");
    expect(parseContentDispositionFilename('attachment; filename="../../bad.pdf"', "ok.pdf")).toBe(
      "bad.pdf",
    );
  });

  it("builds owner share URLs and validates API_INTERNAL_URL", () => {
    expect(buildOwnerShareUrl("abc_123", "http://192.168.1.50:3000")).toBe(
      "http://192.168.1.50:3000/shared/abc_123",
    );
    expect(parseInternalApiUrl({})).toBe("http://localhost:4000");
    expect(parseInternalApiUrl({ API_INTERNAL_URL: "http://127.0.0.1:4000/" })).toBe(
      "http://127.0.0.1:4000",
    );
    expect(() => parseInternalApiUrl({ API_INTERNAL_URL: "not-a-url" })).toThrow();
  });
});
