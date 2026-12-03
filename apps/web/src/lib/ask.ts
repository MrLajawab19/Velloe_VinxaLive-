/**
 * Builds a deep link to a specific meeting transcript segment anchor.
 */
export function buildAskSourceHref(meetingId: string, idx: number): string {
  const safeIdx = Number.isInteger(idx) && idx >= 0 ? idx : 0;
  return `/meetings/${encodeURIComponent(meetingId)}#seg-${safeIdx}`;
}

/**
 * Parses a URL hash such as "#seg-12" into a non-negative integer segment index.
 */
export function parseSegmentHashIdx(hash: string): number | null {
  const trimmed = hash.trim();
  const match = /^#?seg-(\d+)$/.exec(trimmed);
  if (!match) {
    return null;
  }
  const value = Number.parseInt(match[1] ?? "", 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  return value;
}
