// A server in demo mode (depthchart demo, pnpm demo:fake): the app is told it is the demo, the
// prices are the demo's own made-up ones whatever the folder holds, and replays go only to the
// demo's fake models. A server that is not the demo is as it was.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { DEMO_PRICES } from '../../src/demo/prices.js';
import { PRICES_FILE } from '../../src/replay/prices.js';
import { post, readJson, startStack, tmpDir, waitFor, type Stack } from '../helpers.js';

const SYSTEM = 'Extract the invoice fields from the text the user sends and answer with one strict JSON object.';

let s: Stack | undefined;
afterEach(async () => {
  await s?.close();
  s = undefined;
});

async function demoStack(dir?: string): Promise<Stack> {
  s = await startStack({ demo: { prices: DEMO_PRICES }, ...(dir && { dir }) });
  return s;
}

const api = async (path: string, body?: unknown) => {
  const res = await s!.api(path, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) });
  return { status: res.status, body: await readJson(res) };
};

/** Records two calls of one prompt on fake-small and returns its group's id. */
async function recorded(): Promise<string> {
  for (const n of [1, 2]) {
    const res = await post(
      `${s!.openaiUrl}/chat/completions`,
      { model: 'fake-small', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: `INVOICE ${n}` }] },
      { authorization: 'Bearer fake-key-for-a-test-only' },
    );
    expect(res.status).toBe(200);
  }
  const [group] = await waitFor(async () => {
    const groups = (await api('/api/groups')).body;
    return groups.length === 1 && groups[0].calls === 2 ? groups : null;
  });
  return group.id;
}

it('tells the app it is the demo, and a server that is not the demo that it is not', async () => {
  await demoStack();
  expect((await api('/api/state')).body.demo).toBe(true);
  await s!.close();
  s = await startStack();
  expect((await api('/api/state')).body.demo).toBe(false);
});

it('offers the demo’s fake models alone, each with its made-up price', async () => {
  await demoStack();
  const { models } = (await api('/api/models')).body;
  expect(models.map((m: { provider: string; model: string }) => `${m.provider}:${m.model}`).sort()).toEqual(Object.keys(DEMO_PRICES).sort());
  for (const m of models) {
    expect(m.model).toMatch(/^fake-/);
    expect(m).toMatchObject({ source: 'demo', priceCheck: null });
  }
  // a server that is not the demo offers Depth Chart's own table, as before
  await s!.close();
  s = await startStack();
  const own = (await api('/api/models')).body.models;
  expect(own.some((m: { source: string }) => m.source === 'bundled')).toBe(true);
  expect(own.some((m: { source: string }) => m.source === 'demo')).toBe(false);
});

it('estimates with the demo’s made-up prices, labelled as the demo’s, whatever prices the folder holds', async () => {
  const dir = await tmpDir();
  await mkdir(join(dir, 'depthchart'), { recursive: true });
  // a folder's own price for a demo model is not the demo's: it is not used
  await writeFile(join(dir, PRICES_FILE), JSON.stringify({ 'openai:fake-terse': { inputPerMTok: 900, outputPerMTok: 900, asOf: '2026-12-01' } }));
  await demoStack(dir);
  const groupId = await recorded();
  const estimate = await api('/api/runs/estimate', { groupId, targets: [{ provider: 'openai', model: 'fake-terse' }, { provider: 'anthropic', model: 'fake-wordy' }] });
  expect(estimate.status).toBe(200);
  for (const t of estimate.body.perTarget) {
    expect(t.price).toEqual({ source: 'demo', asOf: DEMO_PRICES[`${t.target.provider}:${t.target.model}`].asOf });
    // made up, not "not checked": there is nothing to check a made-up price against
    expect(t).toMatchObject({ priceCheck: null, priceWarning: null });
    expect(t.costUsd).toBeGreaterThan(0);
  }
  const terse = estimate.body.perTarget[0];
  const price = DEMO_PRICES['openai:fake-terse'];
  expect(terse.costUsd).toBeCloseTo((terse.inputTokens * price.inputPerMTok + terse.outputTokens * price.outputPerMTok) / 1_000_000, 12);
});

it('refuses to estimate a replay on a model that is not one of the demo’s, so no real name shows a fake answer', async () => {
  await demoStack();
  const groupId = await recorded();
  for (const target of [
    { provider: 'anthropic', model: 'claude-opus-5-5' },
    { provider: 'openai', model: 'gpt-5' },
    // the fake understands it, but it is not one of the demo's models
    { provider: 'openai', model: 'fake-terse-slow' },
  ]) {
    const refused = await api('/api/runs/estimate', { groupId, targets: [target] });
    expect(refused.status, target.model).toBe(400);
    expect(refused.body.error).toBe(`The demo replays on its own fake models only, and ${target.provider}:${target.model} is not one of them.`);
  }
  expect(s!.fake.seen.filter((req) => req.headers.authorization !== 'Bearer fake-key-for-a-test-only')).toEqual([]);
});

it('prices the run’s answers and the prompt’s board with the demo’s prices too', async () => {
  await demoStack();
  const groupId = await recorded();
  await s!.api('/api/keys', { method: 'POST', body: JSON.stringify({ provider: 'openai', key: 'fake-key-for-the-session-1' }) });
  const estimate = await api('/api/runs/estimate', { groupId, targets: [{ provider: 'openai', model: 'fake-terse' }] });
  const started = await api('/api/runs', { confirm: estimate.body.confirm });
  expect(started.status).toBe(202);
  const view = await waitFor(async () => {
    const current = (await api(`/api/runs/${started.body.id}`)).body;
    return current.run.status === 'running' ? null : current;
  }, 8000);
  expect(view.targets[0].price.source).toBe('demo');
  expect(view.targets[0].costPer1000).toBeGreaterThan(0);
  expect(view.baseline.price.source).toBe('demo');
  const [row] = (await api('/api/board')).body.rows;
  expect(row.starter.costPer1k).toBeGreaterThan(0);
  expect(row.strings[0].costPer1k).toBeGreaterThan(0);
});
