// The browser opener `start` and `feedback` share. It opens only a plain http or https
// address: printable ASCII, no space and no quote. Anything else is left alone, and the
// caller has printed it already. spawn is replaced here, so no browser opens.
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';

const { spawned } = vi.hoisted(() => ({ spawned: [] as Array<{ command: string; args: string[]; options: unknown }> }));
vi.mock('node:child_process', () => ({
  spawn: (command: string, args: string[], options: unknown) => {
    spawned.push({ command, args, options });
    return { on: () => undefined, unref: () => undefined };
  },
}));

const { browserOpener, isOpenableUrl, openBrowser } = await import('../src/cli/browser.js');

beforeEach(() => {
  spawned.length = 0;
});

const GOOD = [
  'http://127.0.0.1:4664',
  'https://github.com/JayGadhia1/depthchart/issues/new?template=bug.yml&version=0.2.1&os=Darwin%2025.6.0&node=v22.12.0',
  'https://github.com/JayGadhia1/depthchart/issues/new/choose',
];

const BAD = [
  // another scheme, or none
  'file:///etc/passwd',
  'FILE:///C:/Windows/win.ini',
  'javascript:alert(1)',
  'ftp://example.test/x',
  'HTTPS://github.com/JayGadhia1/depthchart',
  '//github.com/JayGadhia1/depthchart',
  // a Windows path, and paths a program might take as one
  'C:\\Users\\someone\\page.html',
  '\\\\server\\share\\page.html',
  '/etc/passwd',
  // an option for the opener
  '-a Calculator',
  // a space, a quote, a control character, a line break, a non-ASCII letter
  'https://example.test/a b',
  'https://example.test/a"b',
  'https://example.test/"&calc"',
  'https://example.test/a\tb',
  'https://example.test/a\nb',
  'https://example.test/\u0000',
  'https://exämple.test/',
  // nothing after the scheme
  'https://',
  '',
];

it('takes a plain http or https address, and nothing else', () => {
  for (const url of GOOD) expect(isOpenableUrl(url), url).toBe(true);
  for (const url of BAD) expect(isOpenableUrl(url), JSON.stringify(url)).toBe(false);
});

it('opens a plain address with the platform’s opener, the address as one argument', () => {
  for (const url of GOOD) {
    expect(openBrowser(url), url).toBe(true);
    const [command, args] = browserOpener(process.platform, url);
    expect(spawned.at(-1)).toEqual({ command, args, options: { stdio: 'ignore', detached: true } });
  }
  expect(spawned).toHaveLength(GOOD.length);
});

it('opens nothing for a file: address, a Windows path, a space or a quote', () => {
  for (const url of BAD) expect(openBrowser(url), JSON.stringify(url)).toBe(false);
  expect(spawned).toEqual([]);
});

// cmd would end the command at the first & of an address and run what follows; and a bare
// rundll32 would be looked for in the current folder first, where a cloned repository could put one
it.runIf(process.platform === 'win32')('on Windows, opens the address with rundll32 named by its full path, the address one argument and no shell', () => {
  const url = GOOD[1];
  expect(url).toContain('&');
  expect(openBrowser(url)).toBe(true);
  expect(spawned).toHaveLength(1);
  const [{ command, args, options }] = spawned;
  expect(command).toMatch(/^[A-Za-z]:\\/);
  expect(command.toLowerCase()).toBe(win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe').toLowerCase());
  // the real one, on this machine
  expect(existsSync(command)).toBe(true);
  expect(args).toEqual(['url.dll,FileProtocolHandler', url]);
  expect(options).toEqual({ stdio: 'ignore', detached: true });
});
