import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import {
  banner,
  CliUsageError,
  main,
  parseCallsArgs,
  parseCliArgs,
  parseFolderArgs,
  parseReplayArgs,
  parseRunArgs,
  readAnswer,
  safeJson,
  shown,
  table,
  upstreamWarnings,
  type CliIo,
} from '../src/cli.js';
import { isLoopback } from '../src/cli/args.js';
import { helpFor } from '../src/cli/help.js';
import { chooseUpstreams } from '../src/cli/run.js';
import { makeTarget } from '../src/replay/types.js';
import { VERSION } from '../src/version.js';

const quiet: CliIo = { out: () => {}, err: () => {}, ask: async () => '' };

/** An io that keeps what was printed. */
function capture(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (line) => out.push(line), err: (line) => err.push(line), ask: async () => '' }, out, err };
}

const DEFAULT_UPSTREAMS = { openaiUpstream: 'https://api.openai.com/v1', anthropicUpstream: 'https://api.anthropic.com' };

it('has the documented defaults', () => {
  expect(parseCliArgs([], '/work')).toEqual({
    port: 4664,
    dir: resolve('/work'),
    openaiUpstream: 'https://api.openai.com/v1',
    anthropicUpstream: 'https://api.anthropic.com',
    googleUpstream: null,
    open: true,
    help: false,
  });
});

it('reads every flag', () => {
  expect(
    parseCliArgs(
      [
        '--port', '5000',
        '--dir', 'app',
        '--openai-upstream', 'https://openrouter.ai/api/v1',
        '--anthropic-upstream', 'http://127.0.0.1:4701',
        '--google-upstream', 'http://127.0.0.1:4701/v1beta',
        '--no-open',
      ],
      '/work',
    ),
  ).toEqual({
    port: 5000,
    dir: resolve('/work/app'),
    openaiUpstream: 'https://openrouter.ai/api/v1',
    anthropicUpstream: 'http://127.0.0.1:4701',
    googleUpstream: 'http://127.0.0.1:4701/v1beta',
    open: false,
    help: false,
  });
  expect(parseCliArgs(['--dir', '/abs/path'], '/work').dir).toBe(resolve('/abs/path'));
  expect(parseCliArgs(['--help'], '/work').help).toBe(true);
});

it('rejects bad values', () => {
  for (const argv of [
    ['--port', '0'],
    ['--port', 'abc'],
    ['--port', '70000'],
    ['--port', '80.5'],
    ['--openai-upstream', 'file:///etc/passwd'],
    ['--openai-upstream', 'not a url'],
    ['--anthropic-upstream', 'ftp://example.test'],
    ['--bogus'],
    ['stray-word'],
  ]) {
    expect(() => parseCliArgs(argv, '/work'), argv.join(' ')).toThrow(CliUsageError);
  }
});

it('prints the addresses and never the token', () => {
  const text = banner({ port: 4664, token: 'SECRET-TOKEN', url: 'http://127.0.0.1:4664', notes: [], close: async () => {} });
  const lines = text.split('\n').map((line) => line.trim());
  expect(lines).toContain('Depth Chart is recording.');
  expect(lines).toContain('UI:        http://127.0.0.1:4664');
  expect(lines).toContain('OPENAI_BASE_URL=http://127.0.0.1:4664/openai/v1');
  expect(lines).toContain('ANTHROPIC_BASE_URL=http://127.0.0.1:4664/anthropic');
  expect(text).not.toContain('SECRET-TOKEN');
});

it('returns 2 on a usage error and 0 on --help', async () => {
  const errors: string[] = [];
  const output: string[] = [];
  expect(await main(['--bogus'], { ...quiet, err: (line) => errors.push(line) })).toBe(2);
  expect(errors.join('\n')).toMatch(/--bogus/);
  expect(await main(['--help'], { ...quiet, out: (line) => output.push(line) })).toBe(0);
  expect(output.join('\n')).toMatch(/--port/);
  expect(await main(['--port', 'x'], quiet)).toBe(2);
});

// ---- commands ----------------------------------------------------------------------

it('--version prints the version and nothing else', async () => {
  const t = capture();
  expect(await main(['--version'], t.io)).toBe(0);
  expect(t.out).toEqual([VERSION]);
  expect(t.err).toEqual([]);
  expect(await main(['--version', 'extra'], quiet)).toBe(2);
});

it('--help documents every command, and <command> --help prints only that part', async () => {
  const all = capture();
  expect(await main(['--help'], all.io)).toBe(0);
  const help = all.out.join('\n');
  for (const usage of [
    'depthchart [start]',
    'depthchart run',
    'depthchart status',
    'depthchart groups',
    'depthchart calls <prompt>',
    'depthchart replay <prompt>',
    'depthchart feedback',
    'depthchart --version',
  ]) {
    expect(help).toContain(usage);
  }
  for (const flag of ['--port', '--dir', '--no-open', '--json', '--on', '--limit', '--cap', '--yes', '--bug', '--idea', '--model']) expect(help).toContain(flag);
  // the same word as the README and the browser
  expect(help).not.toMatch(/<group>|groups of recorded calls/);

  const parts: Record<string, { has: string[]; lacks: string[] }> = {
    start: { has: ['--port', '--no-open'], lacks: ['--on', 'depthchart replay'] },
    run: { has: ['-- <command', 'OPENAI_BASE_URL'], lacks: ['--no-open', '--on'] },
    status: { has: ['--json', '--dir', 'Recordings', 'Size'], lacks: ['--on', '--port'] },
    groups: { has: ['--json', '--dir', 'KEPT', 'LAST SEEN', 'MODELS'], lacks: ['--on', '--port'] },
    calls: { has: ['<prompt>', '--json', '--dir', 'newest first', 'TOKENS', 'PREVIEW'], lacks: ['--on', '<group>'] },
    replay: {
      has: ['--on <provider:model>', '--limit', '--cap', '--yes', 'OPENAI_API_KEY', '--google-upstream <url>', 'Exits 0', 'Exits 1', 'Exits 2'],
      lacks: ['--no-open', '--port'],
    },
    feedback: { has: ['--bug', '--idea', '--model', '--no-open'], lacks: ['--dir', '--port', '--on'] },
  };
  for (const [command, { has, lacks }] of Object.entries(parts)) {
    const t = capture();
    expect(await main([command, '--help'], t.io), command).toBe(0);
    const text = t.out.join('\n');
    for (const want of has) expect(text, `${command} --help`).toContain(want);
    for (const unwanted of lacks) expect(text, `${command} --help`).not.toContain(unwanted);
  }
  // each of these says what its options do, on a line of their own (0.3, test A)
  for (const command of ['status', 'groups', 'calls']) {
    const t = capture();
    await main([command, '--help'], t.io);
    const text = t.out.join('\n');
    expect(text, command).toMatch(/^ {2}--dir <path> +\S/m);
    expect(text, command).toMatch(/^ {2}--json +\S/m);
  }
});

it('an unknown option is named plainly: -v points to --version, and no hint with a broken quote is printed', async () => {
  const v = capture();
  expect(await main(['-v'], v.io)).toBe(2);
  expect(v.err).toEqual(['Unknown option: -v. For the version: depthchart --version', 'Run "depthchart --help" for the options.']);
  const bogus = capture();
  expect(await main(['status', '--bogus'], bogus.io)).toBe(2);
  expect(bogus.err[0]).toBe('Unknown option: --bogus');
  for (const line of [...v.err, ...bogus.err]) expect(line).not.toMatch(/as in '--/);
});

it('an unknown command is a usage error that points to the help', async () => {
  const t = capture();
  expect(await main(['stauts'], t.io)).toBe(2);
  expect(t.err.join('\n')).toMatch(/unknown command: stauts/i);
  expect(t.err.join('\n')).toContain('depthchart --help');
  expect(t.out).toEqual([]);
});

it('an unexpected error, and a usage error, are printed with anything that could act on the terminal replaced', async () => {
  const err: string[] = [];
  const failing: CliIo = {
    ...quiet,
    out: () => {
      throw new Error('boom \u001b[2J here');
    },
    err: (line) => err.push(line),
  };
  expect(await main(['--version'], failing)).toBe(1);
  expect(err).toEqual(['depthchart: boom ?[2J here']);

  const usage = capture();
  expect(await main(['status', '--bad\u001b[2J'], usage.io)).toBe(2);
  expect(usage.err.join('\n')).toContain('--bad?[2J');
  expect(usage.err.join('\n')).not.toContain('\u001b');
});

it('a command after the options is pointed out', async () => {
  const t = capture();
  expect(await main(['--dir', 'x', 'status'], t.io)).toBe(2);
  expect(t.err.join('\n')).toContain('depthchart status');
});

it('start and run take --google-upstream as replay does: where replays on Google go (0.3)', () => {
  expect(parseCliArgs([], '/work').googleUpstream).toBeNull();
  expect(parseCliArgs(['--google-upstream', 'http://127.0.0.1:4962/v1beta'], '/work').googleUpstream).toBe('http://127.0.0.1:4962/v1beta');
  expect(parseRunArgs(['--', 'node'], '/work').googleUpstream).toBeNull();
  expect(parseRunArgs(['--google-upstream', 'http://127.0.0.1:4962/v1beta', '--', 'node'], '/work').googleUpstream).toBe('http://127.0.0.1:4962/v1beta');
  // an address that does not end in /v1beta, as Google's own does, would send to paths Google does not serve (release review I3)
  for (const bad of ['file:///etc/passwd', 'not a url', 'http://127.0.0.1:4962', 'http://127.0.0.1:4962/v1', 'https://gateway.example/v1beta/models']) {
    expect(() => parseCliArgs(['--google-upstream', bad], '/work'), bad).toThrow(CliUsageError);
    expect(() => parseRunArgs(['--google-upstream', bad, '--', 'node'], '/work'), bad).toThrow(CliUsageError);
    expect(() => parseReplayArgs(['g', '--on', 'google:m', '--google-upstream', bad], '/work'), bad).toThrow(CliUsageError);
  }
  expect(() => parseCliArgs(['--google-upstream', 'http://127.0.0.1:4962'], '/work')).toThrow(
    '--google-upstream must end in /v1beta, as Google’s own address does: got http://127.0.0.1:4962',
  );
  // a gateway's path in front of it, and a final slash, are fine
  expect(parseCliArgs(['--google-upstream', 'https://gateway.example/google/v1beta/'], '/work').googleUpstream).toBe('https://gateway.example/google/v1beta/');
  for (const section of ['start', 'run'] as const) {
    expect(helpFor(section), section).toContain('--google-upstream <url>');
  }
});

it('reads run: its options before --, the command after it untouched', () => {
  // null: not given, so run can tell a flag from a default
  expect(parseRunArgs(['--dir', 'app', '--', 'node', 'app.js', '--port', '9', '--', 'x'], '/work')).toEqual({
    port: null,
    dir: resolve('/work/app'),
    openaiUpstream: null,
    anthropicUpstream: null,
    googleUpstream: null,
    command: ['node', 'app.js', '--port', '9', '--', 'x'],
    help: false,
  });
  expect(
    parseRunArgs(['--port', '5000', '--openai-upstream', 'http://127.0.0.1:4701/v1', '--anthropic-upstream', 'http://127.0.0.1:4701', '--', 'npm', 'test'], '/work'),
  ).toEqual({
    port: 5000,
    dir: resolve('/work'),
    openaiUpstream: 'http://127.0.0.1:4701/v1',
    anthropicUpstream: 'http://127.0.0.1:4701',
    googleUpstream: null,
    command: ['npm', 'test'],
    help: false,
  });
  expect(parseRunArgs(['--help'], '/work').help).toBe(true);
  for (const argv of [
    [],
    ['--'],
    ['--dir', 'app', '--'],
    ['node', 'app.js'],
    ['--dir', 'app'],
    ['stray', '--', 'node'],
    ['--bogus', '--', 'node'],
    ['--no-open', '--', 'node'],
    ['--port', 'x', '--', 'node'],
    ['--openai-upstream', 'file:///etc/passwd', '--', 'node'],
  ]) {
    expect(() => parseRunArgs(argv, '/work'), argv.join(' ')).toThrow(CliUsageError);
  }
});

it('run forwards each provider where the command would have gone without Depth Chart', () => {
  const plain = parseRunArgs(['--', 'x'], '/work');
  const at = (env: NodeJS.ProcessEnv, opts = plain, port = 4664) => chooseUpstreams(opts, env, port);
  // nothing set: the providers' own addresses
  expect(at({})).toEqual({
    openai: { url: 'https://api.openai.com/v1', from: 'default' },
    anthropic: { url: 'https://api.anthropic.com', from: 'default' },
  });
  // the command's own addresses: an OpenAI-compatible gateway, a company proxy
  expect(at({ OPENAI_BASE_URL: 'https://openrouter.ai/api/v1', ANTHROPIC_BASE_URL: ' https://gateway.example/anthropic ' })).toEqual({
    openai: { url: 'https://openrouter.ai/api/v1', from: 'variable' },
    anthropic: { url: 'https://gateway.example/anthropic', from: 'variable' },
  });
  // a flag wins over the variable
  const flagged = parseRunArgs(['--openai-upstream', 'http://127.0.0.1:4701/v1', '--', 'x'], '/work');
  expect(at({ OPENAI_BASE_URL: 'https://openrouter.ai/api/v1' }, flagged).openai).toEqual({ url: 'http://127.0.0.1:4701/v1', from: 'flag' });
  // Depth Chart's own address, left over from its Setup page, counts as unset: it would forward to itself
  for (const own of ['http://127.0.0.1:4664/openai/v1', 'http://localhost:4664/openai/v1', 'http://[::1]:4664/openai/v1', '']) {
    expect(at({ OPENAI_BASE_URL: own }).openai, own).toEqual({ url: 'https://api.openai.com/v1', from: 'default' });
  }
  expect(at({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:5000/anthropic' }, plain, 5000).anthropic.from).toBe('default');
  // a loopback address on another port is someone else's
  expect(at({ OPENAI_BASE_URL: 'http://127.0.0.1:4701/v1' }).openai).toEqual({ url: 'http://127.0.0.1:4701/v1', from: 'variable' });
  // checked as a flag's value is
  for (const bad of ['not a url', 'file:///etc/passwd', 'ftp://gateway.example']) {
    expect(() => at({ ANTHROPIC_BASE_URL: bad }), bad).toThrow(CliUsageError);
  }
});

it('a rejected provider address is never repeated, and a warning names only its host: either can carry credentials', () => {
  const secret = 'SECRET-TOKEN';
  for (const value of [`not a url ${secret}`, `ftp://user:${secret}@gateway.example/v1`, `file:///${secret}`]) {
    const attempts: Array<() => unknown> = [
      () => parseCliArgs(['--openai-upstream', value], '/work'),
      () => parseRunArgs(['--anthropic-upstream', value, '--', 'x'], '/work'),
      () => parseReplayArgs(['g', '--on', 'openai:m', '--openai-upstream', value], '/work'),
      () => chooseUpstreams(parseRunArgs(['--', 'x'], '/work'), { OPENAI_BASE_URL: value }, 4664),
    ];
    for (const attempt of attempts) {
      expect(attempt, value).toThrow(CliUsageError);
      try {
        attempt();
      } catch (err) {
        expect((err as Error).message, value).toMatch(/^(--openai-upstream|--anthropic-upstream|OPENAI_BASE_URL) must be an http or https URL$/);
      }
    }
  }
  const warnings = upstreamWarnings({
    openaiUpstream: `http://user:${secret}@gateway.example/v1?key=${secret}`,
    anthropicUpstream: `http://${secret}@10.0.0.5:8080/?key=${secret}`,
  });
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toContain('(http://gateway.example)');
  expect(warnings.join('\n')).not.toContain(secret);
});

it('only a real loopback address counts as loopback', () => {
  for (const host of ['localhost', 'api.localhost', '127.0.0.1', '127.255.0.9', '[::1]']) expect(isLoopback(host), host).toBe(true);
  for (const host of ['127.example.com', '127.0.0.1.example.com', '127.0.0', '128.0.0.1', '127.0.0.256', 'localhost.example.com', 'example.com', '[::2]']) {
    expect(isLoopback(host), host).toBe(false);
  }
  // a host merely named 127.something is another machine: warned about over plain http, and adopted from the variable
  expect(upstreamWarnings({ openaiUpstream: 'http://127.example.com/v1', anthropicUpstream: 'https://api.anthropic.com' })).toEqual([
    'Warning: the OpenAI upstream (http://127.example.com) is plain http. Your API key will cross the network unencrypted.',
  ]);
  expect(chooseUpstreams(parseRunArgs(['--', 'x'], '/work'), { OPENAI_BASE_URL: 'http://127.example.com:4664/v1' }, 4664).openai).toEqual({
    url: 'http://127.example.com:4664/v1',
    from: 'variable',
  });
});

it('reads status and groups', () => {
  expect(parseFolderArgs([], '/work')).toEqual({ dir: resolve('/work'), json: false, help: false });
  expect(parseFolderArgs(['--dir', 'app', '--json'], '/work')).toEqual({ dir: resolve('/work/app'), json: true, help: false });
  expect(parseFolderArgs(['--help'], '/work').help).toBe(true);
  for (const argv of [['stray'], ['--port', '1'], ['--on', 'openai:m'], ['--dir']]) {
    expect(() => parseFolderArgs(argv, '/work'), argv.join(' ')).toThrow(CliUsageError);
  }
});

it('reads calls: one group, by id or name', () => {
  expect(parseCallsArgs(['Be brief.', '--json', '--dir', 'app'], '/work')).toEqual({ group: 'Be brief.', dir: resolve('/work/app'), json: true, help: false });
  expect(parseCallsArgs(['g-0123456789'], '/work')).toEqual({ group: 'g-0123456789', dir: resolve('/work'), json: false, help: false });
  expect(parseCallsArgs(['--help'], '/work').help).toBe(true);
  for (const argv of [[], ['--json'], ['a', 'b'], ['a', '--on', 'openai:m']]) {
    expect(() => parseCallsArgs(argv, '/work'), argv.join(' ')).toThrow(CliUsageError);
  }
});

it('reads replay: targets split at the first colon, limit, cap and the flags', () => {
  expect(parseReplayArgs(['support', '--on', 'openai:gpt-x', '--on', 'anthropic:claude-y'], '/work')).toEqual({
    group: 'support',
    includeRepository: false,
    targets: [makeTarget('openai', 'gpt-x'), makeTarget('anthropic', 'claude-y')],
    limit: null,
    cap: 200,
    yes: false,
    json: false,
    dir: resolve('/work'),
    ...DEFAULT_UPSTREAMS,
    // Google's own address
    googleUpstream: null,
    help: false,
  });
  expect(parseReplayArgs(['g', '--on', 'google:gemini-x', '--google-upstream', 'http://127.0.0.1:4701/v1beta'], '/work').googleUpstream).toBe('http://127.0.0.1:4701/v1beta');
  expect(
    parseReplayArgs(
      ['g', '--on', 'openai:ft:gpt-4o:org:abc', '--on', 'google:gemini-x', '--limit', '5', '--cap', '5000', '--yes', '--json', '--include-repository', '--dir', 'app', '--openai-upstream', 'http://127.0.0.1:4701/v1'],
      '/work',
    ),
  ).toEqual({
    group: 'g',
    includeRepository: true,
    targets: [makeTarget('openai', 'ft:gpt-4o:org:abc'), makeTarget('google', 'gemini-x')],
    limit: 5,
    cap: 5000,
    yes: true,
    json: true,
    dir: resolve('/work/app'),
    openaiUpstream: 'http://127.0.0.1:4701/v1',
    anthropicUpstream: 'https://api.anthropic.com',
    googleUpstream: null,
    help: false,
  });
  expect(parseReplayArgs(['--help'], '/work').help).toBe(true);

  const on = (...targets: string[]) => targets.flatMap((t) => ['--on', t]);
  for (const argv of [
    ['g'],
    on('openai:m'),
    ['g', 'h', ...on('openai:m')],
    ['g', ...on('openai')],
    ['g', ...on(':m')],
    ['g', ...on('openai:')],
    ['g', ...on('openai:  ')],
    ['g', ...on('azure:m')],
    ['g', ...on('OpenAI:m')],
    ['g', ...on('openai:a\u0007b')],
    ['g', ...on(`openai:${'x'.repeat(201)}`)],
    ['g', ...on('openai:a', 'openai:b', 'openai:c', 'openai:d')],
    ['g', ...on('openai:m', 'openai:m')],
    ['g', ...on('openai:m'), '--cap', '5001'],
    ['g', ...on('openai:m'), '--cap', '0'],
    ['g', ...on('openai:m'), '--cap', 'lots'],
    ['g', ...on('openai:m'), '--limit', '0'],
    ['g', ...on('openai:m'), '--limit', '1.5'],
    ['g', ...on('openai:m'), '--port', '5000'],
    ['g', ...on('openai:m'), '--anthropic-upstream', 'ftp://example.test'],
    ['g', ...on('google:m'), '--google-upstream', 'file:///etc/passwd'],
  ]) {
    expect(() => parseReplayArgs(argv, '/work'), JSON.stringify(argv)).toThrow(CliUsageError);
  }
});

it('every usage error exits 2 and says where the options are', async () => {
  for (const argv of [
    ['run'],
    ['run', '--'],
    ['status', 'stray'],
    ['groups', '--bogus'],
    ['calls'],
    ['replay', 'g'],
    ['replay', 'g', '--on', 'azure:m'],
  ]) {
    const t = capture();
    expect(await main(argv, t.io), argv.join(' ')).toBe(2);
    expect(t.err.at(-1), argv.join(' ')).toBe(`Run "depthchart ${argv[0]} --help" for the options.`);
    expect(t.out, argv.join(' ')).toEqual([]);
  }
});

// ---- output helpers ----------------------------------------------------------------

it('the default question reads one line, and an input that has ended answers null, not an empty line', async () => {
  const typed = new PassThrough();
  const shownTo = new PassThrough();
  const answer = readAnswer('Proceed? [y/N] ', typed, shownTo);
  typed.write('y\nmore\n');
  expect(await answer).toBe('y');
  expect(String(shownTo.read())).toBe('Proceed? [y/N] ');

  const closed = new PassThrough();
  closed.end();
  expect(await readAnswer('Proceed? [y/N] ', closed, new PassThrough())).toBeNull();

  const silent = new PassThrough();
  const pending = readAnswer('Proceed? [y/N] ', silent, new PassThrough());
  silent.end('');
  expect(await pending).toBeNull();

  // Enter with nothing typed is an answer: the default
  const enter = new PassThrough();
  const empty = readAnswer('Proceed? [y/N] ', enter, new PassThrough());
  enter.write('\n');
  expect(await empty).toBe('');
});

it('tables are plain aligned text', () => {
  expect(
    table(
      [
        ['NAME', 'CALLS', 'MODELS'],
        ['support', '12', 'gpt-x'],
        ['a longer name', '3', ''],
      ],
      ['left', 'right', 'left'],
    ),
  ).toEqual(['NAME           CALLS  MODELS', 'support           12  gpt-x', 'a longer name      3']);
});

it('recorded text cannot drive the terminal', () => {
  expect(shown('plain words')).toBe('plain words');
  expect(shown('red\u001b[31m text\u0007 \u009b2J')).toBe('red?[31m text? ?2J');
  expect(shown('line\none\ttab')).toBe('line one tab');
  expect(shown('\u202eevil\u2066')).toBe('?evil?');
  const value = { name: 'a\u001b[2Jb\u009bc\u202e\u2028', n: 1 };
  const text = safeJson(value);
  // line breaks between fields only: none inside a value
  expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/);
  expect(JSON.parse(text)).toEqual(value);
});

it('warns when a key would cross the network unencrypted', () => {
  const base = parseCliArgs([], '/work');
  expect(upstreamWarnings(base)).toEqual([]);
  for (const local of ['http://127.0.0.1:4701/v1', 'http://localhost:8080/v1', 'http://[::1]:9/v1']) {
    expect(upstreamWarnings({ ...base, openaiUpstream: local }), local).toEqual([]);
  }
  const warnings = upstreamWarnings({ ...base, openaiUpstream: 'http://gateway.example/v1', anthropicUpstream: 'http://10.0.0.5:8080' });
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toBe(
    'Warning: the OpenAI upstream (http://gateway.example) is plain http. Your API key will cross the network unencrypted.',
  );
  expect(warnings[1]).toMatch(/^Warning: the Anthropic upstream \(http:\/\/10\.0\.0\.5:8080\) is plain http\./);
});
