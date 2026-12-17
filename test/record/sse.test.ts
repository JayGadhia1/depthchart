import { expect, it } from 'vitest';
import { SseParser, type SseEvent } from '../../src/record/sse.js';

const enc = (s: string) => new TextEncoder().encode(s);

it('parses events with names and multi-line data', () => {
  const p = new SseParser();
  expect(p.push(enc('event: a\ndata: 1\ndata: 2\n\n: comment\ndata: 3\n\n'))).toEqual([
    { event: 'a', data: '1\n2' },
    { data: '3' },
  ]);
});

it('accepts CRLF and bare CR line endings', () => {
  expect(new SseParser().push(enc('data: x\r\n\r\ndata: y\r\r'))).toEqual([{ data: 'x' }, { data: 'y' }]);
});

it('treats a CRLF split across two chunks as one line ending', () => {
  const p = new SseParser();
  const out = [...p.push(enc('data: x\r')), ...p.push(enc('\n\r')), ...p.push(enc('\ndata: y\n\n'))];
  expect(out).toEqual([{ data: 'x' }, { data: 'y' }]);
});

it('decodes multi-byte text split at any byte (Review Focus 3)', () => {
  const bytes = enc('data: {"t":"héllo 👋 日本語"}\n\n');
  const p = new SseParser();
  const out: SseEvent[] = [];
  for (const b of bytes) out.push(...p.push(Uint8Array.of(b)));
  expect(out).toEqual([{ data: '{"t":"héllo 👋 日本語"}' }]);
});

it('flushes a final event with no trailing blank line', () => {
  const p = new SseParser();
  expect(p.push(enc('data: last\n'))).toEqual([]);
  expect(p.end()).toEqual([{ data: 'last' }]);
});

it('ignores unknown fields and keeps a value with no leading space', () => {
  expect(new SseParser().push(enc('id: 7\nretry: 100\ndata:tight\n\n'))).toEqual([{ data: 'tight' }]);
});

it('does not dispatch an event that has a name but no data', () => {
  expect(new SseParser().push(enc('event: lonely\n\ndata: next\n\n'))).toEqual([{ data: 'next' }]);
});

it('parses a multi-megabyte stream with plain \\n line endings in linear time', () => {
  // what OpenAI and Anthropic send; a search for a \\r that never comes must not rescan the buffer per line
  const event = 'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"héllo wörld 👋 "}}\n\n';
  const big = enc(event.repeat(40_000)); // about 4 MB
  const p = new SseParser();
  const started = performance.now();
  const events = [...p.push(big), ...p.end()];
  const ms = performance.now() - started;
  expect(events).toHaveLength(40_000);
  expect(ms).toBeLessThan(1000);
});
