import { describe, expect, it } from "vitest";
import { createLlmProvider, createSttProvider } from "../providers/factory.js";

describe("provider factory", () => {
  it("returns mock STT provider when STT_PROVIDER=mock", () => {
    const provider = createSttProvider({ STT_PROVIDER: "mock" });
    expect(provider.name).toBe("mock");
    expect(provider.supportsDiarization).toBe(true);
  });

  it("returns mock LLM provider when LLM_PROVIDER=mock", () => {
    const provider = createLlmProvider({ LLM_PROVIDER: "mock" });
    expect(provider.name).toBe("mock");
  });

  it("throws a clear error for unimplemented STT providers", () => {
    expect(() => createSttProvider({ STT_PROVIDER: "deepgram" })).toThrow(
      /STT provider "deepgram" is not implemented yet/,
    );
  });

  it("throws a clear error for unimplemented LLM providers", () => {
    expect(() => createLlmProvider({ LLM_PROVIDER: "openai" })).toThrow(
      /LLM provider "openai" is not implemented yet/,
    );
  });
});
