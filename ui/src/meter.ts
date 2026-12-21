/**
 * How a model's answers compare with the starter's. Each answer is in exactly one of the five
 * counts; the meter draws the share that is the same as its length, so a model whose answers
 * are all the starter's fills it and one with none the same leaves it empty: a full bar never
 * stands for the furthest result. What the rest were is written beside it.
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

/**
 * The segments to draw for a bar `length` wide: one, the answers that are the same, from the
 * start, in proportion to all the answers (those not measured included); none when no answer is
 * the same. `_gap` is kept for the callers that pass it.
 */
export function meterSegments(counts: MeterCounts, _gap = 1, length = 100): MeterSegment[] {
  const total = counts.same + counts.differs + counts.flagged + counts.failed + Math.max(0, counts.notMeasured ?? 0);
  if (counts.same <= 0 || total <= 0) return [];
  return [{ kind: 'same', count: counts.same, x: 0, width: (counts.same / total) * length }];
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
