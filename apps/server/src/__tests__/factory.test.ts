import { describe, expect, it } from "vitest";
import { createLlmProvider, createSttProvider } from "../providers/factory.js";

describe("provider factory", () => {
  it("returns mock STT and LLM providers by default", () => {
    const stt = createSttProvider({ STT_PROVIDER: "mock" });
    expect(stt.name).toBe("mock");
    expect(stt.supportsDiarization).toBe(true);

    const llm = createLlmProvider({ LLM_PROVIDER: "mock" });
    expect(llm.name).toBe("mock");
  });

  it("instantiates Deepgram, Gemini, OpenAI, and Anthropic providers cleanly when credentials are supplied", () => {
    const dg = createSttProvider({ STT_PROVIDER: "deepgram", STT_API_KEY: "dg-key" });
    expect(dg.name).toBe("deepgram");
    expect(dg.supportsDiarization).toBe(true);

    for (const vendor of ["gemini", "openai", "anthropic"] as const) {
      const llm = createLlmProvider({
        LLM_PROVIDER: vendor,
        LLM_API_KEY: "test-key",
        LLM_MODEL: "custom-model-name",
      });
      expect(llm.name).toBe(vendor);
    }
  });

  it("throws clear errors on missing keys/model or unimplemented providers", () => {
    expect(() => createSttProvider({ STT_PROVIDER: "deepgram" })).toThrow(/STT_API_KEY/);
    expect(() => createSttProvider({ STT_PROVIDER: "assemblyai" })).toThrow(
      /STT provider "assemblyai" is not implemented yet/,
    );
    expect(() =>
      createLlmProvider({ LLM_PROVIDER: "openai", LLM_API_KEY: "k", LLM_MODEL: "" }),
    ).toThrow(/LLM_MODEL/);
    expect(() => createLlmProvider({ LLM_PROVIDER: "azure-openai" })).toThrow(
      /LLM provider "azure-openai" is not implemented yet/,
    );
  });
});
