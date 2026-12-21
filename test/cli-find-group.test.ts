import { expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { findGroup, noSuchGroup } from '../src/cli/folder.js';
import type { CliIo } from '../src/cli/io.js';
import type { GroupSummary, Recording } from '../src/shared/types.js';
import { newRecordingId } from '../src/store/paths.js';
import { createStore } from '../src/store/store.js';
import { tmpDir } from './helpers.js';

// A prompt's default name is often cut short and ends with "…", which is hard to type. The
// commands that take a prompt find it by its id, its exact name, its name typed with "..."
// for "…" or without the final "…", or a prefix of at least 12 characters that only one
// prompt's name starts with.

const group = (id: string, name: string): GroupSummary => ({ id, name, kind: 'openai.chat', calls: 1, kept: 0, lastSeen: '2026-12-20T09:00:00.000Z', models: ['m'] });
const GROUPS = [
  group('c-story1', 'You narrate a long story about a lantern…'),
  group('c-story2', 'You narrate a long story about a lantern… 2'),
  group('c-invoice', 'Extract the invoice fields from the text the user sends…'),
  group('g-short', 'Summarize tickets'),
  group('g-long', 'Summarize tickets for the billing team'),
  group('n-dots', 'Wait... what'),
  group('c-classify', 'Classify the customer message into exactly one intent…'),
];
const idOf = (ref: string) => findGroup(GROUPS, ref)?.id;

function terminal(): { io: CliIo; err: string[]; out: string[] } {
  const err: string[] = [];
  const out: string[] = [];
  // never the developer's own keys
  return { io: { out: (line) => void out.push(line), err: (line) => void err.push(line), ask: async () => '', env: {} }, err, out };
}

it('finds a prompt by its id or its exact name, as before', () => {
  expect(idOf('c-invoice')).toBe('c-invoice');
  expect(idOf('Extract the invoice fields from the text the user sends…')).toBe('c-invoice');
  expect(idOf('Wait... what')).toBe('n-dots');
});

it('takes "..." typed for "…", and a name without its final "…"', () => {
  expect(idOf('Extract the invoice fields from the text the user sends...')).toBe('c-invoice');
  expect(idOf('Extract the invoice fields from the text the user sends')).toBe('c-invoice');
  expect(idOf('You narrate a long story about a lantern...')).toBe('c-story1');
  expect(idOf('You narrate a long story about a lantern')).toBe('c-story1');
  expect(idOf('You narrate a long story about a lantern... 2')).toBe('c-story2');
  expect(idOf('  You narrate a long story about a lantern...  ')).toBe('c-story1');
});

it('takes a prefix of 12 characters or more that only one name starts with', () => {
  expect(idOf('Extract the invoice')).toBe('c-invoice');
  expect(idOf('Extract the invoice...')).toBe('c-invoice');
  expect(idOf('Classify the')).toBe('c-classify');
  // 11 characters is too few, and spaces around a prefix do not count
  expect(idOf('Classify th')).toBeUndefined();
  expect(idOf('Extract the ')).toBeUndefined();
  // a prefix of the name, not a piece of it
  expect(idOf('invoice fields from')).toBeUndefined();
});

it('an exact name wins over a longer name it begins, and the loose forms over a prefix', () => {
  expect(idOf('Summarize tickets')).toBe('g-short');
  expect(idOf('Summarize tickets for')).toBe('g-long');
  expect(idOf('You narrate a long story about a lantern')).toBe('c-story1');
});

it('a prefix that several names start with finds none, and the error lists those prompts', () => {
  expect(idOf('You narrate a long story')).toBeUndefined();
  const t = terminal();
  expect(noSuchGroup(t.io, GROUPS, 'You narrate a long story')).toBe(1);
  expect(t.err).toEqual([
    'More than one prompt\'s name starts with "You narrate a long story":',
    '  c-story1  You narrate a long story about a lantern…',
    '  c-story2  You narrate a long story about a lantern… 2',
    'Give more of the name, or the id.',
  ]);
  expect(t.out).toEqual([]);
});

it('a name typed with "..." that several names could be finds none, and the error says it matches them, not that they start with it', () => {
  // a message that says "Continue..." itself, and a name cut short
  const groups = [group('g-dots', 'Continue...'), group('g-cut', 'Continue…'), group('g-other', 'Something else')];
  expect(findGroup(groups, 'Continue')).toBeUndefined();
  const t = terminal();
  expect(noSuchGroup(t.io, groups, 'Continue')).toBe(1);
  expect(t.err).toEqual([
    'More than one prompt has the name "Continue" when "..." is read as "…" or a final "…" is left out:',
    '  g-dots  Continue...',
    '  g-cut  Continue…',
    'Give the exact name, or the id.',
  ]);
});

it('a name that matches nothing still lists every prompt there is', () => {
  const t = terminal();
  expect(noSuchGroup(t.io, GROUPS, 'no such prompt')).toBe(1);
  expect(t.err[0]).toBe('No group has the id or name "no such prompt".');
  expect(t.err.slice(2)).toEqual(GROUPS.map((g) => `  ${g.id}  ${g.name}`));
});

// ---- through the commands

let clock = Date.parse('2026-12-20T09:00:00.000Z');
const chatRec = (system: string, user: string): Recording => {
  clock += 1000;
  return {
    version: 1,
    id: newRecordingId(new Date(clock)),
    recordedAt: new Date(clock).toISOString(),
    provider: 'openai',
    kind: 'openai.chat',
    upstream: 'http://127.0.0.1:4891/v1',
    path: '/chat/completions',
    model: 'fake-small',
    request: { headers: {}, body: { model: 'fake-small', messages: [{ role: 'system', content: system }, { role: 'user', content: user }] } },
    response: { status: 200, streamed: false, body: {} },
    timing: { firstByteMs: 1, totalMs: 2 },
    usage: null,
  };
};

it('calls finds a prompt by a prefix or a name typed with "...", and lists the prompts a prefix could mean', async () => {
  const dir = await tmpDir();
  const store = createStore(dir);
  await store.init();
  const story = 'You narrate a long story about a lantern, one sentence at a time, for a bedtime app.';
  for (const user of ['Continue the story 0', 'Continue the story 1']) await store.saveRecording(chatRec(story, user));
  await store.saveRecording(chatRec(`${story} Today is 2026-12-20.`, 'Continue the story 0'));

  for (const ref of ['You narrate a long story about a lantern...', 'You narrate a long story about a lantern']) {
    const t = terminal();
    expect(await main(['calls', ref, '--json', '--dir', dir], t.io), ref).toBe(0);
    expect(JSON.parse(t.out.join('\n')), ref).toHaveLength(2);
  }
  const typed = terminal();
  expect(await main(['calls', 'You narrate a long story about a lantern... 2', '--json', '--dir', dir], typed.io)).toBe(0);
  expect(JSON.parse(typed.out.join('\n'))).toHaveLength(1);

  const ambiguous = terminal();
  expect(await main(['calls', 'You narrate a long', '--dir', dir], ambiguous.io)).toBe(1);
  expect(ambiguous.err[0]).toBe('More than one prompt\'s name starts with "You narrate a long":');
  expect(ambiguous.err).toHaveLength(4);
  expect(ambiguous.out).toEqual([]);
});

it('replay --yes takes only an exact id or name: anything else exits 2, naming the prompt it would have meant, and sends nothing', async () => {
  const dir = await tmpDir();
  const store = createStore(dir);
  await store.init();
  const story = 'You narrate a long story about a lantern, one sentence at a time, for a bedtime app.';
  await store.saveRecording(chatRec(story, 'Continue the story 0'));
  await store.saveRecording(chatRec(story, 'Continue the story 1'));
  // nothing listens there, and two calls are over a cap of 1: nothing can be sent
  const flags = ['--on', 'openai:fake-terse', '--yes', '--cap', '1', '--dir', dir, '--openai-upstream', 'http://127.0.0.1:4961/v1', '--anthropic-upstream', 'http://127.0.0.1:4961'];
  // a made-up key: replay checks the keys before it reads the folder, so without one it would stop there
  const keyed = () => {
    const t = terminal();
    t.io.env = { OPENAI_API_KEY: 'sk-made-up-0123456789abcdefghij' };
    return t;
  };
  const groups = terminal();
  expect(await main(['groups', '--json', '--dir', dir], groups.io)).toBe(0);
  const [only] = JSON.parse(groups.out.join('\n'));
  for (const ref of ['You narrate a long story', 'You narrate a long story about a lantern...', 'You narrate a long story about a lantern']) {
    const t = keyed();
    expect(await main(['replay', ref, ...flags], t.io), ref).toBe(2);
    expect(t.err).toEqual([
      `With --yes, replay takes only a prompt's exact id or name, so that a script never replays another prompt. "${ref}" would mean "${only.name}" (${only.id}).`,
    ]);
    expect(t.out).toEqual([]);
  }
  const help = terminal();
  expect(await main(['replay', '--help'], help.io)).toBe(0);
  expect(help.out.join('\n')).toContain("--yes                       Do not ask before sending; <prompt> must then be the prompt's exact id or name");
  // the exact name and the id go on to the estimate (and stop there: the run is over the cap)
  for (const ref of [only.name, only.id]) {
    const t = keyed();
    expect(await main(['replay', ref, ...flags], t.io), ref).toBe(1);
    expect(t.err.join('\n'), ref).not.toContain('With --yes');
    expect(t.err.join('\n'), ref).toContain('more than the cap of 1');
  }
});

it('calls --help says how a prompt can be named', async () => {
  const t = terminal();
  expect(await main(['calls', '--help'], t.io)).toBe(0);
  expect(t.out.join('\n')).toContain(
    '<prompt> is the prompt\'s id, its name ("..." will do for "…", and so will the name without\n  its final "…"), or the start of its name, at least 12 characters, that no other name has.',
  );
});
