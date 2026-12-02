import type { ZodType } from "zod";

export interface LlmProvider {
  name: string;
  generateJson<T>(args: {
    system: string;
    user: string;
    schema: ZodType<T>;
    maxTokens?: number;
    signal?: AbortSignal;
  }): Promise<T>;
  generateText(args: { system: string; user: string; signal?: AbortSignal }): Promise<string>;
}
