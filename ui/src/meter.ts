/**
 * How a model's answers compare with the starter's, as one stacked bar. Each answer is
 * in exactly one of the five counts; `notMeasured` is drawn as nothing, so its share of
 * the bar is left as empty track at the end.
 */
export interface MeterCounts {
  same: number;
  differs: number;
  flagged: number;
  failed: number;
  notMeasured?: number;
}

export type MeterKind = 'same' | 'differs' | 'flagged' | 'failed';

/** One drawn segment, in the units of the bar's width. */
export interface MeterSegment {
  kind: MeterKind;
  count: number;
  x: number;
  width: number;
}

const KINDS: readonly MeterKind[] = ['same', 'differs', 'flagged', 'failed'];

/**
 * The segments to draw, left to right, for a bar `length` wide with `gap` between segments.
 * A zero count draws nothing; with every count zero there is no segment at all.
 */
export function meterSegments(counts: MeterCounts, gap = 1, length = 100): MeterSegment[] {
  const drawn = KINDS.filter((kind) => counts[kind] > 0);
  const total = drawn.reduce((sum, kind) => sum + counts[kind], 0) + Math.max(0, counts.notMeasured ?? 0);
  if (drawn.length === 0) return [];
  const room = length - gap * (drawn.length - 1);
  const segments: MeterSegment[] = [];
  let x = 0;
  for (const kind of drawn) {
    const width = (counts[kind] / total) * room;
    segments.push({ kind, count: counts[kind], x, width });
    x += width + gap;
  }
  // with nothing left unmeasured the bar ends exactly at its end, whatever the rounding on the way
  if (!counts.notMeasured) {
    const last = segments[segments.length - 1];
    last.width = length - last.x;
  }
  return segments;
}

/** The legend: one entry per count that is not zero, in the bar's order. */
export function meterParts(counts: MeterCounts): Array<{ kind: MeterKind | 'notMeasured'; count: number; label: string }> {
  const parts: Array<{ kind: MeterKind | 'notMeasured'; count: number; label: string }> = [
    { kind: 'same', count: counts.same, label: 'same' },
    { kind: 'differs', count: counts.differs, label: counts.differs === 1 ? 'differs' : 'differ' },
    { kind: 'flagged', count: counts.flagged, label: 'flagged' },
    { kind: 'failed', count: counts.failed, label: 'failed' },
    { kind: 'notMeasured', count: counts.notMeasured ?? 0, label: 'not measured' },
  ];
  return parts.filter((part) => part.count > 0);
}

/** What the bar shows, in words, for a screen reader. */
export function meterLabel(counts: MeterCounts): string {
  const parts = meterParts(counts);
  if (parts.length === 0) return 'No answers yet';
  return parts.map((part) => `${part.count} ${part.label}`).join(', ');
}
