import { randomBytes } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { main, type CliIo } from '../../src/cli.js';
import type { ServerEvent } from '../../src/shared/types.js';
import { post, readJson, startStack, waitFor, type Stack } from '../helpers.js';

// A replay from the command line is carried out by its own process. A browser open on the
// folder's server must still hear of it, while it runs and when it ends.

const KEY = `sk-cli-${randomBytes(12).toString('hex')}`;
const SYSTEM = 'You answer questions from customers of a small online shop. Keep answers short and polite.';

const stacks: Stack[] = [];
afterEach(async () => {
  while (stacks.length > 0) await stacks.pop()!.close();
});

function terminal(): CliIo {
  return { out: () => {}, err: () => {}, ask: async () => '', env: { OPENAI_API_KEY: KEY } };
}

it('a replay from the command line reaches an open page: its run is announced, and so is its end', async () => {
  const s = await startStack();
  stacks.push(s);
  for (let i = 0; i < 3; i += 1) {
    await post(`${s.openaiUrl}/chat/completions`, { model: 'fake-small', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: `Question ${i}` }] }, { authorization: 'Bearer app-key' });
  }
  const [group] = await waitFor(async () => {
    const groups = await readJson(await s.api('/api/groups'));
    return groups[0]?.calls === 3 ? groups : null;
  });

  const upstreams = ['--openai-upstream', s.fake.openaiBase, '--anthropic-upstream', s.fake.anthropicBase];
  expect(await main(['replay', group.id, '--dir', s.dir, '--on', 'openai:fake-other', '--yes', ...upstreams], terminal())).toBe(0);
  const [run] = await readJson(await s.api('/api/runs'));

  const runEvents = () => s.events.filter((e): e is Extract<ServerEvent, { type: 'run' }> => e.type === 'run' && e.runId === run.id);
  const ended = await waitFor(() => runEvents().find((e) => e.status === 'done'), 6000);
  expect(ended).toEqual({ type: 'run', runId: run.id, done: 3, total: 3, status: 'done' });
  // said once, not on every look at the folder
  await new Promise((resolve) => setTimeout(resolve, 2500));
  expect(runEvents().filter((e) => e.status === 'done')).toHaveLength(1);
});

it('a run the server carries out itself is not announced twice', async () => {
  const s = await startStack({ env: { OPENAI_API_KEY: KEY } });
  stacks.push(s);
  await post(`${s.openaiUrl}/chat/completions`, { model: 'fake-small', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: 'Question' }] }, { authorization: 'Bearer app-key' });
  const [group] = await waitFor(async () => {
    const groups = await readJson(await s.api('/api/groups'));
    return groups[0]?.calls === 1 ? groups : null;
  });
  const estimate = await readJson(await s.api('/api/runs/estimate', { method: 'POST', body: JSON.stringify({ groupId: group.id, targets: [{ provider: 'openai', model: 'fake-other' }] }) }));
  const run = await readJson(await s.api('/api/runs', { method: 'POST', body: JSON.stringify({ confirm: estimate.confirm }) }));
  await waitFor(() => s.events.some((e) => e.type === 'run' && e.runId === run.id && e.status === 'done'));
  await new Promise((resolve) => setTimeout(resolve, 2500));
  expect(s.events.filter((e) => e.type === 'run' && e.runId === run.id && e.status === 'done')).toHaveLength(1);
});
