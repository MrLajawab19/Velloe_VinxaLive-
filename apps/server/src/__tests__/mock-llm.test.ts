import { NotesOutputSchema } from "@vinxa/shared";
import { describe, expect, it } from "vitest";
import { MockLlmProvider } from "../providers/mock-llm.js";

describe("MockLlmProvider", () => {
  it("returns deterministic notes passing NotesOutputSchema", async () => {
    const llm = new MockLlmProvider();
    const first = await llm.generateJson({
      system: "Summarize the transcript.",
      user: "[00:00] Speaker 1: Hello",
      schema: NotesOutputSchema,
    });
    const second = await llm.generateJson({
      system: "Summarize the transcript.",
      user: "[00:00] Speaker 1: Hello",
      schema: NotesOutputSchema,
    });

    expect(NotesOutputSchema.safeParse(first).success).toBe(true);
    expect(first).toEqual(second);
    expect(first.title.length).toBeGreaterThan(0);
    expect(first.summary.length).toBeGreaterThan(0);
    expect(Array.isArray(first.decisions)).toBe(true);
    expect(Array.isArray(first.actionItems)).toBe(true);
  });

  it("returns deterministic plain text from generateText", async () => {
    const llm = new MockLlmProvider();
    const text = await llm.generateText({
      system: "Summarize",
      user: "Transcript",
    });
    expect(typeof text).toBe("string");
    expect(text.length).toBeGreaterThan(0);
  });
});
