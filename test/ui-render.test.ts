import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { BoardRow, CallSummary, GroupSummary, ListedRun, RunFile, RunView } from '../src/shared/types.js';
import { TILDE_NOTE } from '../ui/src/format.js';

// Screens drawn to markup, without a browser. Components are loaded by path at run time:
// the type-check of test/ does not compile JSX.
const group = () => import('../ui/src/pages/Group.tsx' as string);
const runPage = () => import('../ui/src/pages/Run.tsx' as string);
const runsPage = () => import('../ui/src/pages/Runs.tsx' as string);
const draw = (component: unknown, props: Record<string, unknown>) => renderToStaticMarkup(createElement(component as never, props as never));

const now = new Date('2026-12-16T15:30:00Z');
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---- a failed list says so, instead of loading forever

const RESTARTED = 'Depth Chart was restarted. Reload this page to reconnect.';

it('says why the runs could not be read, rather than loading for ever', async () => {
  const { RunsTable } = await runsPage();
  const html = draw(RunsTable, { runs: null, error: RESTARTED, now, withPrompt: true });
  expect(html).toContain(RESTARTED);
  expect(html).not.toContain('Loading');
});

// ---- the empty screen

it('names the x-depthchart-prompt header in one line of the empty screen, and nowhere else in the app (0.3.0)', async () => {
  const { Home } = await import('../ui/src/pages/Home.tsx' as string);
  const state = {
    recording: true,
    dir: '/tmp/p',
    port: 4664,
    baseUrls: { openai: 'http://127.0.0.1:4664/openai/v1', anthropic: 'http://127.0.0.1:4664/anthropic' },
    upstreams: { openai: 'https://api.openai.com/v1', anthropic: 'https://api.anthropic.com', google: 'https://generativelanguage.googleapis.com/v1beta' },
    calls: 0,
    fromRepository: 0,
    bytes: 0,
    version: '0.3.0',
  };
  const html = draw(Home, { state, prompts: [], boardKey: '', now });
  expect(html.split('x-depthchart-prompt')).toHaveLength(2);
  expect(html).toContain('Calls are grouped by prompt. To name a prompt yourself, send the <code>x-depthchart-prompt</code> header with its calls.');
  // one line in the app's own words: no other screen says it again
  const { readdir, readFile } = await import('node:fs/promises');
  // as / on every system, Windows too
  const files = (await readdir('ui/src', { recursive: true })).map((f) => f.replaceAll('\\', '/')).filter((f) => /\.tsx?$/.test(f));
  const saying = [];
  for (const file of files) if ((await readFile(`ui/src/${file}`, 'utf8')).includes('x-depthchart-prompt')) saying.push(file);
  expect(saying).toEqual(['pages/Home.tsx']);
});

// ---- the Models tab

const groupSummary: GroupSummary = { id: 'g1', name: 'Summarize', kind: 'openai.chat', calls: 24, kept: 0, lastSeen: '2026-12-16T15:28:00Z', models: ['gpt-5-mini'] };
const string = (over: Partial<BoardRow['strings'][number]> = {}): BoardRow['strings'][number] => ({
  target: { provider: 'anthropic', model: 'claude-haiku-5-5' },
  runId: 'r1',
  finishedAt: '2026-12-16T15:18:00Z',
  total: 24,
  same: 19,
  differs: 4,
  flagged: 1,
  failed: 0,
  notMeasured: 0,
  costPer1k: 0.31,
  costEstimated: false,
  medianMs: 820,
  again: false,
  medianChange: null,
  changeRange: null,
  ...over,
});
const boardRow = (over: Partial<BoardRow> = {}): BoardRow => ({
  groupId: 'g1',
  name: 'Summarize',
  calls: 24,
  kept: 0,
  lastSeen: '2026-12-16T15:28:00Z',
  starter: { provider: 'openai', model: 'gpt-5-mini', otherModels: 0, costPer1k: 0.42, costEstimated: false, medianMs: 1240 },
  strings: [string()],
  ...over,
});

it('says what ~ means once on the Models tab when a cost is marked with it, and not otherwise', async () => {
  const { ModelsTab } = await group();
  const plain = boardRow();
  expect(draw(ModelsTab, { row: plain, rows: [plain], error: '', group: groupSummary, now, onReplay: () => undefined })).not.toContain(TILDE_NOTE);
  const estimated = boardRow({ strings: [string({ costEstimated: true }), string({ runId: 'r2', costEstimated: true })] });
  const html = draw(ModelsTab, { row: estimated, rows: [estimated], error: '', group: groupSummary, now, onReplay: () => undefined });
  expect(html.split(TILDE_NOTE)).toHaveLength(2);
});

it('writes a cost difference resting on estimated counts without a ~ before its sign, and says so in its title', async () => {
  const { ModelsTab } = await group();
  const row = boardRow({ starter: { provider: 'openai', model: 'gpt-5-mini', otherModels: 0, costPer1k: 0.42, costEstimated: true, medianMs: 1240 } });
  const html = draw(ModelsTab, { row, rows: [row], error: '', group: groupSummary, now, onReplay: () => undefined });
  expect(html).toContain('~$0.42');
  expect(html).toContain('<span class="delta good" title="Rests on token counts Depth Chart estimated">−26%</span>');
  expect(html).not.toMatch(/~[−+]\d/);
});

it('hides the meter from a screen reader where its counts are written beside it', async () => {
  const { ModelsTab } = await group();
  const row = boardRow();
  const html = draw(ModelsTab, { row, rows: [row], error: '', group: groupSummary, now, onReplay: () => undefined });
  const meter = html.match(/<svg class="meter"[^>]*>/)![0];
  expect(meter).toContain('aria-hidden="true"');
  expect(meter).not.toContain('role="img"');
  expect(html).toContain('19 of 24 same');
});

// ---- a model's provider, where two models share an id

const twins = () =>
  boardRow({
    starter: { provider: 'openai', model: 'fake-small', otherModels: 0, costPer1k: 0.42, costEstimated: false, medianMs: 1240 },
    strings: [
      string({ target: { provider: 'anthropic', model: 'fake-small' } }),
      string({ runId: 'r2', target: { provider: 'openai', model: 'fake-terse' } }),
      string({ runId: 'r3', target: { provider: 'google', model: 'fake-terse' } }),
      string({ runId: 'r4', target: { provider: 'openai', model: 'fake-wordy' } }),
    ],
  });

it('shows a model’s provider on the Models tab where its id is the starter’s or another model’s', async () => {
  const { ModelsTab } = await group();
  const row = twins();
  const html = draw(ModelsTab, { row, rows: [row], error: '', group: groupSummary, now, onReplay: () => undefined });
  expect(html).toMatch(/>fake-small<\/a><span class="t3 prov">Anthropic<\/span>/);
  expect(html).toMatch(/>fake-terse<\/a><span class="t3 prov">OpenAI<\/span>/);
  expect(html).toMatch(/>fake-terse<\/a><span class="t3 prov">Google<\/span>/);
  expect(html).toMatch(/>fake-wordy<\/a><\/td>/);
});

it('shows the closest model’s provider on the list of prompts where the starter has its id', async () => {
  const { PromptsTable } = await import('../ui/src/pages/Home.tsx' as string);
  const html = draw(PromptsTable, { rows: [twins(), boardRow({ groupId: 'g2' })], error: '', now });
  expect(html).toMatch(/<span class="mono">fake-small<\/span><span class="t3 prov">Anthropic<\/span>/);
  expect(html).toMatch(/<span class="mono">claude-haiku-5-5<\/span><span class="t3 num">/);
});

it('shows each model’s provider in a run’s list entry where two of its models share an id', async () => {
  const { RunsTable } = await runsPage();
  const run: RunFile = {
    ...runFile,
    targets: [
      { id: 'openai-fake-small', provider: 'openai', model: 'fake-small' },
      { id: 'google-fake-small', provider: 'google', model: 'fake-small' },
      { id: 'openai-fake-terse', provider: 'openai', model: 'fake-terse' },
    ],
  };
  const html = draw(RunsTable, { runs: [run], now, withPrompt: true });
  expect(html).toContain('fake-small<span class="t3 prov">OpenAI</span>, fake-small<span class="t3 prov">Google</span>, fake-terse</td>');
});

// ---- the Calls tab

const call = (over: Partial<CallSummary> = {}): CallSummary => ({
  id: 'c1',
  recordedAt: '2026-12-16T15:27:00Z',
  kind: 'openai.chat',
  model: 'gpt-5-mini',
  status: 200,
  streamed: false,
  preview: 'Where is my order?',
  usage: { inputTokens: 124, outputTokens: 23, estimated: false },
  totalMs: 1310,
  groupId: 'g1',
  kept: false,
  ...over,
});

// ---- a prompt's page after a merge

const groupPage = (over: Record<string, unknown>) => ({
  id: 'g1',
  tab: 'runs',
  replay: false,
  state: null,
  groups: [groupSummary],
  runs: [],
  tick: 0,
  boardKey: '',
  now,
  ...over,
});
const listedRun = (id: string, groupId: string, heldBy: string | null): ListedRun => ({
  version: 1,
  id,
  createdAt: '2026-12-16T15:00:00Z',
  groupId,
  groupName: 'Parcels',
  callIds: ['c1'],
  targets: [{ id: 'openai-fake-terse', provider: 'openai', model: 'fake-terse' }],
  status: 'done',
  counts: { total: 1, ok: 1, error: 0, cannotReplay: 0, cancelled: 0 },
  heldBy,
});

it('lists on a prompt’s Runs tab the runs of a prompt merged into it, and not runs it no longer holds', async () => {
  const { Group } = await group();
  const html = draw(Group, groupPage({ runs: [listedRun('merged-in', 'g0', 'g1'), listedRun('moved-out', 'g1', 'g9')] }));
  expect(html).toContain('#/run/merged-in');
  expect(html).not.toContain('#/run/moved-out');
});

it('does not say a prompt’s recordings were deleted before asking the server where it went', async () => {
  const { Group } = await group();
  const html = draw(Group, groupPage({ id: 'g0', groups: [groupSummary] }));
  expect(html).not.toContain('recordings were deleted');
  expect(html).toContain('Loading…');
});

it('shows a Model column when the prompt’s calls used more than one model', async () => {
  const { CallsTab } = await group();
  const one = draw(CallsTab, { groupId: 'g1', calls: [call(), call({ id: 'c2' })], tick: 0, now });
  expect(one).not.toMatch(/<th[^>]*>Model<\/th>/);
  const two = draw(CallsTab, { groupId: 'g1', calls: [call(), call({ id: 'c2', model: 'gpt-5-nano' })], tick: 0, now });
  expect(two).toMatch(/<th[^>]*>Model<\/th>/);
  expect(two).toContain('gpt-5-nano');
});

it('says what ~ means once on the Calls tab when a token count is estimated', async () => {
  const { CallsTab } = await group();
  expect(draw(CallsTab, { groupId: 'g1', calls: [call()], tick: 0, now })).not.toContain(TILDE_NOTE);
  const html = draw(CallsTab, { groupId: 'g1', calls: [call({ usage: { inputTokens: 124, outputTokens: 23, estimated: true } })], tick: 0, now });
  expect(html).toContain('~124 / ~23');
  expect(html.split(TILDE_NOTE)).toHaveLength(2);
});

// ---- the run's grid

const TERSE = { id: 'openai-fake-terse', provider: 'openai' as const, model: 'fake-terse' };
const runFile: RunFile = {
  version: 1,
  id: 'r1',
  createdAt: '2026-12-16T15:00:00Z',
  groupId: 'g1',
  groupName: 'Support answer',
  callIds: ['c1'],
  targets: [TERSE],
  status: 'done',
  counts: { total: 1, ok: 0, error: 1, cannotReplay: 0, cancelled: 0 },
};
const runView = (over: Partial<RunView> = {}): RunView => ({
  run: runFile,
  baseline: { model: 'fake-model', provider: 'openai', calls: 1, ok: 1, costUsd: 0.001, costPer1000: 0.42, medianMs: 1240, p95Ms: 3100, estimated: false, price: null, fastMode: 0 },
  targets: [
    { target: TERSE, ok: 0, same: 0, differs: 0, flagged: 0, notMeasured: 0, failed: 1, cannotReplay: 0, costUsd: null, costPer1000: 0.31, medianMs: 820, p95Ms: 1900, estimated: false, price: null, firstError: null, medianChange: null, changeRange: null },
  ],
  compare: { chosen: null, mode: 'whole', choices: [] },
  rows: [
    {
      callId: 'c1',
      preview: 'Where is my order?',
      recordedAt: '2026-12-16T14:00:00Z',
      baseline: { text: 'It ships today.', toolCalls: [], finish: 'stop' },
      results: [{ targetId: TERSE.id, status: 'error', reason: 'rate limited', answer: null, change: null, costUsd: null, estimated: false, totalMs: 300, notCarriedOver: [], libraryWarnings: [] }],
    },
  ],
  ...over,
});

it('says when the call in the address is not part of the run', async () => {
  const { RunGrid } = await runPage();
  expect(draw(RunGrid, { view: runView(), status: 'done', callId: 'c1' })).not.toContain('That call is not part of this run.');
  expect(draw(RunGrid, { view: runView(), status: 'done', callId: 'nope' })).toContain('That call is not part of this run.');
});

it('sums the grid up in labelled rows, one figure per cell, the p95 time in the median’s title', async () => {
  const { RunGrid } = await runPage();
  const html = draw(RunGrid, { view: runView(), status: 'done' });
  expect(html).toContain('<tr class="sum first"><td>Cost per 1,000 calls</td>');
  expect(html).toContain('<td title="p95 3.10 s">1.24 s</td>');
  expect(html).toContain('<td title="p95 1.90 s">0.82 s<span class="delta good">−34%</span></td>');
  expect(html).toContain('<tr class="sum last"><td>Same</td><td class="t3">recorded, 1 call</td><td>0 of 1</td></tr>');
  // "p95" is no longer written out in every cell (test A 12)
  expect(html).not.toMatch(/>p95 /);
});

it('gives the grid fixed columns, cuts a long header or call short with its whole text in a title, and scrolls in its pane', async () => {
  const { RunGrid } = await runPage();
  const html = draw(RunGrid, { view: runView(), status: 'done' });
  expect(html).toContain('<table class="grid n2" aria-label="Answers per call"><colgroup><col/><col class="mc"/><col class="mc"/></colgroup>');
  expect(html).toContain('<th class="m" title="fake-terse on OpenAI">fake-terse</th>');
  expect(html).toContain('<td class="call" title="Where is my order?">Where is my order?</td>');
  const { readFile } = await import('node:fs/promises');
  const css = await readFile('ui/src/styles/components.css', 'utf8');
  expect(css).toMatch(/\.grid\s*\{[^}]*table-layout:\s*fixed/);
  expect(css).toMatch(/\.grid col\.mc\s*\{[^}]*width:\s*188px/);
  // the call keeps at least 240 px: the table's least width grows with its columns
  for (const [n, width] of [[2, 616], [3, 804], [4, 992], [5, 1180]]) expect(css).toContain(`.grid.n${n} { min-width: ${width}px; }`);
  expect(css).toMatch(/\.grid th\.m, \.grid td\.call\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis/);
  // and what does not fit scrolls inside the pane, not the page, its cut edge faded
  expect(await readFile('ui/src/styles/shell.css', 'utf8')).toMatch(/\.pane\s*\{[^}]*overflow:\s*auto/);
  expect(css).toMatch(/\.pane\.cut-r\s*\{[^}]*mask-image:/);
});

it('puts the starter replayed on itself second in the grid, headed "again"', async () => {
  const { RunGrid } = await runPage();
  const view = runView();
  const again = { id: 'openai-fake-model', provider: 'openai' as const, model: 'fake-model' };
  view.run = { ...view.run, targets: [...view.run.targets, again] };
  view.targets = [...view.targets, { ...view.targets[0], target: again }];
  view.rows[0].results.push({ ...view.rows[0].results[0], targetId: again.id });
  const html = draw(RunGrid, { view, status: 'done' });
  const heads = [...html.matchAll(/<th class="m[^"]*"[^>]*>(.*?)<\/th>/g)].map((m) => m[1]);
  expect(heads).toEqual(['fake-model', 'fake-model<span class="again">again</span>', 'fake-terse']);
});

it('says what ~ means once under the grid when a cost is marked with it', async () => {
  const { RunGrid } = await runPage();
  expect(draw(RunGrid, { view: runView(), status: 'done' })).not.toContain(TILDE_NOTE);
  const estimated = runView();
  estimated.baseline.estimated = true;
  expect(draw(RunGrid, { view: estimated, status: 'done' }).split(TILDE_NOTE)).toHaveLength(2);
});

it('marks a replayed answer’s cost with ~ in the pane below when it rests on estimated token counts', async () => {
  const { RunGrid } = await runPage();
  const answered = (estimated: boolean) =>
    runView({
      rows: [
        {
          callId: 'c1',
          preview: 'Where is my order?',
          recordedAt: '2026-12-16T14:00:00Z',
          baseline: { text: 'It ships today.', toolCalls: [], finish: 'stop' },
          results: [
            {
              targetId: TERSE.id,
              status: 'ok',
              answer: { text: 'It ships today.', toolCalls: [], finish: 'stop' },
              change: { score: 0, flags: [] },
              costUsd: 0.00042,
              estimated,
              totalMs: 820,
              notCarriedOver: [],
              libraryWarnings: [],
            },
          ],
        },
      ],
    });
  expect(draw(RunGrid, { view: answered(true), status: 'done', callId: 'c1' })).toContain('0.82 s, ~$0.00042');
  expect(draw(RunGrid, { view: answered(false), status: 'done', callId: 'c1' })).toContain('0.82 s, $0.00042');
});

/** A view whose one call was answered by fake-terse, with these notes on the answer. */
const noted = (notes: { notCarriedOver: string[]; libraryWarnings: string[] }) =>
  runView({
    rows: [
      {
        callId: 'c1',
        preview: 'Where is my order?',
        recordedAt: '2026-12-16T14:00:00Z',
        baseline: { text: 'It ships today.', toolCalls: [], finish: 'stop' },
        results: [
          { targetId: TERSE.id, status: 'ok', answer: { text: 'It ships', toolCalls: [], finish: 'length' }, change: { score: 0.5, flags: ['truncated'] }, costUsd: 0.0001, estimated: false, totalMs: 820, ...notes },
        ],
      },
    ],
  });

it('lists what the target’s library changed apart from what Depth Chart could not carry over, a cap on the output included', async () => {
  const { RunGrid } = await runPage();
  const capped = 'Output was capped at 4096 tokens by the target’s library: The maxOutputTokens setting is limited to 4096 for this model.';
  const html = draw(RunGrid, {
    view: noted({ notCarriedOver: ['temperature: not sent'], libraryWarnings: [capped, 'responseFormat: JSON response format is not supported'] }),
    status: 'done',
    callId: 'c1',
  });
  expect(html).toContain('<span class="t3">Not carried over to this model:</span>temperature: not sent</p>');
  expect(html).toContain(
    `<span class="t3">The target’s library changed this request:</span>${capped}; responseFormat: JSON response format is not supported</p>`,
  );
  // nothing to say, no line
  const plain = draw(RunGrid, { view: noted({ notCarriedOver: [], libraryWarnings: [] }), status: 'done', callId: 'c1' });
  expect(plain).not.toContain('library changed');
  expect(plain).not.toContain('Not carried over');
});

it('shows a model’s provider beside its id in the grid and over its answer when another column has that id', async () => {
  const { RunGrid } = await runPage();
  const twin = { id: 'google-fake-model', provider: 'google' as const, model: 'fake-model' };
  const view = runView();
  view.run = { ...runFile, targets: [twin] };
  view.targets = [{ ...view.targets[0], target: twin }];
  view.rows = [{ ...view.rows[0], results: [{ ...view.rows[0].results[0], targetId: twin.id }] }];
  const html = draw(RunGrid, { view, status: 'done', callId: 'c1' });
  expect(html).toMatch(/<th class="m"[^>]*>fake-model<span class="t3 prov">Google<\/span><\/th>/);
  expect(html).toMatch(/<span class="mono">fake-model<\/span><span class="t3 prov">Google<\/span>replayed/);
  // with an id of its own, the provider is only in the title
  expect(draw(RunGrid, { view: runView(), status: 'done', callId: 'c1' })).not.toContain('prov');
});

it('says next to Cancel that closing the tab does not stop a run that is going', async () => {
  const { RunActions } = await runPage();
  const going = draw(RunActions, { running: true, answers: '3 of 10 answers', groupId: 'g1', cancelling: false, onCancel: () => undefined });
  expect(going).toMatch(/<span class="t3">Closing this tab does not stop the run\.<\/span><button[^>]*>Cancel<\/button>/);
  const ended = draw(RunActions, { running: false, answers: '10 of 10 answers', groupId: 'g1', cancelling: false, onCancel: () => undefined });
  expect(ended).not.toContain('Closing this tab');
  expect(ended).toContain('Replay again');
});

it('counts the answers, the failures and, while the run goes, the requests sent beside Cancel (0.3.0)', async () => {
  const { RunActions } = await runPage();
  const going = draw(RunActions, { running: true, answers: '3 of 10 answers, 1 failed · 5 sent', groupId: 'g1', cancelling: false, onCancel: () => undefined });
  expect(going).toContain('<span class="t3 num">3 of 10 answers, 1 failed · 5 sent</span>');
});

it('shows a running run’s requests sent and failures in the list of runs, as they move (0.3.0)', async () => {
  const { RunsTable } = await runsPage();
  const going: RunFile = { ...runFile, status: 'running', counts: { total: 10, ok: 2, error: 1, cannotReplay: 0, cancelled: 0, sent: 5 } };
  const html = draw(RunsTable, { runs: [going], now, withPrompt: true });
  expect(html).toContain('3 of 10<span class="t3">, 1 failed</span><span class="t3"> · 5 sent</span></td>');
  // finished: no count of requests
  expect(draw(RunsTable, { runs: [{ ...going, status: 'done' }], now, withPrompt: true })).not.toContain('sent');
});

it('draws a model’s first error in the run grid’s summary, whole in its title (0.3.0)', async () => {
  const { RunGrid } = await runPage();
  const view = runView();
  view.targets = view.targets.map((t) => ({ ...t, firstError: { reason: 'Incorrect API key provided', httpStatus: 401, stopped: true } }));
  const html = draw(RunGrid, { view, status: 'done' });
  expect(html).toContain('<td title="First error: 401 Incorrect API key provided. Nothing more was sent to this model after it.">401 Incorrect API key provided</td>');
  expect(html).toContain('<td class="t3" title="Nothing more was sent to this model after it.">nothing more was sent</td>');
});

it('offers no prompt to open or replay for a run whose prompt was deleted, and says so', async () => {
  const { RunActions } = await runPage();
  const html = draw(RunActions, { running: false, answers: '3 of 3 answers', groupId: '', cancelling: false, onCancel: () => undefined });
  expect(html).toContain('<span class="t3">Its prompt was deleted.</span>');
  expect(html).not.toContain('Open prompt');
  expect(html).not.toContain('Replay again');
  expect(html).not.toContain('#/group/');
});

it('lists what Depth Chart set itself apart from what it could not carry over', async () => {
  const { RunGrid } = await runPage();
  const limit = 'max_tokens: none was recorded; sent as 16000, as Anthropic needs a limit (the most it advises for an answer that is not streamed)';
  const html = draw(RunGrid, {
    view: noted({ notCarriedOver: ['temperature: not sent', limit, 'n: sent as 1', 'service_tier: dropped', 'speed: dropped'], libraryWarnings: [] }),
    status: 'done',
    callId: 'c1',
  });
  // fast mode, dropped from a replay, is said beside the answer
  expect(html).toContain('<span class="t3">Not carried over to this model:</span>temperature: not sent; service_tier: dropped; speed: dropped</p>');
  expect(html).toContain(`<span class="t3">Depth Chart set:</span>${limit}; n: sent as 1</p>`);
  // only what it set: no "Not carried over" line
  const set = draw(RunGrid, { view: noted({ notCarriedOver: ['n: sent as 1'], libraryWarnings: [] }), status: 'done', callId: 'c1' });
  expect(set).not.toContain('Not carried over');
});

it('knows the server’s words for what Depth Chart sets itself, so a change there is caught here', async () => {
  const { readFile } = await import('node:fs/promises');
  const [engine, sameFormat, convert] = await Promise.all(['src/replay/engine.ts', 'src/replay/sameFormat.ts', 'src/replay/convert.ts'].map((f) => readFile(f, 'utf8')));
  expect(engine).toContain('none was recorded; sent as ${');
  expect(sameFormat).toContain("'n: sent as 1'");
  // the JSON schema is carried now (0.3), so a converted request has no "plain JSON mode" of Depth Chart's making
  expect(convert).not.toContain('sent as plain JSON mode');
});

it('does not repeat a failed cell’s reason in its title', async () => {
  const { RunGrid } = await runPage();
  const html = draw(RunGrid, { view: runView(), status: 'done' });
  expect(html).toContain('title="failed, rate limited"');
  expect(html).not.toMatch(new RegExp(escaped('rate limited: rate limited')));
});

// The call inspector sits beside the Calls tab, whose line already says what ~ means.
it('explains ~ once on the Calls tab, not again in the call beside it', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile('ui/src/pages/Group.tsx', 'utf8');
  const inspector = src.slice(src.indexOf('function CallInspector'));
  expect(inspector).not.toMatch(/marked ~|TILDE_NOTE/);
  // the advice on getting exact counts stays
  expect(inspector).toContain('stream_options.include_usage');
});
