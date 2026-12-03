import type { SearchSnippetPart } from "@vinxa/shared";

export interface RenderableSnippetPart {
  key: string;
  text: string;
  match: boolean;
}

/**
 * Normalizes server-provided snippet parts into keyed plain-text segments safe for direct
 * React text rendering without innerHTML.
 */
export function normalizeSnippetParts(
  parts: readonly SearchSnippetPart[],
): RenderableSnippetPart[] {
  const normalized: RenderableSnippetPart[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (!part.text) {
      continue;
    }
    const prev = normalized.at(-1);
    if (prev && prev.match === part.match) {
      prev.text += part.text;
    } else {
      normalized.push({
        key: `${i}-${part.match ? "m" : "p"}`,
        text: part.text,
        match: part.match,
      });
    }
  }
  return normalized;
}

/**
 * Builds the owner share URL from a share token and preferred base origin.
 */
export function buildOwnerShareUrl(shareToken: string, origin: string): string {
  return new URL(`/shared/${encodeURIComponent(shareToken)}`, origin).toString();
}
