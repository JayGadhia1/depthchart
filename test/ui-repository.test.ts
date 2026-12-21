// The app's side of the calls a folder came with (0.3.0): the quiet "not recorded here" on their
// prompts and calls, trusting them from the Status page, and a recording key for this session only.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import type { CliIo } from '../src/cli/io.js';
import { NOT_RECORDED_HERE as SERVER_MARK } from '../src/group/grouper.js';
import type { BoardRow, GroupSummary, Recording, StatusInfo } from '../src/shared/types.js';
import { recordingPath } from '../src/store/paths.js';
import { goToResults } from '../ui/src/goto.js';
import { NOT_RECORDED_HERE, promptLabel } from '../ui/src/prompt.js';
import { isFromRepositoryNotice, keyLine, outdatedNotice, sealedText, trustMeaning, trustNotice, trustRefusalText } from '../ui/src/trust.js';
import { fromRepositoryNotice } from '../src/store/seal.js';
import { tmpDir } from './helpers.js';

// Components are loaded by path at run time: the type-check of test/ does not compile JSX.
const draw = (component: unknown, props: Record<string, unknown>) => renderToStaticMarkup(createElement(component as never, props as never));
const now = new Date('2026-12-20T10:00:00Z');

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---- 1. "not recorded here", once

it('knows the mark the server puts after the name of a prompt the folder came with', () => {
  expect(NOT_RECORDED_HERE).toBe(SERVER_MARK);
});

it('shows such a prompt by its name and a quiet "not recorded here", so the words read once', () => {
  expect(promptLabel({ name: 'Summarise the documents… (not recorded here)', fromRepository: true })).toEqual({ name: 'Summarise the documents…', notHere: true });
  // the number that keeps names unique stays
  expect(promptLabel({ name: 'Summarise the documents… (not recorded here) 2', fromRepository: true })).toEqual({ name: 'Summarise the documents… 2', notHere: true });
  // renamed by a person: nothing to take out, and still marked
  expect(promptLabel({ name: 'Invoices', fromRepository: true })).toEqual({ name: 'Invoices', notHere: true });
  // this machine's own prompt keeps its name whatever it says
  expect(promptLabel({ name: 'Odd (not recorded here)' })).toEqual({ name: 'Odd (not recorded here)', notHere: false });
});

const mine: GroupSummary = { id: 'g-1', name: 'Classify the message', kind: 'openai.chat', calls: 12, kept: 0, lastSeen: '2026-12-20T09:00:00Z', models: ['gpt-5-mini'] };
const theirs: GroupSummary = {
  id: 'r-1',
  name: 'Summarise the documents… (not recorded here)',
  kind: 'anthropic.messages',
  calls: 2,
  kept: 0,
  lastSeen: '2026-12-01T12:00:00Z',
  models: ['claude-opus-5-5'],
  fromRepository: true,
};

it('lists the prompts the folder came with in the sidebar under their own quiet heading', async () => {
  const { Sidebar } = await import('../ui/src/components/Sidebar.tsx' as string);
  const html = draw(Sidebar, { dir: '/tmp/p', nav: [], page: 'home', counts: {}, prompts: [theirs, mine], runs: [], now, onFind: () => undefined });
  const heading = html.indexOf('<h2 class="sec">Not recorded here</h2>');
  expect(html.indexOf('<h2 class="sec">Prompts</h2>')).toBeLessThan(html.indexOf('Classify the message'));
  expect(heading).toBeGreaterThan(html.indexOf('Classify the message'));
  expect(html.indexOf('<span class="n">Summarise the documents…</span>')).toBeGreaterThan(heading);
  expect(html).not.toContain('(not recorded here)');
  // only when there are such prompts
  const plain = draw(Sidebar, { dir: '/tmp/p', nav: [], page: 'home', counts: {}, prompts: [mine], runs: [], now, onFind: () => undefined });
  expect(plain).not.toContain('Not recorded here');
});

const boardRow = (over: Partial<BoardRow>): BoardRow => ({
  groupId: 'g-1',
  name: 'Classify the message',
  calls: 12,
  kept: 0,
  lastSeen: '2026-12-20T09:00:00Z',
  starter: { provider: 'openai', model: 'gpt-5-mini', otherModels: 0, costPer1k: 0.42, costEstimated: false, medianMs: 1240 },
  strings: [],
  ...over,
});

it('marks such a prompt in the list of prompts with a quiet word after its name', async () => {
  const { PromptsTable } = await import('../ui/src/pages/Home.tsx' as string);
  const rows = [boardRow({}), boardRow({ groupId: 'r-1', name: theirs.name })];
  const html = draw(PromptsTable, { rows, error: '', now, prompts: [mine, theirs] });
  // the name is cut short in a narrow window, never the quiet words after it
  expect(html).toContain('<td class="wide prompt"><span class="named"><a href="#/group/r-1">Summarise the documents…</a><span class="not-here">not recorded here</span></span>');
  expect(html).toContain('<a href="#/group/g-1">Classify the message</a></td>');
  expect(html).not.toContain('(not recorded here)');
});

it('keeps such a prompt’s name readable in a narrow list: the quiet words go to a line of their own (release review L2)', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile(new URL('../ui/src/styles/components.css', import.meta.url), 'utf8');
  const narrow = /@media \(max-width: 640px\) \{([^@]*?)\n\}/.exec(css)?.[1] ?? '';
  expect(narrow).toMatch(/td\.wide\.prompt \{ min-width: 12em; max-width: 16em; \}/);
  expect(narrow).toMatch(/td \.named \{[^}]*flex-wrap: wrap;[^}]*min-width: 12em;/);
  // the name keeps a width of its own rather than shrinking to nothing beside the words
  expect(narrow).toMatch(/td \.named > a \{[^}]*flex: 1 1 100%;/);
  expect(narrow).toMatch(/td \.named \.not-here \{[^}]*margin-left: 0;/);
});

it('says on such a prompt’s Models tab that its starter came with the folder, and offers no next step priced on its counts (release review L3)', async () => {
  const { ModelsTab, nextStepFor } = await import('../ui/src/pages/Group.tsx' as string);
  const row = boardRow({ groupId: 'r-1', name: theirs.name, calls: 2 });
  const html = draw(ModelsTab, { row, rows: [row], error: '', group: theirs, now, onReplay: () => undefined });
  expect(html).toContain('came with the folder, 2 calls');
  expect(html).not.toContain('recorded from your app');
  const own = boardRow({});
  expect(draw(ModelsTab, { row: own, rows: [own], error: '', group: mine, now, onReplay: () => undefined })).toContain('recorded from your app, 12 calls');
  // the next step is priced on the prompt's own token counts: not offered on counts the folder came with
  const models = [{ provider: 'openai', model: 'gpt-5-nano', inputPerMTok: 0.05, outputPerMTok: 0.4, source: 'bundled', asOf: '2026-12-01', priceCheck: null }];
  const tokens = { input: 1000, output: 100 };
  const starter = { provider: 'openai', model: 'gpt-5-mini' };
  const startPriced = (r: BoardRow) => ({ ...r, starter: { ...r.starter!, costPer1k: 0.42 } });
  expect(nextStepFor(starter, startPriced(own), mine, [...models, { ...models[0], model: 'gpt-5-mini', inputPerMTok: 0.25, outputPerMTok: 2 }], tokens)).not.toBeNull();
  expect(nextStepFor(starter, startPriced(row), theirs, [...models, { ...models[0], model: 'gpt-5-mini', inputPerMTok: 0.25, outputPerMTok: 2 }], tokens)).toBeNull();
});

it('says a prompt of the folder’s calls was replayed when a run holds its calls, until they are trusted', async () => {
  const { PromptsTable } = await import('../ui/src/pages/Home.tsx' as string);
  const rows = [boardRow({ groupId: 'r-1', name: theirs.name, replayedBeforeTrust: true }), boardRow({})];
  const html = draw(PromptsTable, { rows, error: '', now, prompts: [mine, theirs] });
  expect(html).toContain('<td class="t3">replayed, recordings not trusted yet</td>');
  // a prompt nothing replayed says so, as before
  expect(html).toContain('<td class="t3">not replayed yet</td>');
});

it('marks such a prompt in "Go to prompt or run", and finds it by its name', () => {
  const [found] = goToResults([mine, theirs], [], 'summarise', now);
  expect(found).toEqual({ kind: 'prompt', id: 'r-1', name: 'Summarise the documents…', href: '#/group/r-1', meta: '2 calls', notHere: true });
  // this machine's own prompt is as it was
  expect(goToResults([mine], [], '', now)[0]).toEqual({ kind: 'prompt', id: 'g-1', name: 'Classify the message', href: '#/group/g-1', meta: '12 calls' });
});

it('marks such a prompt in its top bar after its name', async () => {
  const { Group } = await import('../ui/src/pages/Group.tsx' as string);
  const html = draw(Group, { id: 'r-1', tab: 'calls', replay: false, state: null, groups: [mine, theirs], runs: [], tick: 0, boardKey: '', now });
  expect(html).toContain('<button type="button" class="name" title="Rename">Summarise the documents…</button></strong><span class="t3">not recorded here</span>');
  expect(html).not.toContain('(not recorded here)');
});

it('says a call the folder came with is not recorded here where Keep as test case would be, which the server refuses for it', async () => {
  const { KeepAction } = await import('../ui/src/pages/Group.tsx' as string);
  const html = draw(KeepAction, { kept: false, fromRepository: true, onKeep: () => undefined });
  expect(html).toBe('<span class="t3">Not recorded here</span>');
  expect(draw(KeepAction, { kept: false, fromRepository: false, onKeep: () => undefined })).toContain('Keep as test case');
  expect(draw(KeepAction, { kept: true, fromRepository: false, onKeep: () => undefined })).toBe('<span class="t3">Kept as a test case</span>');
});

// ---- 3. trusting them from the Status page, in the words `depthchart trust` uses

/** A recording written straight into .depthchart/recordings, with no seal: as a repository brings one. */
function planted(id: string): Recording {
  return {
    version: 1,
    id,
    recordedAt: '2026-12-01T12:00:00.000Z',
    provider: 'openai',
    kind: 'openai.chat',
    upstream: 'https://api.openai.com/v1',
    path: '/chat/completions',
    model: 'gpt-5-mini',
    request: { headers: { 'content-type': 'application/json' }, body: { model: 'gpt-5-mini', messages: [{ role: 'user', content: `Hello ${id}` }] } },
    response: {
      status: 200,
      streamed: false,
      body: { id: 'c1', object: 'chat.completion', model: 'gpt-5-mini', choices: [{ index: 0, message: { role: 'assistant', content: 'Hi.' }, finish_reason: 'stop' }] },
    },
    timing: { firstByteMs: 100, totalMs: 200 },
    usage: { inputTokens: 10, outputTokens: 2, estimated: false },
  };
}

it('words the trust notice, its question and its result as depthchart trust does', async () => {
  const dir = await tmpDir();
  for (const id of ['20261201T120000000Z-aaaaaaa1', '20261201T120001000Z-aaaaaaa2']) {
    const file = recordingPath(dir, id);
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, JSON.stringify(planted(id)));
  }
  const out: string[] = [];
  const io: CliIo = { out: (line) => out.push(line), err: (line) => out.push(line), ask: async () => 'y', env: {} };
  expect(await main(['trust', '--dir', dir], io)).toBe(0);
  expect(out).toContain(trustNotice(2));
  expect(out).toContain(trustMeaning(2));
  expect(out).toContain(sealedText(2));
  // one short line, in the app's terse style; the question adds two short sentences
  expect(trustNotice(2)).toBe('2 recordings were not made on this machine, so replays leave them out.');
  expect(trustNotice(1)).toBe('1 recording was not made on this machine, so replays leave it out.');
  expect(trustMeaning(1)).toBe(
    'Trusting it seals it as made here, so the estimate believes its token counts and replays include it. Do this only if this machine made it (with Depth Chart 0.2 or earlier), never for a recording from a repository or an archive.',
  );
  expect(sealedText(1)).toBe('Sealed 1 recording as recorded on this machine.');
  // the start-up notice says the same line, then where to trust them
  expect(fromRepositoryNotice(2)).toBe(`${trustNotice(2)} Trust them on the app's Status page, or stop Depth Chart and run \`depthchart trust\`.`);
  expect(fromRepositoryNotice(1, 'git tracks it.')).toBe(`${trustNotice(1)} git tracks it.`);
});

it('links the start-up banner about them to the Status page, and leaves it to the Status page’s own line there', async () => {
  const { NoticesContext, Notices } = await import('../ui/src/components/Notices.tsx' as string);
  const notices = [
    { id: 1, level: 'info', message: fromRepositoryNotice(2)! },
    { id: 2, level: 'info', message: 'Something else.' },
  ];
  const banner = (props: Record<string, unknown>) =>
    renderToStaticMarkup(createElement(NoticesContext.Provider as never, { value: { notices, dismiss: () => undefined } } as never, createElement(Notices as never, props as never) as never));
  const everywhere = banner({});
  expect(everywhere).toContain(trustNotice(2));
  expect(everywhere).toContain('href="#/status"');
  // the other notice gets no link
  expect(everywhere.split('href="#/status"')).toHaveLength(2);
  // on the Status page, its own line with Trust them says it
  const onStatus = banner({ hide: isFromRepositoryNotice });
  expect(onStatus).not.toContain(trustNotice(2));
  expect(onStatus).toContain('Something else.');
});

it('says it once on the Status page: in Storage with Trust them, not again under Recent notices, and not after it is trusted', async () => {
  const { StatusSections } = await import('../ui/src/pages/Status.tsx' as string);
  const withNotice = { ...status(null), notices: [{ at: '2026-12-20T09:00:00Z', level: 'info', message: fromRepositoryNotice(2)! }, { at: '2026-12-20T09:01:00Z', level: 'info', message: 'Something else.' }] };
  const before = draw(StatusSections, { status: withNotice, state: null, now, trust: { recordings: 2, refused: null }, onTrust: () => undefined });
  expect(before.split(trustNotice(2))).toHaveLength(2);
  expect(before).toContain('Something else.');
  const after = draw(StatusSections, { status: { ...withNotice, storage: { ...withNotice.storage, fromRepository: 0 } }, state: null, now, trust: { recordings: 0, refused: null }, onTrust: () => undefined });
  expect(after).not.toContain(trustNotice(2));
  expect(after).toContain('Something else.');
});

it('knows the start-up notice about the calls the folder came with, so it goes once they are all trusted', () => {
  for (const count of [1, 2, 12]) {
    const notice = fromRepositoryNotice(count)!;
    expect(outdatedNotice(notice, 0)).toBe(true);
    // still true while some are left
    expect(outdatedNotice(notice, 1)).toBe(false);
    expect(outdatedNotice(fromRepositoryNotice(count, 'git tracks them.')!, 0)).toBe(true);
  }
  expect(outdatedNotice('Skipped a damaged file: .depthchart/recordings/2026-12-01/x.json (not JSON)', 0)).toBe(false);
});

const PROBLEM =
  'Depth Chart’s config folder (/p/config) is inside the project folder, where a repository could put a key of its own, so a key for this session only is used, and the calls recorded now will count as not recorded on this machine once it restarts. Set XDG_CONFIG_HOME (or APPDATA on Windows) to a folder outside the project.';
const SESSION_REFUSAL = `Depth Chart is using a key for this session only, so a seal made now would not last: ${PROBLEM}`;
const GIT_REFUSAL = 'git tracks .depthchart/recordings in this folder, so its recordings came with the repository: they cannot be trusted.';

it('says why trusting is refused, without the key’s reason a second time when the page already gives it', () => {
  expect(trustRefusalText(GIT_REFUSAL, null)).toBe(GIT_REFUSAL);
  expect(trustRefusalText(SESSION_REFUSAL, PROBLEM)).toBe('Depth Chart is using a key for this session only, so a seal made now would not last.');
  expect(keyLine(PROBLEM)).toBe(`Recording key: for this session only. ${PROBLEM}`);
});

it('offers to trust them in one notice with the count, or says why it cannot', async () => {
  const { TrustNotice } = await import('../ui/src/pages/Status.tsx' as string);
  const offer = draw(TrustNotice, { offer: { recordings: 2, refused: null }, keyProblem: null, onTrust: () => undefined });
  expect(offer).toContain(`<div class="text">${trustNotice(2)}</div>`);
  expect(offer).toContain('>Trust them</button>');
  const refused = draw(TrustNotice, { offer: { recordings: 1, refused: GIT_REFUSAL }, keyProblem: null, onTrust: () => undefined });
  expect(refused).toContain(`<div class="text">${trustNotice(1)} ${GIT_REFUSAL}</div>`);
  expect(refused).not.toContain('</button>');
  expect(draw(TrustNotice, { offer: { recordings: 0, refused: null }, keyProblem: null, onTrust: () => undefined })).toBe('');
});

it('after a refusal, the trust dialog shows the count as it is now and offers nothing more to press (release review L4)', async () => {
  const { TrustQuestion, afterRefusal } = await import('../ui/src/pages/Status.tsx' as string);
  // trusted meanwhile from another tab: nothing left, and the button is off
  expect(afterRefusal(2, { recordings: 0, refused: null })).toEqual({ recordings: 0, disabled: true });
  // another count now: said, and the button is off until the dialog is opened again on it
  expect(afterRefusal(2, { recordings: 3, refused: null })).toEqual({ recordings: 3, disabled: true });
  // the offer not read again yet: the count shown stays
  expect(afterRefusal(2, null)).toEqual({ recordings: 2, disabled: true });
  expect(draw(TrustQuestion, { recordings: 0 })).toBe('<p>Nothing is left to trust: every recording here is sealed as made on this machine.</p>');
  const { ConfirmDialog } = await import('../ui/src/components/ConfirmDialog.tsx' as string);
  expect(ConfirmDialog).toBeTypeOf('function');
});

it('asks before trusting, saying what it means, and sends the count it showed', async () => {
  // the dialog itself is drawn into the page's body, which is not here: its words are
  const { TrustQuestion } = await import('../ui/src/pages/Status.tsx' as string);
  expect(draw(TrustQuestion, { recordings: 2 })).toBe(`<p>${trustNotice(2)}</p><p>${trustMeaning(2)}</p>`);

  // the request carries the number on screen, so the server refuses it if that changed
  const sent: Array<{ url: string; init: RequestInit }> = [];
  vi.stubGlobal('document', { querySelector: () => ({ getAttribute: () => 'token' }) });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    return new Response(JSON.stringify({ sealed: 2 }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const { api } = await import('../ui/src/api.ts' as string);
  expect(await api.trust(2)).toEqual({ sealed: 2 });
  expect(sent[0].url).toBe('/api/trust');
  expect(sent[0].init.method).toBe('POST');
  expect(JSON.parse(String(sent[0].init.body))).toEqual({ recordings: 2 });
});

// ---- 4. a recording key for this session only, on the Status page

const status = (keyProblem: string | null): StatusInfo => ({
  version: '0.3.0',
  node: 'v22.12.0',
  platform: 'darwin',
  startedAt: '2026-12-20T09:00:00Z',
  uptimeSeconds: 3600,
  recording: true,
  dir: '/tmp/project',
  port: 4664,
  url: 'http://127.0.0.1:4664',
  upstreams: [],
  keys: { openai: null, anthropic: null, google: null },
  storage: { recordings: 4, kept: 0, fromRepository: 2, groups: 2, runs: 0, bytes: 2048 },
  notices: [],
  keyProblem,
});

it('says the Status page’s count of calls is since Depth Chart started, not of the folder', async () => {
  const { StatusSections } = await import('../ui/src/pages/Status.tsx' as string);
  const html = draw(StatusSections, { status: status(null), state: null, now });
  expect(html).toContain('<th class="r">Calls since start</th>');
  expect(html).toContain('<th class="r">Errors since start</th>');
});

it('says on the Status page, in one quiet line, when the recording key is for this session only', async () => {
  const { StatusSections } = await import('../ui/src/pages/Status.tsx' as string);
  const html = draw(StatusSections, { status: status(PROBLEM), state: null, now });
  expect(html.split(PROBLEM)).toHaveLength(2);
  expect(html).toContain(`<p class="status-note">${keyLine(PROBLEM)}</p>`);
  expect(draw(StatusSections, { status: status(null), state: null, now })).not.toContain('Recording key');
});

it('puts the trust notice in the Status page’s storage, with the key’s reason said once', async () => {
  const { StatusSections } = await import('../ui/src/pages/Status.tsx' as string);
  const html = draw(StatusSections, { status: status(PROBLEM), state: null, now, trust: { recordings: 2, refused: SESSION_REFUSAL }, onTrust: () => undefined });
  const storage = html.slice(html.indexOf('id="status-storage"'), html.indexOf('id="status-notices"'));
  expect(storage).toContain(trustNotice(2));
  expect(storage.split(PROBLEM)).toHaveLength(2);
});
