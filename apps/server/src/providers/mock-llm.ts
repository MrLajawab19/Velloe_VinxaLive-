import type { NotesOutput } from "@vinxa/shared";
import type { ZodType } from "zod";
import type { LlmProvider } from "./llm.js";

const DETERMINISTIC_NOTES: NotesOutput = {
  title: "Vinxa Live Demo Readiness Sync",
  summary:
    "The team reviewed final readiness for the Vinxa Live hackathon demo. Priya completed the live transcript layout and recording indicator. The group decided to keep mock providers active by default for offline reliability, and Arjun was assigned to verify the export flow before noon while Speaker 2 tests tab audio capture on Chrome and Edge.",
  decisions: ["Keep mock STT and LLM providers active by default so the app works offline."],
  actionItems: [
    { text: "Verify the export flow before noon today.", owner: "Arjun" },
    { text: "Test tab audio capture on Chrome and Edge." },
  ],
};

/**
 * Deterministic mock LLM provider returning schema-valid notes without external API calls.
 */
export class MockLlmProvider implements LlmProvider {
  public readonly name = "mock";

  async generateJson<T>(args: {
    system: string;
    user: string;
    schema: ZodType<T>;
    maxTokens?: number;
  }): Promise<T> {
    return args.schema.parse(DETERMINISTIC_NOTES);
  }

  async generateText(_args: { system: string; user: string }): Promise<string> {
    return DETERMINISTIC_NOTES.summary;
  }
}
