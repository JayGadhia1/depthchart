import { expect, it } from 'vitest';
import { costDelta, TIME_GAP_MS, timeDelta, type Measured } from '../ui/src/comparison.js';
import { meterLabel, meterParts, meterSegments, type MeterCounts } from '../ui/src/meter.js';

const counts = (c: Partial<MeterCounts>): MeterCounts => ({ same: 0, differs: 0, flagged: 0, failed: 0, ...c });

// ---- the meter: how much of a model's answers are the same as the starter's, as the length of one bar

it('draws the share of answers that are the same as the bar’s length, the rest left as track', () => {
  expect(meterSegments(counts({ same: 19, differs: 4, flagged: 1 }))).toEqual([{ kind: 'same', count: 19, x: 0, width: (19 / 24) * 100 }]);
  expect(meterSegments(counts({ same: 41 }))).toEqual([{ kind: 'same', count: 41, x: 0, width: 100 }]);
  // answers not measured are part of the whole: they are not the same
  expect(meterSegments(counts({ same: 6, differs: 2, notMeasured: 2 }))[0].width).toBeCloseTo(60, 6);
});

it('draws nothing for 0 of N same: a bar that reads empty, never full, for the result furthest from the starter (test A 11)', () => {
  expect(meterSegments(counts({ differs: 7 }))).toEqual([]);
  expect(meterSegments(counts({ flagged: 3 }))).toEqual([]);
  expect(meterSegments(counts({ failed: 2, notMeasured: 1 }))).toEqual([]);
  expect(meterSegments(counts({}))).toEqual([]);
});

it('draws the small meter of a table row, 96 wide', () => {
  // 19 same, 4 differ, 1 flagged of 24
  expect(meterSegments(counts({ same: 19, differs: 4, flagged: 1 }), 1, 96)).toEqual([{ kind: 'same', count: 19, x: 0, width: 76 }]);
});

it('says what the bar shows, naming only the counts that are not zero', () => {
  expect(meterLabel(counts({ same: 19, differs: 4, flagged: 1 }))).toBe('19 same, 4 differ, 1 flagged');
  expect(meterLabel(counts({ same: 15, differs: 6, flagged: 2, failed: 1 }))).toBe('15 same, 6 differ, 2 flagged, 1 failed');
  expect(meterLabel(counts({ same: 41 }))).toBe('41 same');
  expect(meterLabel(counts({ same: 3, differs: 1, notMeasured: 2 }))).toBe('3 same, 1 differs, 2 not measured');
  expect(meterLabel(counts({}))).toBe('No answers yet');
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
