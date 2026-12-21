// depthchart demo sends the sample app's calls with fetch alone, since the package ships no SDK.
// They must be the calls `pnpm demo:calls` makes through the official SDKs, body for body.
import { afterEach, expect, it } from 'vitest';
import { runAll } from '../../examples/support-bot/src/run.js';
import type { SeenRequest } from '../../src/demo/fake.js';
import { PROMPTS } from '../../src/demo/prompts.js';
import { SAMPLE_CALLS, SAMPLE_LANES, SAMPLE_MODEL, sendSampleCalls } from '../../src/demo/send.js';
import { closedPort, readJson, startStack, waitFor, type Stack } from '../helpers.js';

const stacks: Stack[] = [];
afterEach(async () => {
  while (stacks.length > 0) await stacks.pop()!.close();
});

async function stack(): Promise<Stack> {
  const s = await startStack();
  stacks.push(s);
  return s;
}

/** What reached the provider: the method, the path and the body as JSON, in a fixed order (a few prompts go at once). */
const sent = (seen: SeenRequest[]) =>
  seen.map((req) => JSON.stringify({ method: req.method, url: req.url, body: JSON.parse(req.body.toString('utf8')) })).sort();

/** The prompts recorded, with their calls, once all `n` calls are in. */
async function recorded(s: Stack, n: number): Promise<Array<{ name: string; calls: number }>> {
  const groups = await waitFor(async () => {
    const list = await readJson(await s.api('/api/groups'));
    return list.reduce((total: number, g: { calls: number }) => total + g.calls, 0) === n ? list : null;
  }, 10_000);
  return groups.map((g: { name: string; calls: number }) => ({ name: g.name, calls: g.calls })).sort((a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name));
}

it('sends the 19 calls the sample app sends through the SDKs, body for body, and they make the same six prompts', async () => {
  expect(SAMPLE_CALLS).toBe(19);
  expect(SAMPLE_MODEL).toBe('fake-small');

  const sdk = await stack();
  const made = await runAll(
    { openaiBaseUrl: sdk.openaiUrl, anthropicBaseUrl: sdk.anthropicUrl, openaiKey: 'fake-key', anthropicKey: 'fake-key', openaiModel: 'fake-small', anthropicModel: 'fake-small' },
    () => undefined,
  );
  expect(made).toBe(19);

  const own = await stack();
  expect(await sendSampleCalls(own.app.url, { key: 'fake-key-for-a-test-only' })).toBe(19);

  expect(sent(own.fake.seen)).toEqual(sent(sdk.fake.seen));
  const prompts = await recorded(own, 19);
  expect(prompts).toEqual(await recorded(sdk, 19));
  expect(prompts.map((p) => p.calls).sort()).toEqual([2, 3, 3, 3, 4, 4]);
}, 30_000);

it('sends the key it is given, in each provider’s own header, and nothing else that could carry one', async () => {
  const s = await stack();
  const key = 'fake-key-for-a-test-only';
  await sendSampleCalls(s.app.url, { key });
  expect(s.fake.seen).toHaveLength(19);
  for (const req of s.fake.seen) {
    const anthropic = req.url === '/v1/messages';
    expect(anthropic ? req.headers['x-api-key'] : req.headers.authorization, req.url).toBe(anthropic ? key : `Bearer ${key}`);
    if (anthropic) expect(req.headers['anthropic-version']).toBe('2023-06-01');
    expect(req.body.toString('utf8')).not.toContain(key);
  }
  const anthropicCalls = PROMPTS.filter((p) => p.api === 'anthropic.messages').reduce((n, p) => n + p.inputs.length, 0);
  expect(s.fake.seen.filter((req) => req.url === '/v1/messages')).toHaveLength(anthropicCalls);
});

it('stops at a call that fails, saying which', async () => {
  const s = await stack();
  // a Depth Chart whose upstream is gone answers 502
  const gone = await stack();
  await gone.fake.close();
  await expect(sendSampleCalls(gone.app.url, { key: 'fake-key-for-a-test-only' })).rejects.toThrow(/^The [a-z-]+ call was answered with 502\.$/);
  // nothing listening at all
  await expect(sendSampleCalls(`http://127.0.0.1:${await closedPort()}`, { key: 'fake-key-for-a-test-only' })).rejects.toThrow(/^The [a-z-]+ call could not be sent: ECONNREFUSED$/);
  expect(s.fake.seen).toEqual([]);
});

it('sends a few prompts at once, each prompt’s calls in order, and counts each call as it is answered', async () => {
  const s = await stack();
  const counts: number[] = [];
  expect(await sendSampleCalls(s.app.url, { key: 'fake-key-for-a-test-only', onSent: (made) => counts.push(made) })).toBe(19);
  expect(counts).toEqual(Array.from({ length: 19 }, (_, i) => i + 1));
  expect(SAMPLE_LANES).toBe(3);
  // within each prompt, its inputs in the sample app's order
  const users = s.fake.seen.map((req) => JSON.parse(req.body.toString('utf8'))).map((body) => body.input ?? body.messages.at(-1).content);
  for (const prompt of PROMPTS) {
    const order = prompt.inputs.map((input) => users.indexOf(input));
    expect(order, prompt.name).toEqual([...order].sort((a, b) => a - b));
  }
});

it('stops when told to, sending nothing more', async () => {
  const s = await stack();
  const controller = new AbortController();
  controller.abort();
  await expect(sendSampleCalls(s.app.url, { key: 'fake-key-for-a-test-only', signal: controller.signal })).rejects.toThrow();
  expect(s.fake.seen).toEqual([]);
});
