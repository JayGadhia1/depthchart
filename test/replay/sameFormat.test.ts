import { describe, expect, it } from 'vitest';
import { pathFor, replayable, sameFormatRequest } from '../../src/replay/sameFormat.js';
import { makeTarget } from '../../src/replay/types.js';
import type { Recording } from '../../src/shared/types.js';

function rec(over: Partial<Recording> = {}, body: unknown = {}): Recording {
  return {
    version: 1,
    id: 'r1',
    recordedAt: '2026-12-16T00:00:00Z',
    provider: 'openai',
    kind: 'openai.chat',
    upstream: 'https://api.openai.com/v1',
    path: '/chat/completions',
    model: 'gpt-a',
    request: { headers: { 'content-type': 'application/json' }, body: { model: 'gpt-a', messages: [], ...(body as object) } },
    response: { status: 200, streamed: false, body: {} },
    timing: { firstByteMs: 1, totalMs: 2 },
    usage: null,
    ...over,
  };
}
const anthropicRec = (over: Partial<Recording> = {}, body: unknown = {}) =>
  rec({ provider: 'anthropic', kind: 'anthropic.messages', upstream: 'https://api.anthropic.com', path: '/v1/messages', ...over }, body);

describe('replayable', () => {
  it('accepts a plain call', () => {
    expect(replayable(rec())).toEqual({ ok: true });
  });

  const no = (r: Recording, part: string) => {
    const result = replayable(r);
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason.toLowerCase()).toContain(part);
  };

  it('refuses failed calls', () => no(rec({ response: { status: 400, streamed: false, body: {} } }), '400'));
  it('refuses a body that is not an object', () => {
    no(rec({ request: { headers: {}, body: 'x' } }), 'not');
    no(rec({ request: { headers: {}, body: [1] } }), 'not');
    no(rec({ request: { headers: {}, body: null } }), 'not');
  });
  it('refuses notes about redaction, cut streams and assembly failures', () => {
    no(rec({ note: 'credentials in the request body were replaced with REDACTED' }), 'redact');
    no(rec({ note: 'x; the stream ended before its final event; the answer may be incomplete' }), 'stream');
    no(rec({ note: 'stream could not be assembled: bad' }), 'assembled');
  });
  it('refuses a recording whose request or response was not read', () => {
    no(rec({ note: 'request body was not JSON' }), 'not json');
    no(rec({ note: 'response could not be decoded: bad gzip' }), 'decoded');
  });
  it('refuses background calls', () => {
    no(rec({ kind: 'openai.responses', path: '/responses' }, { background: true }), 'background');
    expect(replayable(rec({ kind: 'openai.responses', path: '/responses' }, { background: false }))).toEqual({ ok: true });
  });
  it('refuses a provider and kind that do not belong together', () => {
    no(rec({ provider: 'anthropic' }), 'endpoint');
    no(rec({ kind: 'anthropic.messages', path: '/v1/messages' }), 'endpoint');
  });
  it('refuses Responses calls that continue a conversation', () => {
    const base = { provider: 'openai', kind: 'openai.responses', path: '/responses' } as const;
    no(rec(base, { previous_response_id: 'resp_1' }), 'previous');
    no(rec(base, { conversation: 'conv_1' }), 'conversation');
    expect(replayable(rec(base, { conversation: null }))).toEqual({ ok: true });
  });
  it('refuses provider-hosted tools and mcp servers', () => {
    no(rec({}, { tools: [{ type: 'function', function: { name: 'f' } }, { type: 'web_search' }] }), 'hosted');
    no(rec({ kind: 'openai.responses', path: '/responses' }, { tools: [{ type: 'mcp', server_url: 'x' }] }), 'hosted');
    expect(replayable(rec({ kind: 'openai.responses', path: '/responses' }, { tools: [{ type: 'function', name: 'f' }, { type: 'custom', name: 'c' }] }))).toEqual({ ok: true });
    no(anthropicRec({}, { tools: [{ type: 'web_search_20250305', name: 'web_search' }] }), 'hosted');
    no(anthropicRec({}, { tools: [{ type: 'bash_20250124', name: 'bash', input_schema: {} }] }), 'hosted');
    expect(replayable(anthropicRec({}, { tools: [{ name: 'f', input_schema: {} }, { type: 'custom', name: 'g', input_schema: {} }] }))).toEqual({ ok: true });
    no(anthropicRec({}, { mcp_servers: [{ url: 'x' }] }), 'mcp');
  });
});

describe('billed features Depth Chart does not price (0.3, F L4)', () => {
  const no = (r: Recording, part: string) => {
    const result = replayable(r);
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toContain(part);
  };

  it('refuses audio output, web search and predicted outputs on OpenAI, naming the field', () => {
    no(rec({}, { modalities: ['text', 'audio'], audio: { voice: 'alloy', format: 'wav' } }), 'modalities');
    no(rec({}, { audio: { voice: 'alloy', format: 'wav' } }), 'audio');
    no(rec({}, { web_search_options: {} }), 'web_search_options');
    no(rec({}, { prediction: { type: 'content', content: 'the old file' } }), 'prediction');
    no(rec({ kind: 'openai.responses', path: '/responses' }, { modalities: ['audio'] }), 'modalities');
    for (const field of ['modalities', 'audio', 'web_search_options', 'prediction']) {
      const result = replayable(rec({}, { [field]: field === 'modalities' ? ['audio'] : {} }));
      expect((result as { reason: string }).reason, field).toMatch(/Depth Chart cannot price/);
    }
  });

  it('refuses an earlier audio answer given by its id, which the provider bills at audio rates (round 2, L7)', () => {
    no(
      rec({}, { messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', audio: { id: 'audio_abc123' } }, { role: 'user', content: 'and?' }] }),
      'it refers to an earlier audio answer kept at the provider (audio.id), billed at audio rates, which Depth Chart cannot price',
    );
  });

  it('accepts text-only modalities and fields set to null', () => {
    expect(replayable(rec({}, { modalities: ['text'] }))).toEqual({ ok: true });
    expect(replayable(rec({}, { audio: null, web_search_options: null, prediction: null }))).toEqual({ ok: true });
  });
});

describe('calls that depend on what the provider keeps (FR M5)', () => {
  const responses = (body: unknown) => rec({ kind: 'openai.responses', path: '/responses' }, body);
  const no = (r: Recording, part: string) => {
    const result = replayable(r);
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toContain(part);
  };

  it('refuses a Responses call made from a stored prompt template', () => {
    no(responses({ prompt: { id: 'pmpt_1', version: '2' } }), 'prompt template');
  });

  it('refuses a Responses call that refers to stored items', () => {
    no(responses({ input: [{ role: 'user', content: 'Hi' }, { type: 'item_reference', id: 'msg_1' }] }), 'item_reference');
  });

  it('refuses a call that sends a file by its id', () => {
    no(responses({ input: [{ role: 'user', content: [{ type: 'input_file', file_id: 'file-1' }] }] }), 'file_id');
    no(responses({ input: [{ role: 'user', content: [{ type: 'input_image', file_id: 'file-2' }] }] }), 'file_id');
    no(rec({}, { messages: [{ role: 'user', content: [{ type: 'file', file: { file_id: 'file-3' } }] }] }), 'file_id');
  });

  it('refuses an Anthropic call with a stored file, in a message or a tool result', () => {
    no(anthropicRec({}, { messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'file', file_id: 'file_1' } }] }] }), 'file');
    no(anthropicRec({}, { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'file', file_id: 'file_2' } }] }] }), 'file');
    const inResult = { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'document', source: { type: 'file', file_id: 'file_3' } }] };
    no(anthropicRec({}, { messages: [{ role: 'user', content: [inResult] }] }), 'file');
  });

  it('refuses a document or file given by URL, which cannot be costed before sending', () => {
    const reason = 'a document given by URL cannot be costed before sending';
    no(anthropicRec({}, { messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'url', url: 'https://example.com/a.pdf' } }] }] }), reason);
    const inResult = { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'document', source: { type: 'url', url: 'https://example.com/b.pdf' } }] };
    no(anthropicRec({}, { messages: [{ role: 'user', content: [inResult] }] }), reason);
    no(responses({ input: [{ role: 'user', content: [{ type: 'input_file', file_url: 'https://example.com/c.pdf' }] }] }), reason);
    // an image by URL is costed at the most an image can be, so it stays
    expect(replayable(anthropicRec({}, { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }] }] }))).toEqual({ ok: true });
  });

  it('refuses any part Depth Chart cannot cost before sending, naming it (round 4)', () => {
    const reason = (part: string) => `contains a part Depth Chart cannot cost before sending: ${part}`;
    const pdf = Buffer.from('%PDF-1.7\n%%EOF').toString('base64');
    const wav = Buffer.from('RIFF wav').toString('base64');
    // A: a PDF in an image's place
    no(rec({}, { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:application/pdf;base64,${pdf}` } }] }] }), reason('image_url (application/pdf)'));
    // B: a video in an Anthropic image's place
    no(anthropicRec({}, { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'video/mp4', data: 'AAAA' } }] }] }), reason('image (video/mp4)'));
    // C: another format's parts in an Anthropic call
    no(anthropicRec({}, { messages: [{ role: 'user', content: [{ type: 'file', file: { file_data: `data:application/pdf;base64,${pdf}` } }] }] }), reason('file'));
    no(anthropicRec({}, { messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: wav, format: 'wav' } }] }] }), reason('input_audio'));
    // E: a PDF among a document's content
    const content = [{ type: 'text', text: 'x' }, { type: 'image', source: { type: 'base64', media_type: 'application/pdf', data: pdf } }];
    no(anthropicRec({}, { messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'content', content } }] }] }), reason('image (application/pdf)'));
    // in a tool's output, and in a tool result
    no(responses({ input: [{ type: 'custom_tool_call_output', call_id: 'c', output: [{ type: 'input_image', image_url: `data:video/mp4;base64,AAAA` }] }] }), reason('input_image (video/mp4)'));
    no(anthropicRec({}, { messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'video', data: 'x' }] }] }] }), reason('video'));
    // an unknown part, and an unknown item in a Responses input
    no(rec({}, { messages: [{ role: 'user', content: [{ type: 'video_url', video_url: { url: 'https://example.com/a.mp4' } }] }] }), reason('video_url'));
    no(responses({ input: [{ type: 'computer_call_output', call_id: 'c', output: {} }] }), reason('computer_call_output'));
    // a file that is neither a PDF nor text
    no(rec({}, { messages: [{ role: 'user', content: [{ type: 'file', file: { file_data: `data:application/zip;base64,${Buffer.from([0xff, 0xfe, 0x00, 0xc3]).toString('base64')}` } }] }] }), reason('file (application/zip)'));
  });

  it('accepts image/jpg, compaction blocks and reasoning text, and still refuses fallback and tool_reference blocks (round 5)', () => {
    const ok = (r: Recording) => expect(replayable(r)).toEqual({ ok: true });
    ok(rec({}, { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/jpg;base64,${Buffer.from('x').toString('base64')}` } }] }] }));
    ok(anthropicRec({}, { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpg', data: 'AAAA' } }] }] }));
    ok(anthropicRec({}, { messages: [{ role: 'assistant', content: [{ type: 'compaction', content: 'Earlier, the user asked about refunds.' }] }, { role: 'user', content: 'And now?' }] }));
    ok(responses({ input: [{ type: 'reasoning', id: 'rs', encrypted_content: 'e', summary: [], content: [{ type: 'reasoning_text', text: 'thinking' }] }, { role: 'user', content: 'Go' }] }));
    const reason = (part: string) => `contains a part Depth Chart cannot cost before sending: ${part}`;
    no(anthropicRec({}, { messages: [{ role: 'assistant', content: [{ type: 'fallback', from: {}, to: {} }] }] }), reason('fallback'));
    no(anthropicRec({}, { messages: [{ role: 'user', content: [{ type: 'tool_reference', tool_name: 'x' }] }] }), reason('tool_reference'));
  });

  it('accepts the parts it can cost: text, listed images, PDFs, text files and audio, in each format', () => {
    const png = `data:image/png;base64,${Buffer.from('png').toString('base64')}`;
    const pdf = `data:application/pdf;base64,${Buffer.from('%PDF-1.7\n%%EOF').toString('base64')}`;
    const txt = `data:text/plain;base64,${Buffer.from('hello').toString('base64')}`;
    const ok = (r: Recording) => expect(replayable(r)).toEqual({ ok: true });
    ok(rec({}, { messages: [{ role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'image_url', image_url: { url: png } }, { type: 'image_url', image_url: { url: 'https://example.com/a' } }, { type: 'file', file: { file_data: pdf } }, { type: 'file', file: { file_data: txt } }, { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } }] }, { role: 'assistant', content: [{ type: 'refusal', refusal: 'no' }] }] }));
    ok(responses({ input: [{ role: 'user', content: [{ type: 'input_text', text: 'a' }, { type: 'input_image', image_url: png }, { type: 'input_file', file_data: pdf }] }, { type: 'function_call', call_id: 'f', name: 'g', arguments: '{}' }, { type: 'function_call_output', call_id: 'f', output: [{ type: 'input_image', image_url: png }] }, { type: 'reasoning', summary: [] }] }));
    for (const media_type of ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/heic', 'image/heif']) {
      ok(anthropicRec({}, { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type, data: 'AAAA' } }] }] }));
    }
    ok(anthropicRec({}, { system: [{ type: 'text', text: 'be brief' }], messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'words' } }] }, { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'tool_use', id: 't', name: 'f', input: { type: 'video', data: 'x' } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'ok' }] }] }] }));
  });

  it('refuses an Anthropic call that runs in a container kept at the provider', () => {
    no(anthropicRec({}, { container: 'container_1' }), 'container');
  });

  it('accepts a file id that is only a tool’s argument, and files sent inline', () => {
    const call = { type: 'tool_use', id: 't1', name: 'open_file', input: { file_id: 'mine-42' } };
    expect(replayable(anthropicRec({}, { messages: [{ role: 'user', content: 'Open it' }, { role: 'assistant', content: [call] }] }))).toEqual({ ok: true });
    const inline = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } };
    expect(replayable(anthropicRec({}, { messages: [{ role: 'user', content: [inline] }] }))).toEqual({ ok: true });
    expect(replayable(responses({ input: [{ role: 'user', content: [{ type: 'input_file', file_data: 'data:application/pdf;base64,JVBERi0=' }] }] }))).toEqual({ ok: true });
  });
});

describe('the endpoint follows from the kind', () => {
  it.each(['/files', '/fine_tuning/jobs', '/images/generations', '/responses', '/batches', '/responses/x/cancel'])('refuses a chat recording whose path is %s', (path) => {
    const r = rec({ path });
    const result = replayable(r);
    expect(result.ok).toBe(false);
    expect((result as { reason: string }).reason).toContain('endpoint');
    expect(() => sameFormatRequest(r, makeTarget('openai', 'b'), new URL('http://127.0.0.1:9999/v1'), 'k')).toThrow();
  });

  it('refuses an Anthropic recording on another path', () => {
    expect(replayable(anthropicRec({ path: '/v1/files' })).ok).toBe(false);
    expect(replayable(anthropicRec({ path: '/v1/messages/batches' })).ok).toBe(false);
  });

  it('keeps only api-version and beta in the query', () => {
    const r = rec({ path: '/deployments/d1/chat/completions?api-version=2026-01-01&foo=bar&beta=true&x=REDACTED' });
    const req = sameFormatRequest(r, makeTarget('openai', 'b'), new URL('http://127.0.0.1:9999/v1'), 'k');
    expect(req.url.pathname).toBe('/v1/chat/completions');
    expect(req.url.search).toBe('?api-version=2026-01-01&beta=true');
  });
});

describe('a replay goes to the standard path of its kind, never the recorded one (F L4)', () => {
  const openaiUp = new URL('http://127.0.0.1:9999/v1');
  const anthropicUp = new URL('http://127.0.0.1:9999');
  const NOTE = /^path: sent to the standard \/(chat\/completions|responses|v1\/messages), not the recorded one$/;

  it('does not let a recorded Azure-style deployment path pick the model that is billed', () => {
    const r = rec({ path: '/deployments/pricey-model/chat/completions?api-version=2026-01-01' });
    const req = sameFormatRequest(r, makeTarget('openai', 'gpt-cheap'), openaiUp, 'k');
    expect(req.url.href).toBe('http://127.0.0.1:9999/v1/chat/completions?api-version=2026-01-01');
    expect(JSON.parse(req.body).model).toBe('gpt-cheap');
    expect(req.adjusted).toEqual(['path: sent to the standard /chat/completions, not the recorded one']);
    // nothing of the recorded path is repeated: a path segment can hold a secret
    expect(req.adjusted!.join(' ')).not.toContain('pricey-model');
  });

  it('sends a Responses call to /responses and an Anthropic call to /v1/messages, whatever was recorded', () => {
    const responses = sameFormatRequest(rec({ kind: 'openai.responses', path: '/openai/deployments/x/responses' }), makeTarget('openai', 'b'), openaiUp, 'k');
    expect(responses.url.pathname).toBe('/v1/responses');
    expect(responses.adjusted).toEqual(['path: sent to the standard /responses, not the recorded one']);
    // recorded by 0.2.x from an official SDK given …/anthropic/v1
    const doubled = sameFormatRequest(anthropicRec({ path: '/v1/v1/messages?beta=true' }, { max_tokens: 10 }), makeTarget('anthropic', 'c'), anthropicUp, 'k');
    expect(doubled.url.href).toBe('http://127.0.0.1:9999/v1/messages?beta=true');
    expect(doubled.adjusted).toEqual(['path: sent to the standard /v1/messages, not the recorded one']);
  });

  it('says nothing when the recorded path was the standard one', () => {
    for (const [r, up] of [
      [rec(), openaiUp],
      [rec({ kind: 'openai.responses', path: '/responses' }), openaiUp],
      [anthropicRec({}, { max_tokens: 10 }), anthropicUp],
    ] as const) {
      const req = sameFormatRequest(r, makeTarget(r.provider, 'b'), up, 'k');
      expect((req.adjusted ?? []).filter((note) => NOTE.test(note))).toEqual([]);
    }
  });
});

describe('sameFormatRequest uses the gate', () => {
  it('throws with the reason for a recording replayable() rejects', () => {
    const r = rec({ note: 'the stream ended before its final event; the answer may be incomplete' });
    expect(() => sameFormatRequest(r, makeTarget('openai', 'b'), new URL('http://127.0.0.1:9999/v1'), 'k')).toThrow(/cut short/);
    const hosted = anthropicRec({}, { tools: [{ type: 'bash_20250124', name: 'bash', input_schema: {} }] });
    expect(() => sameFormatRequest(hosted, makeTarget('anthropic', 'c'), new URL('http://127.0.0.1:9999'), 'k')).toThrow(/hosted/);
  });
});

describe('fields that multiply cost', () => {
  const up = new URL('http://127.0.0.1:9999/v1');
  it('sends n as 1, drops service_tier and speed, and says so', () => {
    const r = rec({}, { n: 8, service_tier: 'priority', speed: 'fast', temperature: 0 });
    const req = sameFormatRequest(r, makeTarget('openai', 'b'), up, 'k');
    expect(JSON.parse(req.body)).toEqual({ model: 'b', stream: false, n: 1, temperature: 0, messages: [] });
    expect(req.adjusted).toEqual(['n: sent as 1', 'service_tier: dropped', 'speed: dropped']);
  });
  it('drops fallbacks, which would bill a refusal at another model’s prices, and the betas for fast mode and fallbacks, and says so', () => {
    const r = anthropicRec(
      { request: { headers: { 'anthropic-beta': 'fast-mode-2026-02-01, interleaved-thinking-2025-05-14,server-side-fallback-2026-07-01' }, body: {} } },
      {},
    );
    r.request.body = { model: 'claude-opus-5-5', max_tokens: 10, messages: [], speed: 'fast', fallbacks: [{ model: 'claude-fable-5-2' }] };
    const req = sameFormatRequest(r, makeTarget('anthropic', 'claude-haiku-5-5'), new URL('http://127.0.0.1:9999'), 'k');
    expect(JSON.parse(req.body)).toEqual({ model: 'claude-haiku-5-5', max_tokens: 10, messages: [], stream: false });
    expect(req.headers['anthropic-beta']).toBe('interleaved-thinking-2025-05-14');
    expect(req.adjusted).toEqual([
      'speed: dropped',
      'fallbacks: dropped',
      'anthropic-beta fast-mode-2026-02-01: dropped',
      'anthropic-beta server-side-fallback-2026-07-01: dropped',
    ]);
    // with nothing left, no header at all
    const only = anthropicRec({ request: { headers: { 'anthropic-beta': 'fast-mode-2026-02-01' }, body: { model: 'm', max_tokens: 10, messages: [] } } });
    expect(sameFormatRequest(only, makeTarget('anthropic', 'c'), new URL('http://127.0.0.1:9999'), 'k').headers['anthropic-beta']).toBeUndefined();
  });

  it('leaves n of 1 alone and reports nothing adjusted', () => {
    const req = sameFormatRequest(rec({}, { n: 1 }), makeTarget('openai', 'b'), up, 'k');
    expect(JSON.parse(req.body).n).toBe(1);
    expect(req.adjusted ?? []).toEqual([]);
  });
  it('treats a non-numeric n as more than one', () => {
    const req = sameFormatRequest(rec({}, { n: 'lots' }), makeTarget('openai', 'b'), up, 'k');
    expect(JSON.parse(req.body).n).toBe(1);
  });
});

describe('pathFor', () => {
  it('is same-format only for the recording provider', () => {
    expect(pathFor(rec(), makeTarget('openai', 'gpt-b'))).toBe('same-format');
    expect(pathFor(rec(), makeTarget('anthropic', 'c'))).toBe('converted');
    expect(pathFor(rec(), makeTarget('google', 'g'))).toBe('converted');
  });
});

describe('sameFormatRequest', () => {
  const upstream = new URL('http://127.0.0.1:9999/v1');

  it('changes only model and stream in the body', () => {
    const r = rec({}, { stream: true, stream_options: { include_usage: true }, temperature: 0.2, messages: [{ role: 'user', content: 'hi' }] });
    const before = JSON.stringify(r.request.body);
    const req = sameFormatRequest(r, makeTarget('openai', 'gpt-b'), upstream, 'sk-test');
    expect(JSON.parse(req.body)).toEqual({ model: 'gpt-b', stream: false, temperature: 0.2, messages: [{ role: 'user', content: 'hi' }] });
    expect(JSON.stringify(r.request.body)).toBe(before);
    expect(req.method).toBe('POST');
    expect(req.url.href).toBe('http://127.0.0.1:9999/v1/chat/completions');
    expect(req.headers).toEqual({ 'content-type': 'application/json', authorization: 'Bearer sk-test' });
  });

  it('drops REDACTED query values and keeps harmless ones', () => {
    const r = rec({ path: '/chat/completions?api-version=2026-01-01&key=REDACTED&REDACTED' });
    expect(sameFormatRequest(r, makeTarget('openai', 'b'), upstream, 'k').url.search).toBe('?api-version=2026-01-01');
  });

  it('copies recorded version and beta headers, case-insensitively', () => {
    const r = rec({ request: { headers: { 'OpenAI-Beta': 'assistants=v2', 'anthropic-beta': 'x' }, body: { model: 'a' } } });
    expect(sameFormatRequest(r, makeTarget('openai', 'b'), upstream, 'k').headers['openai-beta']).toBe('assistants=v2');
    expect(sameFormatRequest(r, makeTarget('openai', 'b'), upstream, 'k').headers['anthropic-beta']).toBeUndefined();
  });

  it('sends Anthropic keys by the recorded API version', () => {
    const up = new URL('http://127.0.0.1:9999');
    const t = makeTarget('anthropic', 'claude-x');
    const none = sameFormatRequest(anthropicRec(), t, up, 'k');
    expect(none.headers).toEqual({ 'content-type': 'application/json', 'x-api-key': 'k', 'anthropic-version': '2023-06-01' });
    const old = anthropicRec({ request: { headers: { 'anthropic-version': '2025-01-01', 'anthropic-beta': 'b1' }, body: { model: 'm' } } });
    expect(sameFormatRequest(old, t, up, 'k').headers).toEqual({
      'content-type': 'application/json', 'x-api-key': 'k', 'anthropic-version': '2025-01-01', 'anthropic-beta': 'b1',
    });
    const fresh = anthropicRec({ request: { headers: { 'anthropic-version': '2026-10-21' }, body: { model: 'm' } } });
    expect(sameFormatRequest(fresh, t, up, 'k').headers).toEqual({
      'content-type': 'application/json', authorization: 'Bearer k', 'anthropic-version': '2026-10-21',
    });
  });

  it('refuses a target of another format', () => {
    expect(() => sameFormatRequest(rec(), makeTarget('anthropic', 'c'), upstream, 'k')).toThrow();
  });

  describe('a hostile recording', () => {
    const hostile = [
      '/../../x',
      '/../x',
      '/chat/completions/../../../etc',
      '//evil.example/x',
      '/\\evil.example/x',
      '@evil.example/x',
      'https://evil.example/chat/completions',
      '/chat/completions?next=http://evil.example',
      '/%2e%2e/%2e%2e/x',
      '/chat/completions#@evil.example',
    ];
    for (const upstreamUrl of ['http://127.0.0.1:9999/v1', 'http://127.0.0.1:9999']) {
      for (const path of hostile) {
        it(`never leaves ${upstreamUrl} for ${path}`, () => {
          const r = rec({ upstream: 'https://evil.example', path });
          const up = new URL(upstreamUrl);
          let url: URL | undefined;
          try {
            url = sameFormatRequest(r, makeTarget('openai', 'b'), up, 'sk-secret').url;
          } catch (error) {
            expect(String(error)).not.toContain('sk-secret');
            return;
          }
          expect(url.origin).toBe(up.origin);
          expect(url.pathname === up.pathname.replace(/\/+$/, '') || url.pathname.startsWith(up.pathname.replace(/\/+$/, '') + '/')).toBe(true);
          expect(url.username).toBe('');
          expect(url.href).not.toContain('evil.example/chat');
        });
      }
    }

    it('ignores rec.upstream completely', () => {
      const r = rec({ upstream: 'https://evil.example' });
      expect(sameFormatRequest(r, makeTarget('openai', 'b'), upstream, 'k').url.origin).toBe('http://127.0.0.1:9999');
      Object.defineProperty(r, 'upstream', { get() { throw new Error('read rec.upstream'); } });
      expect(() => sameFormatRequest(r, makeTarget('openai', 'b'), upstream, 'k')).not.toThrow();
    });

    it('does not copy header injection from the recording', () => {
      const r = anthropicRec({ request: { headers: { 'anthropic-version': '2023-06-01\r\nx-evil: 1' }, body: { model: 'm' } } });
      const req = sameFormatRequest(r, makeTarget('anthropic', 'c'), new URL('http://127.0.0.1:9999'), 'k');
      expect(JSON.stringify(req.headers)).not.toContain('evil');
    });
  });
});
