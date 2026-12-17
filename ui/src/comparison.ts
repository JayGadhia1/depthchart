/** What is measured about a model on a prompt: cost per 1,000 calls (null without a price) and median time. */
export interface Measured {
  costPer1k: number | null;
  /** The cost rests on token counts Depth Chart estimated. */
  costEstimated: boolean;
  medianMs: number | null;
}

/** A difference from the starter, written after the number: `good` is cheaper or faster, `bad` dearer or slower. */
export interface Delta {
  text: string;
  tone: 'good' | 'bad';
  /**
   * It rests on token counts Depth Chart estimated. The ~ is on the figure that does, not
   * before the sign ("~−60%" reads badly); the difference says so in its title instead.
   */
  estimated?: true;
}

/** "−26%" or "+19%": the change from `base`, rounded; null when it rounds to nothing or there is no base. */
function delta(value: number | null, base: number | null, estimated: boolean): Delta | null {
  if (value === null || base === null || base <= 0) return null;
  const pct = Math.round(((value - base) / base) * 100);
  if (pct === 0) return null;
  const change: Delta = pct < 0 ? { text: `−${-pct}%`, tone: 'good' } : { text: `+${pct}%`, tone: 'bad' };
  return estimated ? { ...change, estimated: true } : change;
}

/** The cost per 1,000 calls against the starter's, marked estimated when either rests on estimated token counts. */
export function costDelta(tried: Measured, starter: Measured | null): Delta | null {
  if (!starter) return null;
  return delta(tried.costPer1k, starter.costPer1k, tried.costEstimated || starter.costEstimated);
}

/**
 * Two median times closer than this are not compared: between two quick times a few
 * milliseconds of noise would read as a large share ("+100%").
 */
export const TIME_GAP_MS = 50;

/** The median time against the starter's; nothing when the two are within TIME_GAP_MS. */
export function timeDelta(tried: Measured, starter: Measured | null): Delta | null {
  if (!starter || tried.medianMs === null || starter.medianMs === null) return null;
  if (Math.abs(tried.medianMs - starter.medianMs) < TIME_GAP_MS) return null;
  return delta(tried.medianMs, starter.medianMs, false);
}
