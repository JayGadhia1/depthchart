import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { decodeBody } from '../../src/record/decode.js';

it('decodes gzip, deflate and br, and passes identity through (Review Focus 1)', () => {
  const raw = Buffer.from('{"a":1}');
  expect(decodeBody(gzipSync(raw), 'gzip').equals(raw)).toBe(true);
  expect(decodeBody(gzipSync(raw), 'x-gzip').equals(raw)).toBe(true);
  expect(decodeBody(deflateSync(raw), 'deflate').equals(raw)).toBe(true);
  expect(decodeBody(brotliCompressSync(raw), 'br').equals(raw)).toBe(true);
  expect(decodeBody(raw, undefined).equals(raw)).toBe(true);
  expect(decodeBody(raw, 'identity').equals(raw)).toBe(true);
});

it('undoes several encodings in reverse order', () => {
  const raw = Buffer.from('{"a":1}');
  expect(decodeBody(brotliCompressSync(gzipSync(raw)), 'gzip, br').equals(raw)).toBe(true);
});

it('rejects an encoding it does not know', () => {
  expect(() => decodeBody(Buffer.from('x'), 'compress')).toThrow();
});

it('rejects bytes that are not what the header says', () => {
  expect(() => decodeBody(Buffer.from('plain text'), 'gzip')).toThrow();
});

it('reads a compressed body that was cut before its end when asked to', () => {
  const raw = Buffer.from('data: one\n\ndata: [DONE]\n\n'.repeat(50));
  const gz = gzipSync(raw);
  const cut = gz.subarray(0, gz.length - 8); // the 8-byte gzip trailer never arrived
  expect(() => decodeBody(cut, 'gzip')).toThrow();
  expect(decodeBody(cut, 'gzip', { partial: true }).equals(raw)).toBe(true);
  const br = brotliCompressSync(raw);
  expect(decodeBody(br, 'br', { partial: true }).equals(raw)).toBe(true);
  expect(decodeBody(deflateSync(raw), 'deflate', { partial: true }).equals(raw)).toBe(true);
});
