import { expect, it } from 'vitest';
import { costDelta, TIME_GAP_MS, timeDelta, type Measured } from '../ui/src/comparison.js';
import { meterLabel, meterParts, meterSegments, type MeterCounts } from '../ui/src/meter.js';

const counts = (c: Partial<MeterCounts>): MeterCounts => ({ same: 0, differs: 0, flagged: 0, failed: 0, ...c });

// ---- the meter: a model's answers as one stacked bar, same / differs / flagged / failed

it('draws each kind in proportion, with a gap between segments, filling the bar', () => {
  const segments = meterSegments(counts({ same: 19, differs: 4, flagged: 1 }));
  expect(segments.map((s) => s.kind)).toEqual(['same', 'differs', 'flagged']);
  expect(segments[0].x).toBe(0);
  for (let i = 1; i < segments.length; i++) {
    expect(segments[i].x).toBeCloseTo(segments[i - 1].x + segments[i - 1].width + 1, 6);
  }
  const last = segments[segments.length - 1];
  expect(last.x + last.width).toBeCloseTo(100, 6);
  // widths and gaps add up to the whole bar
  expect(segments.reduce((sum, s) => sum + s.width, 0) + (segments.length - 1) * 1).toBeCloseTo(100, 6);
  // each width is in proportion to its count
  const perAnswer = segments.map((s) => s.width / s.count);
  for (const value of perAnswer) expect(value).toBeCloseTo(perAnswer[0], 6);
});

it('takes the gap between segments as a parameter', () => {
  const segments = meterSegments(counts({ same: 15, differs: 6, flagged: 2, failed: 1 }), 0.8);
  expect(segments).toHaveLength(4);
  expect(segments[1].x - (segments[0].x + segments[0].width)).toBeCloseTo(0.8, 6);
  expect(segments.reduce((sum, s) => sum + s.width, 0) + 3 * 0.8).toBeCloseTo(100, 6);
});

it('fills the bar with a single count that is not zero', () => {
  expect(meterSegments(counts({ differs: 7 }))).toEqual([{ kind: 'differs', count: 7, x: 0, width: 100 }]);
  expect(meterSegments(counts({ same: 41 }))).toEqual([{ kind: 'same', count: 41, x: 0, width: 100 }]);
});

it('draws nothing for a zero count, and no segment at all when every count is zero', () => {
  expect(meterSegments(counts({ same: 3, failed: 1 })).map((s) => s.kind)).toEqual(['same', 'failed']);
  expect(meterSegments(counts({}))).toEqual([]);
  expect(meterSegments(counts({ notMeasured: 4 }))).toEqual([]);
});

it('leaves the share that was not measured as empty track at the end', () => {
  const segments = meterSegments(counts({ same: 6, differs: 2, notMeasured: 2 }));
  expect(segments).toHaveLength(2);
  const end = segments[1].x + segments[1].width;
  // two of ten answers were not measured: a fifth of the bar (less the one gap) stays empty
  expect(end).toBeCloseTo(100 - (2 / 10) * 99, 6);
  expect(segments[0].width / 6).toBeCloseTo(segments[1].width / 2, 6);
});

it('says what the bar shows, naming only the counts that are not zero', () => {
  expect(meterLabel(counts({ same: 19, differs: 4, flagged: 1 }))).toBe('19 same, 4 differ, 1 flagged');
  expect(meterLabel(counts({ same: 15, differs: 6, flagged: 2, failed: 1 }))).toBe('15 same, 6 differ, 2 flagged, 1 failed');
  expect(meterLabel(counts({ same: 41 }))).toBe('41 same');
  expect(meterLabel(counts({ same: 3, differs: 1, notMeasured: 2 }))).toBe('3 same, 1 differs, 2 not measured');
  expect(meterLabel(counts({}))).toBe('No answers yet');
});

it('draws the small meter of a table row: 96 wide with a gap of 1', () => {
  // the mockup's first row: 19 same, 4 differ, 1 flagged of 24
  const segments = meterSegments(counts({ same: 19, differs: 4, flagged: 1 }), 1, 96);
  expect(segments[0].x).toBe(0);
  const last = segments[segments.length - 1];
  expect(last.x + last.width).toBeCloseTo(96, 6);
  expect(segments.reduce((sum, s) => sum + s.width, 0) + 2).toBeCloseTo(96, 6);
});

it('gives the legend one entry per count that is not zero, in the bar’s order', () => {
  expect(meterParts(counts({ same: 11, differs: 9, failed: 1, notMeasured: 3 }))).toEqual([
    { kind: 'same', count: 11, label: 'same' },
    { kind: 'differs', count: 9, label: 'differ' },
    { kind: 'failed', count: 1, label: 'failed' },
    { kind: 'notMeasured', count: 3, label: 'not measured' },
  ]);
  expect(meterParts(counts({ differs: 1 }))).toEqual([{ kind: 'differs', count: 1, label: 'differs' }]);
  expect(meterParts(counts({}))).toEqual([]);
});

// ---- the differences written after a cost and a time, in a row of the Models tab

const starter: Measured = { costPer1k: 0.42, costEstimated: false, medianMs: 1240 };
const backup = (b: Partial<Measured>): Measured => ({ costPer1k: null, costEstimated: false, medianMs: null, ...b });

it('compares with a free starter by time only, since a cost difference from nothing has no percentage', () => {
  expect(costDelta(backup({ costPer1k: 0.1 }), { ...starter, costPer1k: 0 })).toBeNull();
  expect(timeDelta(backup({ medianMs: 868 }), { ...starter, costPer1k: 0 })).toEqual({ text: '−30%', tone: 'good' });
});

it('writes the cost difference from the starter as a signed percentage', () => {
  expect(costDelta(backup({ costPer1k: 0.31 }), starter)).toEqual({ text: '−26%', tone: 'good' });
  expect(costDelta(backup({ costPer1k: 0.47 }), starter)).toEqual({ text: '+12%', tone: 'bad' });
  // resting on estimated counts: no ~ before the sign, which the figure it rests on already carries
  expect(costDelta(backup({ costPer1k: 0.31, costEstimated: true }), starter)).toEqual({ text: '−26%', tone: 'good', estimated: true });
  expect(costDelta(backup({ costPer1k: 0.31 }), { ...starter, costEstimated: true })).toEqual({ text: '−26%', tone: 'good', estimated: true });
  // no difference, or nothing to compare: nothing is written
  expect(costDelta(backup({ costPer1k: 0.42 }), starter)).toBeNull();
  expect(costDelta(backup({ costPer1k: null }), starter)).toBeNull();
  expect(costDelta(backup({ costPer1k: 0.31 }), { ...starter, costPer1k: null })).toBeNull();
  expect(costDelta(backup({ costPer1k: 0.31 }), null)).toBeNull();
});

it('writes the time difference from the starter as a signed percentage', () => {
  expect(timeDelta(backup({ medianMs: 820 }), starter)).toEqual({ text: '−34%', tone: 'good' });
  expect(timeDelta(backup({ medianMs: 1480 }), starter)).toEqual({ text: '+19%', tone: 'bad' });
  expect(timeDelta(backup({ medianMs: 1240 }), starter)).toBeNull();
  expect(timeDelta(backup({ medianMs: null }), starter)).toBeNull();
  expect(timeDelta(backup({ medianMs: 820 }), { ...starter, medianMs: 0 })).toBeNull();
});

it('writes no time difference under 50 ms, however large a share of a quick time it is', () => {
  expect(TIME_GAP_MS).toBe(50);
  const quick: Measured = { costPer1k: null, costEstimated: false, medianMs: 5 };
  // 5 ms against 10 ms would read "+100%", and mean nothing
  expect(timeDelta(backup({ medianMs: 10 }), quick)).toBeNull();
  expect(timeDelta(backup({ medianMs: 54 }), quick)).toBeNull();
  expect(timeDelta(backup({ medianMs: 55 }), quick)).toEqual({ text: '+1000%', tone: 'bad' });
  // 40 ms either side of a 1.24 s starter
  expect(timeDelta(backup({ medianMs: 1200 }), starter)).toBeNull();
  expect(timeDelta(backup({ medianMs: 1280 }), starter)).toBeNull();
  expect(timeDelta(backup({ medianMs: 1290 }), starter)).toEqual({ text: '+4%', tone: 'bad' });
});
