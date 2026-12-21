import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_CAP, MAX_CAP, MAX_MODEL_LENGTH, MAX_TARGETS } from '../replay/engine.js';
import { isLoopback } from '../proxy/direct.js';
import { makeTarget, type Target, type TargetProvider } from '../replay/types.js';
import type { FeedbackKind } from '../shared/feedback.js';
import { CliUsageError, shown } from './io.js';

export const COMMANDS = ['start', 'run', 'demo', 'status', 'groups', 'calls', 'replay', 'trust', 'feedback'] as const;
export type Command = (typeof COMMANDS)[number];

export const isCommand = (word: string): word is Command => (COMMANDS as readonly string[]).includes(word);

export const DEFAULT_PORT = 4664;
export const DEFAULT_OPENAI_UPSTREAM = 'https://api.openai.com/v1';
export const DEFAULT_ANTHROPIC_UPSTREAM = 'https://api.anthropic.com';
/** Where replays on Google go unless --google-upstream says otherwise: the address Google's own library uses. */
export const DEFAULT_GOOGLE_UPSTREAM = 'https://generativelanguage.googleapis.com/v1beta';
const PROVIDERS: TargetProvider[] = ['openai', 'anthropic', 'google'];

// the options several commands share
const PORT = { port: { type: 'string' } } as const;
const DIR = { dir: { type: 'string' } } as const;
const UPSTREAMS = { 'openai-upstream': { type: 'string' }, 'anthropic-upstream': { type: 'string' } } as const;
/** Where replays on Google go: start's and run's server replays from the app, and replay itself. */
const GOOGLE_UPSTREAM = { 'google-upstream': { type: 'string' } } as const;
/** An http or https address ending in /v1beta, as Google's own does: the library sends to the paths after it. */
function googleUpstreamOf(values: { 'google-upstream'?: string }): string | null {
  const given = values['google-upstream'];
  if (given === undefined) return null;
  const value = upstream(given, '--google-upstream');
  const url = new URL(value);
  // origin and path only: user info or a query can carry a key
  const said = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  if (!/\/v1beta\/?$/.test(url.pathname)) throw new CliUsageError(`--google-upstream must end in /v1beta, as Google’s own address does: got ${shown(said)}`);
  return value;
}
const JSON_OUT = { json: { type: 'boolean' } } as const;
const HELP = { help: { type: 'boolean' } } as const;

/** parseArgs, with what it rejects reported as a usage error. */
function read<T>(parse: () => T): T {
  try {
    return parse();
  } catch (err) {
    // Node's own text for this adds a hint about '--' whose quoting reads as broken
    const unknown = (err as NodeJS.ErrnoException).code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' && /^Unknown option '(.+?)'(?:\.| |$)/.exec((err as Error).message);
    if (unknown) {
      const option = unknown[1];
      throw new CliUsageError(`Unknown option: ${option}${option === '-v' || option === '-V' ? '. For the version: depthchart --version' : ''}`);
    }
    throw new CliUsageError(err instanceof Error ? err.message : String(err));
  }
}

/**
 * `value` as an address to forward to: an http or https URL. `name` is the flag or variable
 * it came from. The value is never repeated: an address can carry a key, in its user info,
 * its query, or pasted in by mistake.
 */
export function upstream(value: string, name: string): string {
  let url: URL | null = null;
  try {
    url = new URL(value);
  } catch {
    // reported below
  }
  if (url?.protocol !== 'http:' && url?.protocol !== 'https:') throw new CliUsageError(`${name} must be an http or https URL`);
  return value;
}

export { isLoopback };

function portOf(text: string): number {
  const port = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new CliUsageError(`--port must be a whole number from 1 to 65535, got: ${text}`);
  }
  return port;
}

/**
 * A number option given a negative number (`--port -1`), which parseArgs would read as another
 * option and refuse in words of its own: said as any other bad value of it is.
 */
function negativeValues(argv: string[], checks: Record<string, (value: string) => unknown>): void {
  for (let i = 0; i < argv.length - 1; i += 1) {
    const check = Object.hasOwn(checks, argv[i]) ? checks[argv[i]] : undefined;
    if (check && /^-\d/.test(argv[i + 1])) check(argv[i + 1]);
  }
}

function wholeNumber(text: string, flag: string, max: number): number {
  const n = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > max) {
    throw new CliUsageError(
      max === Number.MAX_SAFE_INTEGER ? `${flag} must be a whole number of 1 or more, got: ${text}` : `${flag} must be a whole number from 1 to ${max}, got: ${text}`,
    );
  }
  return n;
}

const dirOf = (value: string | undefined, cwd: string) => resolve(cwd, value ?? '.');

/**
 * The project folder must exist: a mistyped --dir would otherwise read as an empty project,
 * or be made by `start`. Checked by each command once its options are read.
 */
export function requireFolder(dir: string): void {
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new CliUsageError(`--dir must name a folder that exists: ${shown(dir)}`);
}

function upstreamsOf(values: { 'openai-upstream'?: string; 'anthropic-upstream'?: string }) {
  return {
    openaiUpstream: upstream(values['openai-upstream'] ?? DEFAULT_OPENAI_UPSTREAM, '--openai-upstream'),
    anthropicUpstream: upstream(values['anthropic-upstream'] ?? DEFAULT_ANTHROPIC_UPSTREAM, '--anthropic-upstream'),
  };
}

// ---- start -----------------------------------------------------------------------------

export interface CliOptions {
  port: number;
  dir: string;
  openaiUpstream: string;
  anthropicUpstream: string;
  /** Null when not given: Google's own address. Where the app's replays on Google go. */
  googleUpstream: string | null;
  open: boolean;
  help: boolean;
}

/** `depthchart [start] [options]`, without the command word. */
export function parseCliArgs(argv: string[], cwd: string): CliOptions {
  negativeValues(argv, { '--port': portOf });
  const { values, positionals } = read(() =>
    parseArgs({ args: argv, strict: true, allowPositionals: true, options: { ...PORT, ...DIR, ...UPSTREAMS, ...GOOGLE_UPSTREAM, 'no-open': { type: 'boolean' }, ...HELP } }),
  );
  if (positionals.length > 0) {
    const [word] = positionals;
    throw new CliUsageError(
      isCommand(word) ? `The command comes first: depthchart ${word} [options]` : `Unexpected argument: ${shown(word)}`,
    );
  }
  return {
    port: values.port === undefined ? DEFAULT_PORT : portOf(values.port),
    dir: dirOf(values.dir, cwd),
    ...upstreamsOf(values),
    googleUpstream: googleUpstreamOf(values),
    open: values['no-open'] !== true,
    help: values.help === true,
  };
}

/** One line per upstream that would carry an API key over plain http to another machine. */
export function upstreamWarnings(opts: Pick<CliOptions, 'openaiUpstream' | 'anthropicUpstream'> & { googleUpstream?: string | null }): string[] {
  const warnings: string[] = [];
  for (const [label, value] of [
    ['OpenAI', opts.openaiUpstream],
    ['Anthropic', opts.anthropicUpstream],
    ['Google', opts.googleUpstream],
  ] as const) {
    if (!value) continue;
    const url = new URL(value);
    if (url.protocol === 'http:' && !isLoopback(url.hostname)) {
      // the origin only: no user info, path or query, any of which can carry a key
      warnings.push(`Warning: the ${label} upstream (${shown(url.origin)}) is plain http. Your API key will cross the network unencrypted.`);
    }
  }
  return warnings;
}

// ---- run -------------------------------------------------------------------------------

export interface RunOptions {
  /** Null when not given: the default port, or any free one if that is taken. */
  port: number | null;
  dir: string;
  /** Null when not given: then the command's own address, or the provider's (see `chooseUpstreams`). */
  openaiUpstream: string | null;
  anthropicUpstream: string | null;
  /** Null when not given: Google's own address. Where replays on Google from the app go. */
  googleUpstream: string | null;
  /** Everything after `--`, untouched. */
  command: string[];
  help: boolean;
}

export function parseRunArgs(argv: string[], cwd: string): RunOptions {
  const split = argv.indexOf('--');
  const own = split === -1 ? argv : argv.slice(0, split);
  const command = split === -1 ? [] : argv.slice(split + 1);
  negativeValues(own, { '--port': portOf });
  const { values, positionals } = read(() =>
    parseArgs({ args: own, strict: true, allowPositionals: true, options: { ...PORT, ...DIR, ...UPSTREAMS, ...GOOGLE_UPSTREAM, ...HELP } }),
  );
  if (positionals.length > 0) {
    throw new CliUsageError(`Put the command to run after --, as in: depthchart run -- ${positionals.map(shown).join(' ')}`);
  }
  const help = values.help === true;
  if (!help && command.length === 0) throw new CliUsageError('Name the command to run after --, as in: depthchart run -- npm start');
  const given = (flag: 'openai-upstream' | 'anthropic-upstream') => {
    const value = values[flag];
    return value === undefined ? null : upstream(value, `--${flag}`);
  };
  return {
    port: values.port === undefined ? null : portOf(values.port),
    dir: dirOf(values.dir, cwd),
    openaiUpstream: given('openai-upstream'),
    anthropicUpstream: given('anthropic-upstream'),
    googleUpstream: googleUpstreamOf(values),
    command,
    help,
  };
}

// ---- demo ------------------------------------------------------------------------------

export interface DemoOptions {
  /** Null when not given: a new folder under the system's temporary folder. */
  dir: string | null;
  /** Null when not given: any free port. */
  port: number | null;
  open: boolean;
  help: boolean;
}

/**
 * `depthchart demo [--dir <path>] [--port <n>] [--no-open]`. Every provider is the demo's own
 * fake, so an upstream flag is refused, saying why, rather than taken for an unknown word.
 */
export function parseDemoArgs(argv: string[], cwd: string): DemoOptions {
  const given = argv.map((arg) => arg.split('=')[0]).find((arg) => ['--openai-upstream', '--anthropic-upstream', '--google-upstream'].includes(arg));
  if (given) throw new CliUsageError(`The demo sends every call to its own fake provider, so it takes no ${given}.`);
  negativeValues(argv, { '--port': portOf });
  const { values, positionals } = read(() =>
    parseArgs({ args: argv, strict: true, allowPositionals: true, options: { ...PORT, ...DIR, 'no-open': { type: 'boolean' }, ...HELP } }),
  );
  if (positionals.length > 0) throw new CliUsageError(`Unexpected argument: ${shown(positionals[0])}`);
  // what --dir "$UNSET" gives: taken as the current folder, it would put the demo in a project
  if (values.dir !== undefined && values.dir.trim() === '') throw new CliUsageError('--dir was given an empty name. Name a folder, or leave --dir out for a new one.');
  const port = values.port === undefined ? null : portOf(values.port);
  // an app set up for a real Depth Chart would send its calls, key and all, to the demo
  if (port === DEFAULT_PORT) throw new CliUsageError(`The demo will not use port ${DEFAULT_PORT}, where apps look for a real Depth Chart. Choose another with --port, or leave it out.`);
  return {
    dir: values.dir === undefined ? null : dirOf(values.dir, cwd),
    port,
    open: values['no-open'] !== true,
    help: values.help === true,
  };
}

// ---- status, groups and calls ----------------------------------------------------------

export interface FolderOptions {
  dir: string;
  json: boolean;
  help: boolean;
}

/** `status` and `groups`. */
export function parseFolderArgs(argv: string[], cwd: string): FolderOptions {
  const { values } = read(() => parseArgs({ args: argv, strict: true, allowPositionals: false, options: { ...DIR, ...JSON_OUT, ...HELP } }));
  return { dir: dirOf(values.dir, cwd), json: values.json === true, help: values.help === true };
}

export interface CallsOptions extends FolderOptions {
  /** A group's id, its name, or a prefix of it, as typed (see findGroup). */
  group: string;
}

export function parseCallsArgs(argv: string[], cwd: string): CallsOptions {
  const { values, positionals } = read(() =>
    parseArgs({ args: argv, strict: true, allowPositionals: true, options: { ...DIR, ...JSON_OUT, ...HELP } }),
  );
  const help = values.help === true;
  if (!help) oneGroup(positionals, 'calls');
  return { group: positionals[0] ?? '', dir: dirOf(values.dir, cwd), json: values.json === true, help };
}

function oneGroup(positionals: string[], command: string): void {
  if (positionals.length === 0) throw new CliUsageError(`Name the group: depthchart ${command} <group id or name>`);
  if (positionals.length > 1) {
    throw new CliUsageError(`Name one group; got ${positionals.length} words. Put a name that has spaces in quotes.`);
  }
}

// ---- replay ----------------------------------------------------------------------------

export interface ReplayOptions {
  group: string;
  targets: Target[];
  /** Null: every call in the group. */
  limit: number | null;
  cap: number;
  yes: boolean;
  json: boolean;
  /** Also replay the calls the folder came with, which this machine did not record (StoredCall.fromRepository). */
  includeRepository: boolean;
  dir: string;
  openaiUpstream: string;
  anthropicUpstream: string;
  /** Null when not given: Google's own address. Ends in /v1beta, as Google's does. */
  googleUpstream: string | null;
  help: boolean;
}

/** `provider:model`, split at the first colon: model names can have colons of their own. */
function targetOf(text: string): Target {
  const at = text.indexOf(':');
  const provider = at === -1 ? '' : text.slice(0, at);
  const model = at === -1 ? '' : text.slice(at + 1);
  if (!PROVIDERS.includes(provider as TargetProvider)) {
    throw new CliUsageError(`--on takes provider:model, where the provider is openai, anthropic or google; got: ${shown(text)}`);
  }
  if (model.trim() === '' || model.length > MAX_MODEL_LENGTH || /[\u0000-\u001f\u007f]/.test(model)) {
    throw new CliUsageError(`--on ${provider}:<model> needs a model name of 1 to ${MAX_MODEL_LENGTH} characters, with no control characters`);
  }
  return makeTarget(provider as TargetProvider, model);
}

export function parseReplayArgs(argv: string[], cwd: string): ReplayOptions {
  negativeValues(argv, { '--limit': (value) => wholeNumber(value, '--limit', Number.MAX_SAFE_INTEGER), '--cap': (value) => wholeNumber(value, '--cap', MAX_CAP) });
  const { values, positionals } = read(() =>
    parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        on: { type: 'string', multiple: true },
        limit: { type: 'string' },
        cap: { type: 'string' },
        yes: { type: 'boolean' },
        'include-repository': { type: 'boolean' },
        ...GOOGLE_UPSTREAM,
        ...JSON_OUT,
        ...DIR,
        ...UPSTREAMS,
        ...HELP,
      },
    }),
  );
  const help = values.help === true;
  const on = values.on ?? [];
  if (!help) {
    oneGroup(positionals, 'replay');
    if (on.length === 0) throw new CliUsageError('Name a model to replay on: --on <provider:model>');
    if (on.length > MAX_TARGETS) throw new CliUsageError(`Replay on at most ${MAX_TARGETS} models at once; got ${on.length} --on`);
  }
  const targets = help ? [] : on.map(targetOf);
  if (new Set(targets.map((t) => t.id)).size !== targets.length) throw new CliUsageError('Two --on name the same model');
  return {
    group: positionals[0] ?? '',
    targets,
    limit: values.limit === undefined ? null : wholeNumber(values.limit, '--limit', Number.MAX_SAFE_INTEGER),
    cap: values.cap === undefined ? DEFAULT_CAP : wholeNumber(values.cap, '--cap', MAX_CAP),
    yes: values.yes === true,
    json: values.json === true,
    includeRepository: values['include-repository'] === true,
    dir: dirOf(values.dir, cwd),
    ...upstreamsOf(values),
    googleUpstream: googleUpstreamOf(values),
    help,
  };
}

// ---- trust -----------------------------------------------------------------------------

export interface TrustOptions {
  dir: string;
  /** Do not ask before sealing. */
  yes: boolean;
  help: boolean;
}

export function parseTrustArgs(argv: string[], cwd: string): TrustOptions {
  const { values, positionals } = read(() =>
    parseArgs({ args: argv, strict: true, allowPositionals: true, options: { yes: { type: 'boolean' }, ...DIR, ...HELP } }),
  );
  if (positionals.length > 0) throw new CliUsageError(`trust takes no arguments, got: ${shown(positionals[0])}`);
  return { dir: dirOf(values.dir, cwd), yes: values.yes === true, help: values.help === true };
}

// ---- feedback --------------------------------------------------------------------------

export interface FeedbackOptions {
  kind: FeedbackKind;
  open: boolean;
  help: boolean;
}

const FEEDBACK_KINDS: readonly FeedbackKind[] = ['bug', 'idea', 'model'];

/** `depthchart feedback [--bug | --idea | --model] [--no-open]`: a bug report unless told otherwise. */
export function parseFeedbackArgs(argv: string[]): FeedbackOptions {
  const { values } = read(() =>
    parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: { bug: { type: 'boolean' }, idea: { type: 'boolean' }, model: { type: 'boolean' }, 'no-open': { type: 'boolean' }, ...HELP },
    }),
  );
  const kinds = FEEDBACK_KINDS.filter((kind) => values[kind] === true);
  if (kinds.length > 1) throw new CliUsageError('Choose one of --bug, --idea and --model');
  return { kind: kinds[0] ?? 'bug', open: values['no-open'] !== true, help: values.help === true };
}
