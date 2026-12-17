import { expect, it } from 'vitest';
import { answerTextOf } from '../ui/src/conversation.js';
import { goToResults, isGoToShortcut } from '../ui/src/goto.js';
import { renameReady } from '../ui/src/prompt.js';
import { destinationHost, endpointLabel, folderName, groupCallHref, groupHref, hostOf, runStateOf, shortAgo } from '../ui/src/format.js';

const now = new Date(2026, 11, 16, 15, 30);
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();

// ---- Go to prompt or run

const prompts = [
  { id: 'g1', name: 'Summarize the customer ticket', calls: 24 },
  { id: 'g2', name: 'Classify the customer message', calls: 41 },
  { id: 'g3', name: 'Extract the invoice fields', calls: 18 },
  { id: 'g4', name: 'Translate to French', calls: 12 },
];
const runs = [
  { id: 'r1', groupName: 'Summarize the customer ticket', createdAt: ago(12) },
  { id: 'r2', groupName: 'Extract the invoice fields', createdAt: ago(60) },
];

it('lists every prompt, then the runs, before anything is typed', () => {
  const results = goToResults(prompts, runs, '', now);
  expect(results.map((r) => `${r.kind}:${r.id}`)).toEqual(['prompt:g1', 'prompt:g2', 'prompt:g3', 'prompt:g4', 'run:r1', 'run:r2']);
  expect(results[0]).toEqual({ kind: 'prompt', id: 'g1', name: 'Summarize the customer ticket', href: '#/group/g1', meta: '24 calls' });
  expect(results[4]).toEqual({ kind: 'run', id: 'r1', name: 'Summarize the customer ticket', href: '#/run/r1', meta: '12m' });
});

it('filters prompts and runs by name, ignoring case', () => {
  expect(goToResults(prompts, runs, 'INVOICE', now).map((r) => `${r.kind}:${r.id}`)).toEqual(['prompt:g3', 'run:r2']);
  expect(goToResults(prompts, runs, 'nothing like it', now)).toEqual([]);
});

it('puts names that start with the text first, then a word that starts with it, then the rest', () => {
  const names = (query: string) => goToResults(prompts, [], query, now).map((r) => r.name);
  // "tr" starts "Translate to French", and is inside "Extract"
  expect(names('tr')).toEqual(['Translate to French', 'Extract the invoice fields']);
  // "cu": no name starts with it; "customer" is a word in two, kept in their order
  expect(names('cu')).toEqual(['Summarize the customer ticket', 'Classify the customer message']);
  expect(names('e')).toEqual(['Extract the invoice fields', 'Summarize the customer ticket', 'Classify the customer message', 'Translate to French']);
});

it('keeps a prompt ahead of a run of the same name when they match as well', () => {
  expect(goToResults(prompts, runs, 'summ', now).map((r) => r.kind)).toEqual(['prompt', 'run']);
});

it('stops at a limit, so a long history stays quick to scan', () => {
  const many = Array.from({ length: 80 }, (_, i) => ({ id: `g${i}`, name: `Prompt ${i}`, calls: 1 }));
  expect(goToResults(many, [], 'prompt', now)).toHaveLength(50);
});

// ---- the frame's small words

it('gives an address as its host only, never its credentials, path or query', () => {
  expect(hostOf('https://api.openai.com/v1')).toBe('api.openai.com');
  expect(hostOf('https://user:secret@gateway.example.com:8443/openai/v1?key=abc')).toBe('gateway.example.com:8443');
  expect(hostOf('http://127.0.0.1:9')).toBe('127.0.0.1:9');
  expect(hostOf('not an address')).toBe('');
});

it('says how long ago in the fewest characters, for a sidebar row', () => {
  expect(shortAgo(ago(0.2), now)).toBe('now');
  expect(shortAgo(ago(12), now)).toBe('12m');
  expect(shortAgo(ago(90), now)).toBe('1h');
  expect(shortAgo(ago(60 * 30), now)).toBe('1d');
  expect(shortAgo(ago(60 * 24 * 9), now)).toBe('9d');
  expect(shortAgo('not a time', now)).toBe('');
});

it('names a run’s state with a word and a dot, so the dot is never the only signal', () => {
  expect(runStateOf('running')).toEqual({ word: 'running', dot: 'run' });
  expect(runStateOf('done')).toEqual({ word: 'finished', dot: 'ok' });
  expect(runStateOf('failed')).toEqual({ word: 'failed', dot: 'fail' });
  expect(runStateOf('cancelled')).toEqual({ word: 'cancelled', dot: '' });
});

it('names an endpoint in words', () => {
  expect(endpointLabel('openai.chat', true)).toBe('OpenAI chat completions, streamed');
  expect(endpointLabel('openai.responses', false)).toBe('OpenAI responses');
  expect(endpointLabel('anthropic.messages', false)).toBe('Anthropic messages');
});

it('reads the answer out of a recorded response, in each of the three formats', () => {
  expect(answerTextOf('openai.chat', { choices: [{ message: { role: 'assistant', content: 'Your order ships today.' } }] })).toBe('Your order ships today.');
  expect(
    answerTextOf('openai.chat', {
      choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'lookup', arguments: '{"id":7}' } }] } }],
    }),
  ).toBe('lookup({\n  "id": 7\n})');
  expect(answerTextOf('anthropic.messages', { content: [{ type: 'text', text: 'Hello.' }, { type: 'tool_use', name: 'find', input: {} }] })).toBe('Hello.\n\nfind({})');
  expect(
    answerTextOf('openai.responses', {
      output: [
        { type: 'reasoning', summary: [] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] },
      ],
    }),
  ).toBe('Done.');
  // an error body, or none, has no answer
  expect(answerTextOf('openai.chat', { error: { message: 'bad key' } })).toBe('');
  expect(answerTextOf('anthropic.messages', null)).toBe('');
});

it('names the project by its folder', () => {
  expect(folderName('/Users/jay/code/support-bot')).toBe('support-bot');
  expect(folderName('/Users/jay/code/support-bot/')).toBe('support-bot');
  expect(folderName('C:\\work\\support-bot')).toBe('support-bot');
  expect(folderName('/')).toBe('/');
});

it('links to a prompt and to each of its tabs', () => {
  expect(groupHref('g/1')).toBe('#/group/g%2F1');
  expect(groupHref('g1', 'calls')).toBe('#/group/g1/calls');
  expect(groupHref('g1', 'runs')).toBe('#/group/g1/runs');
  expect(groupHref('g1', 'replay')).toBe('#/group/g1/replay');
  expect(groupCallHref('g1', 'c/1')).toBe('#/group/g1/calls/c%2F1');
});

it('names where each provider’s requests go: the configured upstream, or Google’s own address', () => {
  const upstreams = { openai: 'https://user:pw@gateway.example.com/openai/v1', anthropic: 'https://api.anthropic.com' };
  expect(destinationHost('openai', upstreams)).toBe('gateway.example.com');
  expect(destinationHost('anthropic', upstreams)).toBe('api.anthropic.com');
  expect(destinationHost('google', upstreams)).toBe('generativelanguage.googleapis.com');
  // the no-cost demo sends Google replays to the fake provider, and the state says so
  expect(destinationHost('google', { ...upstreams, google: 'http://127.0.0.1:4663/v1beta' })).toBe('127.0.0.1:4663');
});

// ---- the "Go to prompt or run" shortcut

const key = (over: Partial<{ key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({
  key: 'k',
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  ...over,
});

it('opens Go to on Cmd+K on a Mac and Ctrl+K elsewhere, and on nothing else', () => {
  expect(isGoToShortcut(key({ metaKey: true }), { mac: true, dialogOpen: false })).toBe(true);
  expect(isGoToShortcut(key({ ctrlKey: true }), { mac: false, dialogOpen: false })).toBe(true);
  expect(isGoToShortcut(key({ key: 'K', ctrlKey: true }), { mac: false, dialogOpen: false })).toBe(true);
  // Ctrl+K on a Mac deletes to the end of a line in a text field: it is left alone
  expect(isGoToShortcut(key({ ctrlKey: true }), { mac: true, dialogOpen: false })).toBe(false);
  expect(isGoToShortcut(key({ metaKey: true }), { mac: false, dialogOpen: false })).toBe(false);
  // with Shift or Alt it is another shortcut
  expect(isGoToShortcut(key({ metaKey: true, shiftKey: true }), { mac: true, dialogOpen: false })).toBe(false);
  expect(isGoToShortcut(key({ ctrlKey: true, altKey: true }), { mac: false, dialogOpen: false })).toBe(false);
  expect(isGoToShortcut(key({ metaKey: true, ctrlKey: true }), { mac: true, dialogOpen: false })).toBe(false);
  expect(isGoToShortcut(key({ key: 'j', metaKey: true }), { mac: true, dialogOpen: false })).toBe(false);
});

it('does not open Go to over a dialog that is already open', () => {
  expect(isGoToShortcut(key({ metaKey: true }), { mac: true, dialogOpen: true })).toBe(false);
});

// ---- Rename: one rule for Enter and for the button

it('lets a rename be sent only with a new name that is not empty, and not twice at once', () => {
  expect(renameReady('Summarize the ticket', 'Summarize', false)).toBe(true);
  expect(renameReady('', 'Summarize', false)).toBe(false);
  expect(renameReady('   ', 'Summarize', false)).toBe(false);
  expect(renameReady('Summarize', 'Summarize', false)).toBe(false);
  expect(renameReady(' Summarize ', 'Summarize', false)).toBe(false);
  expect(renameReady('Summarize the ticket', 'Summarize', true)).toBe(false);
});

// ---- nothing kept for markup that is gone

it('keeps no style or helper for markup that no longer exists', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile('ui/src/styles/components.css', 'utf8');
  // the inline rename form, the empty page's fine print, and a two-line table cell
  for (const selector of ['.rename', '.blank .fine', 'td.two']) expect(css, selector).not.toContain(selector);
  // the run's old conversation panel was the one reader of conversationOf
  expect(await readFile('ui/src/conversation.ts', 'utf8')).not.toMatch(/export function conversationOf/);
});

it('keeps nothing that only the removed component sheet used', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile('ui/src/styles/components.css', 'utf8');
  for (const gone of ['.kit-row', '.labelled {', '.labelled__label', 'component sheet', '.block .rows']) expect(css, gone).not.toContain(gone);
  // the labelled Field had no other user; the frame, input and select, and fieldControl, stay
  const field = await readFile('ui/src/components/Field.tsx', 'utf8');
  expect(field).not.toMatch(/export function Field\(/);
  expect(field).toMatch(/export function FieldBox\(/);
  expect(await readFile('ui/src/useStatus.ts', 'utf8')).not.toContain('recording switch');
  expect(await readFile('docs/brand.md', 'utf8')).not.toContain('#/kit');
});

// ---- every address the app knows

it('reads every route from the address, including the old call and run-call forms', async () => {
  const { parseHash } = await import('../ui/src/App.tsx' as string);
  expect(parseHash('')).toEqual({ page: 'home' });
  expect(parseHash('#/')).toEqual({ page: 'home' });
  expect(parseHash('#/nowhere')).toEqual({ page: 'home' });
  expect(parseHash('#/group/g%2F1')).toEqual({ page: 'group', id: 'g/1', tab: 'models', replay: false });
  expect(parseHash('#/group/g1/calls')).toEqual({ page: 'group', id: 'g1', tab: 'calls', replay: false });
  expect(parseHash('#/group/g1/calls/c%2F1')).toEqual({ page: 'group', id: 'g1', tab: 'calls', replay: false, callId: 'c/1' });
  expect(parseHash('#/group/g1/runs')).toEqual({ page: 'group', id: 'g1', tab: 'runs', replay: false });
  expect(parseHash('#/group/g1/replay')).toEqual({ page: 'group', id: 'g1', tab: 'models', replay: true });
  // a call id is only read on the Calls tab
  expect(parseHash('#/group/g1/runs/c1')).toEqual({ page: 'group', id: 'g1', tab: 'runs', replay: false });
  expect(parseHash('#/group/')).toEqual({ page: 'home' });
  expect(parseHash('#/call/c1')).toEqual({ page: 'call', id: 'c1' });
  expect(parseHash('#/runs')).toEqual({ page: 'runs' });
  expect(parseHash('#/run/r1')).toEqual({ page: 'run', id: 'r1' });
  expect(parseHash('#/run/r1/c%2F1')).toEqual({ page: 'run', id: 'r1', callId: 'c/1' });
  expect(parseHash('#/status')).toEqual({ page: 'status' });
  // the component sheet was removed; its old address falls back to the home screen
  expect(parseHash('#/kit')).toEqual({ page: 'home' });
  // an id that cannot be read falls back to all prompts
  expect(parseHash('#/group/%E0%A4%A')).toEqual({ page: 'home' });
});
