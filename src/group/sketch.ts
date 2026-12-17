import type { WordCounts } from './match.js';

// Which earlier system prompts a new one could be like, without comparing it with each.
//
// A prompt's words (a repeated word once per repeat, as the similarity counts them) are
// summed up by MinHash: for each of 128 fixed hash functions, the smallest hash among them.
// Two prompts agree on any one of these with a chance equal to their Jaccard similarity,
// and the 0.8 Dice threshold is a Jaccard similarity of 2/3. The 128 values go in 32 bands
// of 4, and prompts that agree on a whole band are candidates. A pair right at the
// threshold shares no band about 1 time in 1,000; a pair 86% alike, 1 in 250,000. Every
// candidate is then compared word for word, so no call is ever grouped that the full
// comparison would keep apart.
//
// Those odds hold while bands are short, and the grouper keeps at most 16 groups in a band
// (BAND_GROUPS). When many prompts share a large block of text, such as fixed instructions
// between per-user details, their bands fill with the first prompts made, and a later call
// can miss the prompt it belongs to and start one of its own. Measured with per-user prompts
// about 86% alike and 72% like other users': about 1 call in 300, so 13 extra prompts at
// 1,500 users and 29 at 4,000. Without the cap none are split, but loading takes about a
// minute instead of seconds at those sizes. Naming such prompts with x-depthchart-prompt
// avoids it.

const BANDS = 32;
const ROWS = 4;
const HASHES = BANDS * ROWS;
/**
 * Candidates whose values agree less than this are not compared word for word. A pair at
 * the threshold agrees on 2/3 of them; falling below 0.45 is 5 standard deviations away.
 */
const LIKELY = 0.45;

// Fixed multipliers and offsets from a fixed seed: every machine and every start computes
// the same values, so a restart groups the same way.
const MULTIPLY = new Uint32Array(HASHES);
const ADD = new Uint32Array(HASHES);
let state = 0x2545f491;
const next = () => {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return state >>> 0;
};
for (let i = 0; i < HASHES; i += 1) {
  MULTIPLY[i] = next() | 1;
  ADD[i] = next();
}

/** FNV-1a over the word, with which repeat it is mixed in, then a finaliser so near words land far apart. */
function hashWord(word: string, repeat: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < word.length; i += 1) h = Math.imul(h ^ word.charCodeAt(i), 0x01000193);
  h ^= Math.imul(repeat, 0x9e3779b9);
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}

export function signatureOf(words: WordCounts): Uint32Array {
  const signature = new Uint32Array(HASHES).fill(0xffffffff);
  for (const [word, count] of words.counts) {
    for (let repeat = 1; repeat <= count; repeat += 1) {
      const h = hashWord(word, repeat);
      for (let i = 0; i < HASHES; i += 1) {
        const value = (Math.imul(h, MULTIPLY[i]) + ADD[i]) >>> 0;
        if (value < signature[i]) signature[i] = value;
      }
    }
  }
  return signature;
}

/** One key per band. Two prompts share a key when they agree on that band (or, rarely, by chance: candidates are checked). */
export function bandKeysOf(signature: Uint32Array): number[] {
  const keys: number[] = [];
  for (let band = 0; band < BANDS; band += 1) {
    let h = Math.imul(band + 1, 0x9e3779b9);
    for (let i = band * ROWS; i < (band + 1) * ROWS; i += 1) {
      h = Math.imul(h ^ signature[i], 0x85ebca6b);
      h ^= h >>> 15;
    }
    keys.push(h >>> 0);
  }
  return keys;
}

/** Could two prompts be similar enough to be worth comparing word for word? */
export function likelySimilar(a: Uint32Array, b: Uint32Array): boolean {
  let agree = 0;
  for (let i = 0; i < HASHES; i += 1) if (a[i] === b[i]) agree += 1;
  return agree >= LIKELY * HASHES;
}
