import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildApp } from "../app.js";
import { openDatabase } from "../db/connection.js";
import { createMeetingRepository } from "../db/repository.js";
import { parseEnv } from "../env.js";
import type { EmbeddingProvider } from "../providers/embedding.js";
import { MockEmbeddingProvider } from "../providers/embedding.js";
import { OllamaEmbeddingProvider } from "../providers/embedding-ollama.js";
import { createEmbeddingProvider, createLlmProvider } from "../providers/factory.js";
import { LlmModelNotFoundError, LlmTransientError } from "../providers/llm-http.js";
import { OllamaLlmProvider } from "../providers/llm-ollama.js";
import { chunkMeetingForRag } from "../rag/chunker.js";
import { RagIndexManager } from "../rag/indexer.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vinxa-rag-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Local Ollama LLM, Folders CRUD, and sqlite-vec Hybrid RAG", () => {
  it("supports OllamaLlmProvider /api/chat with schema output, HTTP 400 fallback, <think> stripping, and clean error classes", async () => {
    const OutputSchema = z.object({
      found: z.boolean(),
      answer: z.string(),
      citedSourceIds: z.array(z.string()),
    });

    // 1. Structured schema + <think> stripping
    let callCount = 0;
    const okProvider = new OllamaLlmProvider({
      model: "qwen2.5:3b",
      endpoint: "http://127.0.0.1:11434/",
      fetchFn: async (url, init) => {
        callCount += 1;
        expect(String(url)).toBe("http://127.0.0.1:11434/api/chat");
        const reqBody = JSON.parse(String(init?.body)) as { model: string; stream: boolean };
        expect(reqBody.model).toBe("qwen2.5:3b");
        expect(reqBody.stream).toBe(false);
        return new Response(
          JSON.stringify({
            message: {
              role: "assistant",
              content:
                '<think>checking sources</think>{"found":true,"answer":"Ship Friday [S1].","citedSourceIds":["S1"]}',
            },
            done: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const parsed = await okProvider.generateJson({
      system: "sys",
      user: "usr",
      schema: OutputSchema,
    });
    expect(callCount).toBe(1);
    expect(parsed).toEqual({
      found: true,
      answer: "Ship Friday [S1].",
      citedSourceIds: ["S1"],
    });

    // 2. Falls back from JSON schema object format to plain "json" on HTTP 400
    const formatsSeen: unknown[] = [];
    const fallbackProvider = new OllamaLlmProvider({
      model: "llama3.2:3b",
      fetchFn: async (_url, init) => {
        const reqBody = JSON.parse(String(init?.body)) as { format: unknown };
        formatsSeen.push(reqBody.format);
        if (formatsSeen.length === 1) {
          return new Response(JSON.stringify({ error: "unsupported schema format" }), {
            status: 400,
          });
        }
        return new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                found: true,
                answer: "Fallback JSON ok",
                citedSourceIds: ["S1"],
              }),
            },
          }),
          { status: 200 },
        );
      },
    });

    const fallbackRes = await fallbackProvider.generateJson({
      system: "sys",
      user: "usr",
      schema: OutputSchema,
    });
    expect(typeof formatsSeen[0]).toBe("object");
    expect(formatsSeen[1]).toBe("json");
    expect(fallbackRes.answer).toBe("Fallback JSON ok");

    // 3. 404 -> LlmModelNotFoundError, network failure -> LlmTransientError
    const missingModelProvider = new OllamaLlmProvider({
      model: "missing-model",
      fetchFn: async () =>
        new Response(JSON.stringify({ error: "model not found" }), { status: 404 }),
    });
    await expect(
      missingModelProvider.generateJson({ system: "s", user: "u", schema: OutputSchema }),
    ).rejects.toBeInstanceOf(LlmModelNotFoundError);

    const offlineProvider = new OllamaLlmProvider({
      model: "qwen2.5:3b",
      fetchFn: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    await expect(offlineProvider.generateText({ system: "s", user: "u" })).rejects.toBeInstanceOf(
      LlmTransientError,
    );
  });

  it("configures Ollama LLM & embeddings via env/factory cleanly without API keys", async () => {
    const env = parseEnv({
      DATABASE_PATH: ":memory:",
      LLM_PROVIDER: "ollama",
      LLM_MODEL: "qwen2.5:3b",
      OLLAMA_BASE_URL: "http://127.0.0.1:11434/",
    });
    expect(env.LLM_PROVIDER).toBe("ollama");
    expect(env.OLLAMA_BASE_URL).toBe("http://127.0.0.1:11434");

    const llm = createLlmProvider(env);
    expect(llm.name).toBe("ollama");

    const emb = createEmbeddingProvider(env);
    expect(emb.name).toBe("ollama");
    expect(emb.model).toBe("nomic-embed-text");

    const mockVecs = await new MockEmbeddingProvider().embed([
      "Budget approval for cloud spending",
      "Budget approval for cloud infrastructure",
    ]);
    expect(mockVecs).toHaveLength(2);
    expect(mockVecs[0]!.length).toBe(64);
    const norm = Math.sqrt(mockVecs[0]!.reduce((acc, v) => acc + v * v, 0));
    expect(norm).toBeCloseTo(1, 5);

    // OllamaEmbeddingProvider L2-normalizes /api/embed vectors
    const ollamaEmb = new OllamaEmbeddingProvider({
      model: "nomic-embed-text",
      fetchFn: async (url) => {
        expect(String(url)).toBe("http://127.0.0.1:11434/api/embed");
        return new Response(
          JSON.stringify({
            embeddings: [[3, 4, 0, 0]],
          }),
          { status: 200 },
        );
      },
    });
    const normalized = await ollamaEmb.embed(["hello"]);
    expect(normalized[0]!.length).toBe(4);
    expect(normalized[0]![0]).toBeCloseTo(0.6, 5);
    expect(normalized[0]![1]).toBeCloseTo(0.8, 5);
  });

  it("supports Folders CRUD, moving meetings, filtering, non-destructive folder deletion, and folder vs single-meeting chat history", async () => {
    const dir = makeTempDir();
    const env = parseEnv({
      DATABASE_PATH: path.join(dir, "vinxa.db"),
      AUDIO_DIR: path.join(dir, "audio"),
      LLM_PROVIDER: "ollama",
      LLM_MODEL: "qwen2.5:3b",
      EMBEDDING_PROVIDER: "mock",
    });

    // Mock local Ollama chat LLM in-process so POST /api/ask exercises the full RAG + local LLM loop
    const mockOllamaLlm = new OllamaLlmProvider({
      model: "qwen2.5:3b",
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as {
          messages: Array<{ role: string; content: string }>;
        };
        const userMsg = body.messages.find((m) => m.role === "user")?.content ?? "";
        const questionMatch = userMsg.match(
          /Question:\s*<question-[^>]+>\s*([\s\S]*?)\s*<\/question-/,
        );
        const questionText = questionMatch?.[1] ?? userMsg;
        const citesEngineeringOnly =
          userMsg.includes("Engineering Sprint Sync") && !userMsg.includes("Finance Budget Call");
        const answer = questionText.toLowerCase().includes("postgresql")
          ? "PostgreSQL connection pool stays at 20 [S1]."
          : citesEngineeringOnly
            ? "Engineering decided to enable Redis caching before Friday [S1]."
            : "Mixed scope response [S1].";
        return new Response(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                found: true,
                answer,
                citedSourceIds: ["S1"],
              }),
            },
          }),
          { status: 200 },
        );
      },
    });

    const app = await buildApp(env, {
      createLlmProvider: () => mockOllamaLlm,
    });

    try {
      // 1. Create two folders + reject duplicate case-insensitive folder name
      const f1Res = await app.inject({
        method: "POST",
        url: "/api/folders",
        payload: { name: "Engineering" },
      });
      expect(f1Res.statusCode).toBe(201);
      const engFolder = f1Res.json() as { id: string; name: string };

      const dupRes = await app.inject({
        method: "POST",
        url: "/api/folders",
        payload: { name: "engineering" },
      });
      expect(dupRes.statusCode).toBe(409);

      const f2Res = await app.inject({
        method: "POST",
        url: "/api/folders",
        payload: { name: "Finance" },
      });
      expect(f2Res.statusCode).toBe(201);
      const finFolder = f2Res.json() as { id: string; name: string };

      // Create meetings inside folders & standalone
      const db = openDatabase(env.DATABASE_PATH);
      const repo = createMeetingRepository(db, { audioDir: env.AUDIO_DIR });
      const mEng1 = repo.createMeeting({
        source: "mic",
        language: "en",
        folderId: engFolder.id,
      });
      repo.insertSegment({
        meetingId: mEng1.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 4000,
        text: "We enabled Redis caching for the checkout API before Friday launch.",
      });
      repo.setNotes(mEng1.id, {
        title: "Engineering Sprint Sync",
        summary: "Enabled Redis caching for checkout API.",
        decisions: ["Enable Redis caching before Friday"],
        actionItems: [],
      });

      const mEng2 = repo.createMeeting({
        source: "mic",
        language: "en",
        folderId: engFolder.id,
      });
      repo.insertSegment({
        meetingId: mEng2.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 4000,
        text: "PostgreSQL connection pool stays at 20 for stable latency.",
      });
      repo.setNotes(mEng2.id, {
        title: "Single Call Architecture",
        summary: "Kept PostgreSQL pool size at 20.",
        decisions: [],
        actionItems: [],
      });

      const mFin = repo.createMeeting({
        source: "mic",
        language: "en",
        folderId: finFolder.id,
      });
      repo.insertSegment({
        meetingId: mFin.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 0,
        endMs: 4000,
        text: "Redis caching vendor invoice was approved in Q4 Finance review.",
      });
      repo.setNotes(mFin.id, {
        title: "Finance Budget Call",
        summary: "Approved Q4 Finance invoice.",
        decisions: ["Approve Finance invoice"],
        actionItems: [],
      });
      db.close();

      // List meetings filtered by folder
      const listEng = await app.inject({
        method: "GET",
        url: `/api/meetings?folderId=${encodeURIComponent(engFolder.id)}`,
      });
      expect(listEng.statusCode).toBe(200);
      expect((listEng.json() as { meetings: unknown[] }).meetings).toHaveLength(2);

      // Reindex explicitly via POST /api/rag/reindex & check /api/rag/status
      const reindexRes = await app.inject({ method: "POST", url: "/api/rag/reindex" });
      expect(reindexRes.statusCode).toBe(200);
      expect((reindexRes.json() as { indexedCount: number }).indexedCount).toBe(3);

      const ragStatus = await app.inject({ method: "GET", url: "/api/rag/status" });
      expect(ragStatus.statusCode).toBe(200);
      expect(ragStatus.json()).toEqual({
        vectorDb: "sqlite-vec",
        llmProvider: "ollama",
        embeddingProvider: "mock",
        embeddingDimensions: 64,
      });

      // Ask scoped to Engineering folder -> retrieves ONLY Engineering meetings, never Finance!
      const askFolderRes = await app.inject({
        method: "POST",
        url: "/api/ask",
        payload: {
          folderId: engFolder.id,
          question: "What did we decide about Redis caching?",
          save: true,
        },
      });
      expect(askFolderRes.statusCode).toBe(200);
      expect(askFolderRes.headers["x-vinxa-retrieval-mode"]).toBe("hybrid_vector");
      const askFolderBody = askFolderRes.json() as {
        found: boolean;
        answer: string;
        sources: Array<{ meetingId: string; meetingTitle: string }>;
      };
      expect(askFolderBody.found).toBe(true);
      expect(askFolderBody.answer).toContain("Redis caching");
      expect(askFolderBody.sources.every((s) => s.meetingId !== mFin.id)).toBe(true);

      // Verify folder-level chat thread is persisted separately from single-meeting & global chat
      const folderChatRes = await app.inject({
        method: "GET",
        url: `/api/chat?folderId=${encodeURIComponent(engFolder.id)}`,
      });
      expect(folderChatRes.statusCode).toBe(200);
      expect((folderChatRes.json() as { messages: unknown[] }).messages).toHaveLength(2);

      const globalChatRes = await app.inject({ method: "GET", url: "/api/chat" });
      expect((globalChatRes.json() as { messages: unknown[] }).messages).toHaveLength(0);

      // Single-meeting Ask works simultaneously on one meeting inside the folder
      const askSingleRes = await app.inject({
        method: "POST",
        url: "/api/ask",
        payload: {
          meetingId: mEng2.id,
          question: "What is the PostgreSQL pool size?",
          save: true,
        },
      });
      expect(askSingleRes.statusCode).toBe(200);
      expect((askSingleRes.json() as { answer: string }).answer).toContain("20");

      // Reject both meetingId & folderId in the same Ask request
      const badScopeRes = await app.inject({
        method: "POST",
        url: "/api/ask",
        payload: { meetingId: mEng2.id, folderId: engFolder.id, question: "test question" },
      });
      expect(badScopeRes.statusCode).toBe(400);

      // Move mFin into Engineering via PATCH /api/meetings/:id
      const moveRes = await app.inject({
        method: "PATCH",
        url: `/api/meetings/${mFin.id}`,
        payload: { folderId: engFolder.id },
      });
      expect(moveRes.statusCode).toBe(200);
      expect((moveRes.json() as { folderId: string | null }).folderId).toBe(engFolder.id);

      // Rename Engineering folder
      const renameRes = await app.inject({
        method: "PATCH",
        url: `/api/folders/${engFolder.id}`,
        payload: { name: "Platform Engineering" },
      });
      expect(renameRes.statusCode).toBe(200);
      expect((renameRes.json() as { name: string }).name).toBe("Platform Engineering");

      // Delete folder keeps meetings as Unfiled (folderId=null)
      const delFolderRes = await app.inject({
        method: "DELETE",
        url: `/api/folders/${engFolder.id}`,
      });
      expect(delFolderRes.statusCode).toBe(204);

      const unfiledList = await app.inject({
        method: "GET",
        url: "/api/meetings?folderId=unfiled",
      });
      expect((unfiledList.json() as { meetings: unknown[] }).meetings).toHaveLength(3);
    } finally {
      await app.close();
    }
  });

  it("retrieves semantic matches with zero keyword overlap via sqlite-vec, adapts to vector dimension changes, and wipes vectors on hardDeleteMeeting", async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "vinxa.db");
    const db = openDatabase(dbPath);
    const repo = createMeetingRepository(db, { audioDir: path.join(dir, "audio") });

    // Custom semantic 4-dim embedding provider matching paraphrased cloud cost concept without keyword overlap
    const semanticEmbedder: EmbeddingProvider = {
      name: "semantic-test",
      model: "vec-4d",
      async embed(texts) {
        return texts.map((t) => {
          const lower = t.toLowerCase();
          if (
            lower.includes("infrastructure expenses") ||
            lower.includes("aws ec2 compute billing")
          ) {
            return new Float32Array([0.98, 0.15, 0.1, 0]);
          }
          return new Float32Array([0, 0, 0.1, 0.99]);
        });
      },
    };

    try {
      const folder = repo.createFolder("Cloud Ops");
      const mCloud = repo.createMeeting({
        source: "mic",
        language: "en",
        folderId: folder.id,
      });
      repo.insertSegment({
        meetingId: mCloud.id,
        idx: 0,
        speaker: "Speaker 1",
        startMs: 1000,
        endMs: 5000,
        text: "We switched idle clusters to spot instances to cut AWS EC2 compute billing by forty percent.",
      });
      repo.setNotes(mCloud.id, {
        title: "Cluster Tuning",
        summary: "Spot instances reduced AWS EC2 compute billing.",
        decisions: [],
        actionItems: [],
      });

      const detail = repo.getMeeting(mCloud.id)!;
      expect(chunkMeetingForRag(detail).length).toBeGreaterThan(0);

      const ragManager = new RagIndexManager({
        repo,
        getEmbeddingProvider: () => semanticEmbedder,
        isDbOpen: () => db.open,
      });

      // Dimension change from default 64 -> 4 happens seamlessly on first index
      await ragManager.ensureScopeIndexed({ folderId: folder.id });
      expect(repo.getRagVectorMeta()?.dimensions).toBe(4);

      const queryVec = (
        await semanticEmbedder.embed(["How are we reducing infrastructure expenses?"])
      )[0]!;
      const vecHits = repo.searchRagVectors(queryVec, {
        limit: 5,
        folderId: folder.id,
      });
      expect(vecHits).toHaveLength(1);
      expect(vecHits[0]?.meetingId).toBe(mCloud.id);
      expect(vecHits[0]?.distance).toBeLessThan(0.05);

      // Hard delete removes rag_vec_idx & rag_chunks atomically + WAL checkpoint
      const deleted = await repo.hardDeleteMeeting(mCloud.id);
      expect(deleted).toBe(true);

      const hitsAfterDelete = repo.searchRagVectors(queryVec, {
        limit: 5,
        folderId: folder.id,
      });
      expect(hitsAfterDelete).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});
