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
import { keyLine, outdatedNotice, sealedText, trustMeaning, trustNotice, trustRefusalText } from '../ui/src/trust.js';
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
  expect(html).toContain('<span class="named"><a href="#/group/r-1">Summarise the documents…</a><span class="not-here">not recorded here</span></span>');
  expect(html).toContain('<a href="#/group/g-1">Classify the message</a></td>');
  expect(html).not.toContain('(not recorded here)');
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
  expect(trustNotice(2)).toBe('2 recordings in .depthchart/recordings are not sealed as this machine’s own.');
  expect(trustNotice(1)).toBe('1 recording in .depthchart/recordings is not sealed as this machine’s own.');
  expect(trustMeaning(1)).toBe(
    'Trusting it seals it as recorded here: the estimate then believes its token counts, and replays include it. Do this only if this machine recorded it (with Depth Chart 0.2 or earlier), never for recordings that came with a repository or an archive.',
  );
  expect(sealedText(1)).toBe('Sealed 1 recording as recorded on this machine.');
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
