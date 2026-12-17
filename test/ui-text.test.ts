import { expect, it } from 'vitest';
import { formatSeconds, formatTokenPair, timeAgo } from '../ui/src/format.js';

// Local times, so that "yesterday" means the day before on this machine's calendar.
const now = new Date(2026, 11, 16, 15, 30);
const at = (day: number, hour: number, minute = 0, second = 0) => new Date(2026, 11, day, hour, minute, second).toISOString();

it('says how long ago something happened in minutes, then hours, on the same day', () => {
  expect(timeAgo(at(16, 15, 29, 40), now)).toBe('Just now');
  expect(timeAgo(at(16, 15, 28), now)).toBe('2 min ago');
  expect(timeAgo(at(16, 14, 31), now)).toBe('59 min ago');
  expect(timeAgo(at(16, 14, 20), now)).toBe('1 h ago');
  expect(timeAgo(at(16, 9, 0), now)).toBe('6 h ago');
});

it('says yesterday, then days ago, then the date', () => {
  expect(timeAgo(at(15, 10), now)).toBe('Yesterday');
  expect(timeAgo(at(13, 18), now)).toBe('3 days ago');
  expect(timeAgo(at(10, 9), now)).toBe('6 days ago');
  const older = new Date(2026, 11, 2, 9);
  expect(timeAgo(older.toISOString(), now)).toBe(older.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
  const lastYear = new Date(2025, 10, 20, 9);
  expect(timeAgo(lastYear.toISOString(), now)).toBe(
    lastYear.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }),
  );
});

it('counts minutes across midnight, and calls the previous calendar day yesterday', () => {
  const justAfterMidnight = new Date(2026, 11, 16, 0, 20);
  expect(timeAgo(at(15, 23, 50), justAfterMidnight)).toBe('30 min ago');
  expect(timeAgo(at(15, 21, 0), new Date(2026, 11, 16, 1, 30))).toBe('Yesterday');
});

it('treats a time slightly in the future as just now, and gives back a time it cannot read', () => {
  expect(timeAgo(at(16, 15, 33), now)).toBe('Just now');
  expect(timeAgo('not a time', now)).toBe('not a time');
});

it('shows a call’s time in seconds, with the precision a table can line up', () => {
  expect(formatSeconds(null)).toBe('–');
  expect(formatSeconds(1240)).toBe('1.24 s');
  expect(formatSeconds(440)).toBe('0.44 s');
  expect(formatSeconds(12_400)).toBe('12.4 s');
  expect(formatSeconds(75_000)).toBe('1 min 15 s');
});

it('shows a time under 0.1 s in milliseconds, so a quick answer does not read as 0.02 s', () => {
  expect(formatSeconds(0)).toBe('0 ms');
  expect(formatSeconds(20)).toBe('20 ms');
  expect(formatSeconds(99.4)).toBe('99 ms');
  expect(formatSeconds(100)).toBe('0.10 s');
  expect(formatSeconds(430)).toBe('0.43 s');
});

it('shows tokens in and out as a pair, marking estimates with ~', () => {
  expect(formatTokenPair(null)).toBe('–');
  expect(formatTokenPair({ inputTokens: 133, outputTokens: 23, estimated: false })).toBe('133 / 23');
  expect(formatTokenPair({ inputTokens: 41_280, outputTokens: 1_096, estimated: true })).toBe('~41,280 / ~1,096');
});
