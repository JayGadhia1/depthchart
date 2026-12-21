import { describe, expect, it } from 'vitest';
import { continues, indexConversations, rebuildConversation } from '../../src/replay/conversation.js';
import type { CallSummary, Recording } from '../../src/shared/types.js';
import type { StoredCall } from '../../src/store/store.js';

let clock = 0;

/** A recorded Responses call whose answer is `output`, with the id `responseId`. */
function call(id: string, body: Record<string, unknown>, responseId: string, output: unknown[], at?: string): Recording {
  return {
    version: 1,
    id,
    recordedAt: at ?? new Date(Date.UTC(2026, 11, 1) + clock++ * 1000).toISOString(),
    provider: 'openai',
    kind: 'openai.responses',
    upstream: 'https://api.openai.com/v1',
    path: '/responses',
    model: 'gpt-x',
    request: { headers: {}, body: { model: 'gpt-x', ...body } },
    response: { status: 200, streamed: false, body: { id: responseId, object: 'response', output } },
    timing: { firstByteMs: 1, totalMs: 2 },
    usage: null,
  };
}

const message = (id: string, text: string) => ({ type: 'message', id, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });

async function rebuild(target: Recording, recs: Recording[]) {
  const byId = new Map(recs.map((rec) => [rec.id, rec]));
  const readCall = async (id: string): Promise<StoredCall | null> => (byId.has(id) ? { recording: byId.get(id)!, kept: false } : null);
  const summaries = recs.map((rec) => ({ id: rec.id, kind: rec.kind, status: rec.response.status }) as CallSummary);
  return rebuildConversation(target, await indexConversations(summaries, readCall), readCall, false);
}

describe('continues', () => {
  it('is true for a Responses call that names an earlier response or one of its items, and false otherwise', () => {
    expect(continues(call('a', { previous_response_id: 'resp_1', input: 'x' }, 'r', []))).toBe(true);
    expect(continues(call('a', { input: [{ type: 'item_reference', id: 'msg_1' }] }, 'r', []))).toBe(true);
    expect(continues(call('a', { input: 'x' }, 'r', []))).toBe(false);
    expect(continues({ ...call('a', { previous_response_id: 'resp_1' }, 'r', []), kind: 'openai.chat' })).toBe(false);
  });
});

describe('rebuildConversation', () => {
  it('refuses an earlier answer that holds what cannot be sent again, such as a hosted tool’s call', () => {
    const first = call('a', { input: 'Search for it' }, 'resp_w1', [{ type: 'web_search_call', id: 'ws_1', status: 'completed' }, message('msg_w1', 'Found it.')]);
    const next = call('b', { previous_response_id: 'resp_w1', input: 'And?' }, 'resp_w2', [message('msg_w2', 'Done.')]);
    return expect(rebuild(next, [first, next])).resolves.toEqual({ ok: false, reason: 'an earlier answer holds a web_search_call item, which cannot be sent again' });
  });

  it('refuses a conversation that loops back on itself', async () => {
    const at = '2026-12-01T00:00:00.000Z';
    const a = call('a', { previous_response_id: 'resp_b', input: 'A' }, 'resp_a', [message('msg_a', 'a')], at);
    const b = call('b', { previous_response_id: 'resp_a', input: 'B' }, 'resp_b', [message('msg_b', 'b')], at);
    expect(await rebuild(a, [a, b])).toMatchObject({ ok: false, reason: expect.stringContaining('loops back on itself') });
  });

  it('takes a turn recorded before the call, never one recorded after it with the same id', async () => {
    const before = call('a', { input: 'Early' }, 'resp_same', [message('msg_e', 'Early answer.')]);
    const next = call('b', { previous_response_id: 'resp_same', input: 'Next' }, 'resp_n', [message('msg_n', 'Next answer.')]);
    const after = call('c', { input: 'Late' }, 'resp_same', [message('msg_l', 'Late answer.')]);
    const rebuilt = await rebuild(next, [before, next, after]);
    expect(rebuilt.ok && (rebuilt.rec.request.body as { input: unknown[] }).input).toEqual([
      { role: 'user', content: 'Early' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Early answer.' }] },
      { role: 'user', content: 'Next' },
    ]);
  });

  it('carries an earlier answer’s function calls, without the ids the provider keeps, and leaves the recording as it was', async () => {
    const first = call('a', { input: 'Where is order 7?' }, 'resp_f1', [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"id":7}', status: 'completed' }]);
    const next = call('b', { previous_response_id: 'resp_f1', input: [{ type: 'function_call_output', call_id: 'call_1', output: 'shipped' }] }, 'resp_f2', [message('msg_f2', 'It shipped.')]);
    const before = JSON.stringify(next);
    const rebuilt = await rebuild(next, [first, next]);
    expect(rebuilt.ok && rebuilt.rec.request.body).toEqual({
      model: 'gpt-x',
      input: [
        { role: 'user', content: 'Where is order 7?' },
        { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"id":7}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'shipped' },
      ],
    });
    expect(JSON.stringify(next)).toBe(before);
  });
});
