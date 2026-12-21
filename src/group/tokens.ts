// One segmenter for the process: making one costs more than segmenting a prompt.
// A fixed locale, so every machine splits the same text into the same words.
export const segmenter = new Intl.Segmenter('en', { granularity: 'word' });

/**
 * Lowercased word-like segments, so languages written without spaces split into
 * words too. Stops after `limit` words, for callers that only need to count to it.
 */
export function words(text: string, limit = Infinity): string[] {
  const out: string[] = [];
  for (const { segment, isWordLike } of segmenter.segment(text)) {
    if (!isWordLike) continue;
    out.push(segment.toLowerCase());
    if (out.length >= limit) break;
  }
  return out;
}
