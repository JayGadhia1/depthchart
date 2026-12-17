import { expect, it } from 'vitest';
import { fieldControl } from '../ui/src/components/fieldControl.js';
import {
  flagLabel,
  formatCount,
  formatDuration,
  formatTokens,
  formatUsd,
  messageForStatus,
  priceNote,
  providerLabel,
  runHref,
} from '../ui/src/format.js';

it('tells the user to reload when the session token is no longer valid', () => {
  // an old tab after Depth Chart restarted: every request now answers 401
  expect(messageForStatus(401, 'missing or wrong session token')).toBe(
    'Depth Chart was restarted. Reload this page to reconnect.',
  );
  expect(messageForStatus(404, 'not found')).toBe('not found');
  expect(messageForStatus(500, undefined)).toBe('Request failed (500)');
});

it('marks estimated token counts with ~', () => {
  expect(formatTokens(null)).toBe('–');
  expect(formatTokens({ inputTokens: 12, outputTokens: 3, estimated: false })).toBe('12 in, 3 out');
  expect(formatTokens({ inputTokens: 12, outputTokens: 3, estimated: true })).toBe('~12 in, ~3 out');
  expect(formatTokens({ inputTokens: 41_280, outputTokens: 1_096, estimated: true })).toBe('~41,280 in, ~1,096 out');
});

it('links to a run, and to one call of a run, inside the app', () => {
  expect(runHref('20261216T120000000Z-0000abcd')).toBe('#/run/20261216T120000000Z-0000abcd');
  expect(runHref('r1', 'c/1')).toBe('#/run/r1/c%2F1');
});

it('shows dollars with enough digits to mean something for small amounts', () => {
  expect(formatUsd(0)).toBe('$0.00');
  expect(formatUsd(1234.567)).toBe('$1,234.57');
  expect(formatUsd(0.42)).toBe('$0.42');
  expect(formatUsd(0.4)).toBe('$0.40');
  expect(formatUsd(0.042)).toBe('$0.042');
  expect(formatUsd(0.0042)).toBe('$0.0042');
  expect(formatUsd(0.000423)).toBe('$0.00042');
  expect(formatUsd(0.0999)).toBe('$0.10');
  expect(formatUsd(0.0000001)).toBe('<$0.000001');
});

it('says "unknown" for a cost with no price, and marks one built on estimated tokens with ~', () => {
  expect(formatUsd(null)).toBe('unknown');
  expect(formatUsd(null, true)).toBe('unknown');
  expect(formatUsd(Number.NaN)).toBe('unknown');
  expect(formatUsd(1.5, true)).toBe('~$1.50');
  expect(formatUsd(0.0042, true)).toBe('~$0.0042');
});

it('shows durations in the unit that reads best', () => {
  expect(formatDuration(null)).toBe('–');
  expect(formatDuration(0)).toBe('0 ms');
  expect(formatDuration(840.4)).toBe('840 ms');
  expect(formatDuration(999.6)).toBe('1.0 s');
  expect(formatDuration(1234)).toBe('1.2 s');
  expect(formatDuration(12_345)).toBe('12 s');
  expect(formatDuration(59_400)).toBe('59 s');
  expect(formatDuration(59_600)).toBe('1 min');
  expect(formatDuration(125_000)).toBe('2 min 5 s');
});

it('counts with thousands separators', () => {
  expect(formatCount(1280)).toBe('1,280');
  expect(formatCount(7)).toBe('7');
});

it('names every flag in plain words, and never says worse', () => {
  const flags = [
    'failed', 'refused', 'truncated', 'empty', 'invalid-json', 'missing-keys', 'extra-keys',
    'different-tool', 'missing-tool-call', 'unexpected-tool-call', 'much-longer', 'much-shorter',
  ] as const;
  expect(flags.map(flagLabel)).toEqual([
    'failed', 'refused', 'cut off', 'empty', 'invalid JSON', 'missing keys', 'extra keys',
    'different tool', 'no tool call', 'unexpected tool call', 'much longer', 'much shorter',
  ]);
});

it('names providers and says where a price came from', () => {
  expect(providerLabel('openai')).toBe('OpenAI');
  expect(providerLabel('anthropic')).toBe('Anthropic');
  expect(providerLabel('google')).toBe('Google');
  expect(priceNote({ source: 'bundled', asOf: '2026-11-03' })).toBe('bundled price, checked 2026-11-03');
  expect(priceNote({ source: 'override', asOf: '2026-12-01' })).toBe('your price from depthchart/prices.json, 2026-12-01');
  expect(priceNote(null)).toBe('no price known; add one in depthchart/prices.json');
});

it('ties a field’s hint and error to its control, and marks a failing control invalid', () => {
  expect(fieldControl('f1', false, false)).toEqual({ id: 'f1' });
  expect(fieldControl('f1', true, false)).toEqual({ id: 'f1', 'aria-describedby': 'f1-hint' });
  expect(fieldControl('f1', true, true)).toEqual({ id: 'f1', 'aria-describedby': 'f1-hint f1-error', 'aria-invalid': true });
  expect(fieldControl('f1', false, true)).toEqual({ id: 'f1', 'aria-describedby': 'f1-error', 'aria-invalid': true });
});
