// `depthchart feedback`: a new-issue address on GitHub, filled in with the version, the OS's
// name and release and Node's version, and nothing else. It prints the address and opens it
// in the browser; it sends nothing itself.
import dns from 'node:dns';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { homedir, hostname, release, type, userInfo } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main, parseFeedbackArgs, type CliIo } from '../src/cli.js';
import { browserOpener } from '../src/cli/browser.js';
import { machineFacts } from '../src/cli/feedback.js';
import { FEEDBACK_TEMPLATES, feedbackUrl, NEW_ISSUE_URL, type FeedbackKind } from '../src/shared/feedback.js';
import { VERSION } from '../src/version.js';

const ROOT = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, ROOT), 'utf8');

/** A terminal that keeps what was printed and what was opened in the browser. */
function terminal(over: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const opened: string[] = [];
  const io: CliIo = {
    out: (line) => void out.push(line),
    err: (line) => void err.push(line),
    ask: async () => '',
    open: (url) => void opened.push(url),
    env: {},
    ...over,
  };
  return { io, out, err, opened };
}

/** A URL's query as [name, value] pairs, in order, decoded. */
const fieldsOf = (url: string) => [...new URL(url).searchParams.entries()];

const FACTS = { version: '0.2.1', os: 'Darwin 25.6.0', node: 'v22.12.0' };

/**
 * What the command says it sends, exactly: nothing itself, but the browser asks GitHub for the
 * address, so GitHub sees what it holds. "Nothing leaves your machine" would not be true.
 */
const SEEN = 'The command sends nothing itself; GitHub sees what the address holds when the form opens, and nothing is posted until you submit it.';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the address', () => {
  it('is the new-issue page of the repository, with the form for each kind', () => {
    expect(NEW_ISSUE_URL).toBe('https://github.com/JayGadhia1/depthchart/issues/new');
    expect(feedbackUrl('bug', FACTS)).toBe(
      'https://github.com/JayGadhia1/depthchart/issues/new?template=bug.yml&version=0.2.1&os=Darwin%2025.6.0&node=v22.12.0',
    );
    expect(feedbackUrl('idea', FACTS)).toBe('https://github.com/JayGadhia1/depthchart/issues/new?template=feature.yml&version=0.2.1');
    expect(feedbackUrl('model', FACTS)).toBe('https://github.com/JayGadhia1/depthchart/issues/new?template=model.yml&version=0.2.1');
  });

  it('fills in only the version, and for a bug the OS and Node, whatever else it is given', () => {
    const more = { ...FACTS, dir: '/Users/someone/secret-project', prompt: 'You are a support bot', key: 'sk-made-up-0000' };
    for (const kind of ['bug', 'idea', 'model'] as const) {
      const url = feedbackUrl(kind, more);
      expect(fieldsOf(url).map(([name]) => name)).toEqual(kind === 'bug' ? ['template', 'version', 'os', 'node'] : ['template', 'version']);
      for (const word of ['secret-project', 'Users', 'support bot', 'sk-made-up']) expect(url, word).not.toContain(word);
    }
  });

  it('leaves out an OS or Node it was not given, for the app, which knows only the version', () => {
    expect(feedbackUrl('bug', { version: '0.2.1' })).toBe('https://github.com/JayGadhia1/depthchart/issues/new?template=bug.yml&version=0.2.1');
  });

  it('encodes every value, so none can add a field or end the query', () => {
    const odd = { version: '1.0.0-beta+exp&x=1', os: 'Windows_NT 10.0 #1 ?a=b&template=x', node: 'v22 / ü' };
    const url = feedbackUrl('bug', odd);
    expect(fieldsOf(url)).toEqual([
      ['template', 'bug.yml'],
      ['version', odd.version],
      ['os', odd.os],
      ['node', odd.node],
    ]);
    expect(new URL(url).hash).toBe('');
    expect(url).not.toMatch(/[ #+ü]/);
    expect(url).toContain('os=Windows_NT%2010.0%20%231%20%3Fa%3Db%26template%3Dx');
  });

  it('fills in only fields its issue form has', () => {
    for (const kind of ['bug', 'idea', 'model'] as const) {
      const form = read(`.github/ISSUE_TEMPLATE/${FEEDBACK_TEMPLATES[kind]}`);
      const ids = [...form.matchAll(/^ {4}id: ([a-z-]+)$/gm)].map((m) => m[1]);
      for (const [name] of fieldsOf(feedbackUrl(kind, FACTS)).slice(1)) expect(ids, `${kind}: ${name}`).toContain(name);
    }
  });
});

describe('depthchart feedback', () => {
  /** The address for this machine, written out: the version, the OS's name and release, Node. */
  const here = (kind: FeedbackKind) => {
    const template = FEEDBACK_TEMPLATES[kind];
    const tail = kind === 'bug' ? `&os=${encodeURIComponent(`${type()} ${release()}`)}&node=${encodeURIComponent(process.version)}` : '';
    return `https://github.com/JayGadhia1/depthchart/issues/new?template=${template}&version=${encodeURIComponent(VERSION)}${tail}`;
  };

  it('reads this machine’s facts: the version, the OS’s name and release, and Node’s version', () => {
    expect(machineFacts()).toEqual({ version: VERSION, os: `${type()} ${release()}`, node: process.version });
  });

  it('prints the bug form’s address by default and opens it in the browser', async () => {
    const t = terminal();
    expect(await main(['feedback'], t.io)).toBe(0);
    expect(t.out).toEqual([here('bug')]);
    expect(t.opened).toEqual([here('bug')]);
    // on stderr, so stdout is the address alone
    expect(t.err).toEqual([`Filled in: Depth Chart ${VERSION}, ${type()} ${release()}, Node ${process.version}. ${SEEN}`]);
  });

  it('takes --bug, --idea and --model', async () => {
    for (const [flag, kind] of [['--bug', 'bug'], ['--idea', 'idea'], ['--model', 'model']] as const) {
      const t = terminal();
      expect(await main(['feedback', flag], t.io), flag).toBe(0);
      expect(t.out, flag).toEqual([here(kind)]);
      expect(t.opened, flag).toEqual([here(kind)]);
    }
    const idea = terminal();
    await main(['feedback', '--idea'], idea.io);
    expect(idea.err).toEqual([`Filled in: Depth Chart ${VERSION}. ${SEEN}`]);
  });

  it('with --no-open prints the address and opens nothing', async () => {
    for (const argv of [['--no-open'], ['--model', '--no-open'], ['--no-open', '--idea']]) {
      const t = terminal();
      expect(await main(['feedback', ...argv], t.io), argv.join(' ')).toBe(0);
      expect(t.out).toHaveLength(1);
      expect(t.out[0]).toMatch(/^https:\/\/github\.com\/JayGadhia1\/depthchart\/issues\/new\?template=/);
      expect(t.opened, argv.join(' ')).toEqual([]);
    }
  });

  it('puts nothing about the folder, the user, the machine’s name or the environment in the address', async () => {
    const env = { OPENAI_API_KEY: 'sk-made-up-feedback-1234', DEPTHCHART_SECRET: 'made-up-secret-5678' };
    const t = terminal({ env, cwd: '/tmp/made-up-project-folder' });
    expect(await main(['feedback'], t.io)).toBe(0);
    const url = t.out[0];
    const printed = [...t.out, ...t.err].join('\n');
    expect(fieldsOf(url).map(([name]) => name)).toEqual(['template', 'version', 'os', 'node']);
    for (const value of [...Object.values(env), 'made-up-project-folder', process.cwd(), homedir(), userInfo().username, hostname()]) {
      if (value.length < 3) continue;
      expect(url, value).not.toContain(value);
      expect(url, value).not.toContain(encodeURIComponent(value));
      expect(printed, value).not.toContain(value);
    }
  });

  it('makes no network request, and starts nothing but the browser', async () => {
    const connect = vi.spyOn(net.Socket.prototype, 'connect');
    const lookup = vi.spyOn(dns, 'lookup');
    const fetched = vi.spyOn(globalThis, 'fetch');
    for (const argv of [['feedback'], ['feedback', '--idea'], ['feedback', '--model', '--no-open'], ['feedback', '--help']]) {
      expect(await main(argv, terminal().io), argv.join(' ')).toBe(0);
    }
    expect(connect).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(fetched).not.toHaveBeenCalled();

    // and by its code: no network module, no fetch, no process of its own beyond the opener
    for (const file of ['src/cli/feedback.ts', 'src/shared/feedback.ts']) {
      const src = read(file);
      expect(src, file).not.toMatch(/node:(?:http|https|http2|net|tls|dns|dgram|child_process)\b/);
      expect(src, file).not.toMatch(/\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon/);
    }
    expect(read('src/cli/feedback.ts')).toMatch(/import \{ openBrowser \} from '\.\/browser\.js';/);
  });

  it('opens the browser with the opener `start` uses: a program and its arguments, never a shell', () => {
    const url = here('bug');
    expect(browserOpener('darwin', url)).toEqual(['open', [url]]);
    expect(browserOpener('linux', url)).toEqual(['xdg-open', [url]]);
    expect(browserOpener('freebsd', url)).toEqual(['xdg-open', [url]]);
    // cmd would end the command at the first & of the address, and run what follows; and
    // rundll32 is named by its full path, since Windows looks for a bare name in the current
    // folder first, where a cloned repository could have put a rundll32.com
    const RUNDLL = 'url.dll,FileProtocolHandler';
    expect(browserOpener('win32', url, { SystemRoot: 'C:\\Windows' })).toEqual(['C:\\Windows\\System32\\rundll32.exe', [RUNDLL, url]]);
    expect(browserOpener('win32', url, { SystemRoot: 'D:\\WINNT' })).toEqual(['D:\\WINNT\\System32\\rundll32.exe', [RUNDLL, url]]);
    // with no SystemRoot, or one that is not a full path on a drive, the usual place
    for (const SystemRoot of [undefined, '', '.', 'Windows', '\\Windows', '..\\x', '\\\\server\\share']) {
      expect(browserOpener('win32', url, { SystemRoot }), String(SystemRoot)).toEqual(['C:\\Windows\\System32\\rundll32.exe', [RUNDLL, url]]);
    }
    const opener = read('src/cli/browser.ts');
    expect(opener).toMatch(/spawn\(command, args, \{ stdio: 'ignore', detached: true \}\)/);
    expect(opener).not.toMatch(/shell:|exec\(|execSync|execFile|'cmd'/);
    expect(read('src/cli/start.ts')).toMatch(/import \{ openBrowser \} from '\.\/browser\.js';/);
  });

  it('refuses two kinds at once, an argument, and options of other commands', async () => {
    for (const argv of [['--bug', '--idea'], ['--idea', '--model'], ['crash'], ['--dir', '.'], ['--json']]) {
      const t = terminal();
      expect(await main(['feedback', ...argv], t.io), argv.join(' ')).toBe(2);
      expect(t.err.at(-1)).toBe('Run "depthchart feedback --help" for the options.');
      expect(t.out).toEqual([]);
      expect(t.opened).toEqual([]);
    }
    expect(() => parseFeedbackArgs(['--bug', '--model'])).toThrow('Choose one of --bug, --idea and --model');
  });

  it('reads its options', () => {
    expect(parseFeedbackArgs([])).toEqual({ kind: 'bug', open: true, help: false });
    expect(parseFeedbackArgs(['--idea', '--no-open'])).toEqual({ kind: 'idea', open: false, help: false });
    expect(parseFeedbackArgs(['--model'])).toEqual({ kind: 'model', open: true, help: false });
    expect(parseFeedbackArgs(['--help']).help).toBe(true);
  });

  it('has its own help, which says what goes in the address, and that GitHub sees it but nothing is posted', async () => {
    const t = terminal();
    expect(await main(['feedback', '--help'], t.io)).toBe(0);
    const help = t.out.join('\n');
    expect(help).toContain('depthchart feedback [--bug | --idea | --model] [--no-open]');
    for (const flag of ['--bug', '--idea', '--model', '--no-open']) expect(help).toContain(flag);
    expect(help).toMatch(/version/);
    expect(help).toMatch(/Node/);
    const prose = help.replace(/\s+/g, ' ');
    expect(prose).toContain(
      "The command sends nothing itself. It opens GitHub's form in your browser, so GitHub sees what the address holds; nothing is posted until you submit it.",
    );
    expect(t.opened).toEqual([]);
  });

  it('never claims that nothing leaves the machine: opening the form sends its address to GitHub', () => {
    for (const file of ['src/cli/help.ts', 'src/cli/feedback.ts', 'README.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md']) {
      const text = read(file).replace(/\s+/g, ' ');
      expect(text, file).not.toMatch(/nothing leaves your machine until/i);
      expect(text, file).not.toMatch(/nothing is sent until you submit/i);
    }
  });
});
