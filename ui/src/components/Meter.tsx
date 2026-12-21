import { meterLabel, meterSegments, type MeterCounts } from '../meter';

const WIDTH = 96;
const HEIGHT = 4;

/**
 * A model's answers against the starter's as one small bar: its length is the share that is
 * the same, the rest is track. The width is an SVG attribute worked out in meter.ts, never a
 * style. Where the counts are written beside it, pass `decorative`: it is hidden from a screen
 * reader, which reads the words.
 */
export function Meter({ decorative = false, ...counts }: MeterCounts & { decorative?: boolean }) {
  const name = decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': meterLabel(counts) };
  return (
    <svg className="meter" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" {...name}>
      {meterSegments(counts, 1, WIDTH).map((segment) => (
        <rect key={segment.kind} className="a" x={segment.x} width={segment.width} height={HEIGHT} />
      ))}
    </svg>
  );
}
