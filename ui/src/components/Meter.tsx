import { meterLabel, meterSegments, type MeterCounts, type MeterKind } from '../meter';

/** The colour class of each kind, in the order the bar draws them. */
const FILL: Record<MeterKind, string> = { same: 'a', differs: 'b', flagged: 'c', failed: 'd' };

const WIDTH = 96;
const HEIGHT = 4;

/**
 * A model's answers against the starter's as one small stacked bar: same, differs,
 * flagged, failed, left to right; answers not measured are left as track. The widths
 * are SVG attributes worked out in meter.ts, never a style. Where the counts are written
 * beside it, pass `decorative`: it is hidden from a screen reader, which reads the words.
 */
export function Meter({ decorative = false, ...counts }: MeterCounts & { decorative?: boolean }) {
  const name = decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': meterLabel(counts) };
  return (
    <svg className="meter" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" {...name}>
      {meterSegments(counts, 1, WIDTH).map((segment) => (
        <rect key={segment.kind} className={FILL[segment.kind]} x={segment.x} width={segment.width} height={HEIGHT} />
      ))}
    </svg>
  );
}
