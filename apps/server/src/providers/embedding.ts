import { tokenizeAskWords } from "../ask/ask.js";

export interface EmbeddingProvider {
  readonly name: string;
  readonly model: string;
  embed(texts: readonly string[], signal?: AbortSignal): Promise<Float32Array[]>;
}

export const MOCK_EMBEDDING_DIMENSIONS = 64;

/**
 * Normalizes a vector in-place to unit L2 length (zeros stay zero).
 */
export function normalizeVectorL2(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i]!;
    sumSq += v * v;
  }
  if (sumSq <= 0) {
    return vec;
  }
  const invNorm = 1 / Math.sqrt(sumSq);
  for (let i = 0; i < vec.length; i += 1) {
    vec[i] = vec[i]! * invNorm;
  }
  return vec;
}

function fnv1aHash(token: string, seed = 2166136261): number {
  let hash = seed >>> 0;
  for (let i = 0; i < token.length; i += 1) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Deterministic offline embedding provider using 64-dim Unicode token + trigram signed feature hashing.
 * Zero network calls, reproducible in tests and CI, preserves Devanagari combining marks.
 */
export class MockEmbeddingProvider implements EmbeddingProvider {
  readonly name = "mock";
  readonly model = "mock-feature-hash-64";

  async embed(texts: readonly string[]): Promise<Float32Array[]> {
    return texts.map((text) => {
      const vec = new Float32Array(MOCK_EMBEDDING_DIMENSIONS);
      const words = tokenizeAskWords(text);
      for (const word of words) {
        const idx = fnv1aHash(word) % MOCK_EMBEDDING_DIMENSIONS;
        const sign = (fnv1aHash(word, 0x811c9dc5 ^ 0x9e3779b9) & 1) === 0 ? 1 : -1;
        vec[idx] = vec[idx]! + sign * 2.0;

        const chars = Array.from(word);
        if (chars.length >= 4) {
          for (let i = 0; i <= chars.length - 3; i += 1) {
            const tri = chars.slice(i, i + 3).join("");
            const triIdx = fnv1aHash(`#${tri}`) % MOCK_EMBEDDING_DIMENSIONS;
            const triSign = (fnv1aHash(tri, 0x517cc1b7) & 1) === 0 ? 1 : -1;
            vec[triIdx] = vec[triIdx]! + triSign * 0.75;
          }
        }
      }
      return normalizeVectorL2(vec);
    });
  }
}
