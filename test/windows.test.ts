// How `run` starts its command on Windows, tested on every platform with made-up folders: found
// as cmd.exe finds a program, but never in the folder it runs in; a .cmd or .bat run through
// cmd.exe with each argument quoted so that it arrives unchanged; and which signals run passes on.
// The same is run for real on Windows in CI (test/cli-commands.test.ts, "on Windows, …").
import { readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { passing } from '../src/cli/run.js';
import { cmdArgument, envValue, findProgram, isProgramFile, windowsLaunch, windowsRoot } from '../src/cli/windows.js';

/** A made-up disk: these files exist, and nothing else (names compared as Windows does, in any case). */
const disk = (...files: string[]) => {
  const there = new Set(files.map((file) => file.toLowerCase()));
  return (path: string) => there.has(path.toLowerCase());
};

const NODEJS = 'C:\\Program Files\\nodejs';
const REPO = 'C:\\Users\\me\\cloned-repo';
const ENV = { Path: `C:\\Windows\\System32;${NODEJS}`, PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC', SystemRoot: 'C:\\Windows' };

describe('envValue', () => {
  it('reads a variable in whatever case it was set, and of two that differ in case, the one Node hands a child', () => {
    expect(envValue({ Path: 'a' }, 'PATH')).toBe('a');
    expect(envValue({ SYSTEMROOT: 'D:\\W' }, 'SystemRoot')).toBe('D:\\W');
    // Node keeps the first name in sorted order: PATH before Path
    expect(envValue({ Path: 'second', PATH: 'first' }, 'Path')).toBe('first');
    expect(envValue({}, 'PATH')).toBeUndefined();
  });

  it('finds the Windows folder by SystemRoot in any case, and falls back when it is not a full path on a drive', () => {
    expect(windowsRoot({ SYSTEMROOT: 'D:\\WINNT' })).toBe('D:\\WINNT');
    for (const SystemRoot of [undefined, '', '.', 'Windows', '\\Windows', '\\\\server\\share']) expect(windowsRoot({ SystemRoot })).toBe('C:\\Windows');
  });
});

describe('findProgram', () => {
  const npm = `${NODEJS}\\npm.cmd`;

  it('finds a bare name on PATH with the extensions PATHEXT lists, as cmd.exe does', () => {
    // npm's folder also holds an extensionless sh script and a .ps1, which Windows cannot start
    const exists = disk(npm, `${NODEJS}\\npm`, `${NODEJS}\\npm.ps1`, `${NODEJS}\\node.exe`);
    expect(findProgram('npm', ENV, REPO, exists)).toBe(npm);
    expect(findProgram('node', ENV, REPO, exists)).toBe(`${NODEJS}\\node.exe`);
    expect(findProgram('NPM', ENV, REPO, exists)).toBe(`${NODEJS}\\NPM.cmd`);
    // a name that has its extension already is taken as it is
    expect(findProgram('npm.cmd', ENV, REPO, exists)).toBe(npm);
    expect(() => findProgram('npm.exe', ENV, REPO, exists)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  });

  it('looks in each folder of PATH in turn, and in each for every extension in PATHEXT order', () => {
    const exists = disk('C:\\a\\tool.cmd', 'C:\\b\\tool.exe', 'C:\\b\\both.cmd', 'C:\\b\\both.exe');
    const env = { PATH: 'C:\\a;C:\\b', PATHEXT: '.COM;.EXE;.BAT;.CMD' };
    expect(findProgram('tool', env, REPO, exists)).toBe('C:\\a\\tool.cmd');
    expect(findProgram('both', env, REPO, exists)).toBe('C:\\b\\both.exe');
    expect(findProgram('both', { ...env, PATHEXT: '.CMD;.EXE' }, REPO, exists)).toBe('C:\\b\\both.cmd');
    // a version number is no extension
    expect(findProgram('python3.12', { PATH: 'C:\\py' }, REPO, disk('C:\\py\\python3.12.exe'))).toBe('C:\\py\\python3.12.exe');
  });

  it('never looks in the folder the command runs in, nor in a PATH folder named relative to it: a cloned repository could put any program there', () => {
    const planted = [`${REPO}\\npm.cmd`, `${REPO}\\npm.bat`, `${REPO}\\node.exe`, `${REPO}\\node.com`, `${REPO}\\bin\\npm.cmd`, 'C:\\npm.cmd'];
    const exists = disk(...planted, npm, `${NODEJS}\\node.exe`);
    expect(findProgram('npm', ENV, REPO, exists)).toBe(npm);
    expect(findProgram('node', ENV, REPO, exists)).toBe(`${NODEJS}\\node.exe`);
    const relative = { PATH: `.;bin;;C:bin;${NODEJS}` };
    expect(findProgram('npm', relative, REPO, exists)).toBe(npm);
    expect(() => findProgram('npm', { PATH: '.;bin;C:' }, REPO, exists)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(() => findProgram('npm', {}, REPO, exists)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  });

  it('takes a PATH folder written in quotes', () => {
    expect(findProgram('npm', { PATH: `"${NODEJS}"` }, REPO, disk(npm))).toBe(npm);
  });

  it('starts only what Windows can: .com, .exe, .bat and .cmd, whatever else PATHEXT lists', () => {
    const exists = disk('C:\\bin\\tool.js', 'C:\\bin\\tool.vbs', 'C:\\bin\\tool.wsf');
    expect(() => findProgram('tool', { PATH: 'C:\\bin', PATHEXT: '.JS;.VBS;.WSF' }, REPO, exists)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    expect(findProgram('tool', { PATH: 'C:\\bin', PATHEXT: '.JS;.CMD' }, REPO, disk('C:\\bin\\tool.js', 'C:\\bin\\tool.cmd'))).toBe('C:\\bin\\tool.cmd');
    // with no PATHEXT, the four
    expect(findProgram('tool', { PATH: 'C:\\bin' }, REPO, disk('C:\\bin\\tool.bat'))).toBe('C:\\bin\\tool.bat');
  });

  it('finds a name with a folder in it from the folder the command runs in, with or without its extension, either slash', () => {
    const exists = disk(`${REPO}\\node_modules\\.bin\\tsx.cmd`, `${REPO}\\node_modules\\.bin\\tsx`, `${REPO}\\dev.cmd`, 'D:\\tools\\x.exe');
    expect(findProgram('./node_modules/.bin/tsx', ENV, REPO, exists)).toBe(`${REPO}\\node_modules\\.bin\\tsx.cmd`);
    expect(findProgram('node_modules\\.bin\\tsx', ENV, REPO, exists)).toBe(`${REPO}\\node_modules\\.bin\\tsx.cmd`);
    expect(findProgram('.\\dev.cmd', ENV, REPO, exists)).toBe(`${REPO}\\dev.cmd`);
    expect(findProgram('.\\dev', ENV, REPO, exists)).toBe(`${REPO}\\dev.cmd`);
    expect(findProgram('D:\\tools\\x', ENV, REPO, exists)).toBe('D:\\tools\\x.exe');
    expect(findProgram('D:/tools/x.exe', ENV, REPO, exists)).toBe('D:\\tools\\x.exe');
  });

  it('says so when a file it was named is there but is no program Windows can start', () => {
    const exists = disk(`${REPO}\\start.ps1`, 'C:\\bin\\serve.js');
    expect(() => findProgram('.\\start.ps1', ENV, REPO, exists)).toThrow(/Windows starts only \.exe, \.com, \.bat and \.cmd files: name the program that runs it first/);
    expect(() => findProgram('serve.js', { PATH: 'C:\\bin' }, REPO, exists)).toThrow(/Windows starts only/);
    expect(() => findProgram('nothing.ps1', ENV, REPO, exists)).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  });

  it('refuses a name Windows would read as another: a trailing dot or space, or a stream after a colon, which would start a .cmd as if it were a program (CVE-2024-36138)', () => {
    const exists = disk(`${NODEJS}\\npm.cmd`, `${NODEJS}\\node.exe`, 'C:\\bin\\x.cmd');
    for (const name of ['npm.cmd.', 'npm.cmd ', 'npm.CMD. .', 'node.exe.', 'C:\\bin\\x.cmd.', 'C:\\bin\\x.cmd ', 'C:\\bin\\x.cmd::$DATA', 'x.cmd:stream', '.\\x.cmd.']) {
      expect(() => findProgram(name, ENV, REPO, exists), JSON.stringify(name)).toThrow(
        expect.objectContaining({ code: 'EINVAL', message: 'a program\'s name may not end with a dot or a space, nor hold a colon, which Windows reads as another name' }),
      );
    }
    // a drive's colon is no stream
    expect(findProgram('C:\\bin\\x.cmd', ENV, REPO, exists)).toBe('C:\\bin\\x.cmd');
    expect(findProgram('C:x.cmd', ENV, 'C:\\bin', exists)).toBe('C:\\bin\\x.cmd');
  });
});

describe('isProgramFile', () => {
  const entry = (kind: 'file' | 'folder' | 'link') => ({ isFile: () => kind === 'file', isDirectory: () => kind === 'folder' });
  const failing = (code: string) => (): never => {
    throw Object.assign(new Error(code), { code });
  };

  it('takes a file, and neither a folder nor nothing', () => {
    expect(isProgramFile('x', () => entry('file'))).toBe(true);
    expect(isProgramFile('x', () => entry('folder'))).toBe(false);
    expect(isProgramFile('x', failing('ENOENT'))).toBe(false);
  });

  it('takes an app execution alias, which stat cannot follow (EACCES) but Windows starts: Store Python\'s python.exe, winget.exe', () => {
    // lstat sees the alias itself: a link, neither file nor folder to Node
    expect(isProgramFile('x', failing('EACCES'), () => entry('link'))).toBe(true);
    expect(isProgramFile('x', failing('EACCES'), () => entry('file'))).toBe(true);
    expect(isProgramFile('x', failing('EACCES'), () => entry('folder'))).toBe(false);
    expect(isProgramFile('x', failing('EACCES'), failing('EACCES'))).toBe(false);
    // only then: a missing file is missing, and a link to nothing is nothing
    for (const code of ['ENOENT', 'ENOTDIR', 'EPERM', 'ELOOP']) expect(isProgramFile('x', failing(code), () => entry('link')), code).toBe(false);
  });
});

/** An app execution alias in WindowsApps, which stat cannot follow. Found, never run: one could open the Store. */
function appAlias(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  const folder = join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WindowsApps');
  try {
    for (const name of readdirSync(folder)) {
      if (!/\.exe$/i.test(name)) continue;
      try {
        statSync(join(folder, name));
      } catch {
        return join(folder, name);
      }
    }
  } catch {
    // no WindowsApps folder
  }
  return undefined;
}

it.runIf(appAlias() !== undefined)('on Windows, finds a program that is an app execution alias (WindowsApps\\python.exe), as libuv did', () => {
  const alias = appAlias()!;
  expect(findProgram(basename(alias, '.exe'), { PATH: dirname(alias), PATHEXT: '.EXE' }, tmpdir()).toLowerCase()).toBe(alias.toLowerCase());
});

// ---- cmd.exe's command line --------------------------------------------------------

/**
 * A model of how cmd.exe expands %NAME% on a command line it is given (not in a batch file): a
 * name it knows becomes its value, %cd:~,% an empty part of the current folder; with any other,
 * the % stays as it is and the scan goes on from the next character.
 */
function expandPercents(line: string, vars: Record<string, string>): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    const close = line[i] === '%' ? line.indexOf('%', i + 1) : -1;
    const name = close < 0 ? '' : line.slice(i + 1, close);
    const value = name.toLowerCase() === 'cd:~,' ? '' : vars[name.toUpperCase()];
    if (close < 0 || value === undefined) {
      out += line[i];
      i += 1;
    } else {
      out += value;
      i = close + 1;
    }
  }
  return out;
}

/** What cmd.exe would act on: every character it reads outside quotes. */
function unquoted(line: string): string {
  let quoted = false;
  let out = '';
  for (const c of line) {
    if (c === '"') quoted = !quoted;
    else if (!quoted) out += c;
  }
  return out;
}

/** The arguments a program built with Microsoft's C runtime (node.exe, python.exe) reads from its command line. */
function crtArgv(line: string): string[] {
  const argv: string[] = [];
  let i = 0;
  for (;;) {
    while (line[i] === ' ' || line[i] === '\t') i += 1;
    if (i >= line.length) return argv;
    let arg = '';
    let quoted = false;
    while (i < line.length && (quoted || (line[i] !== ' ' && line[i] !== '\t'))) {
      if (line[i] === '\\') {
        let n = 0;
        while (line[i] === '\\') {
          n += 1;
          i += 1;
        }
        if (line[i] !== '"') arg += '\\'.repeat(n);
        else {
          arg += '\\'.repeat(n >> 1);
          if (n % 2 === 1) {
            arg += '"';
            i += 1;
          }
        }
      } else if (line[i] === '"') {
        if (quoted && line[i + 1] === '"') {
          arg += '"';
          i += 2;
        } else {
          quoted = !quoted;
          i += 1;
        }
      } else {
        arg += line[i];
        i += 1;
      }
    }
    argv.push(arg);
  }
}

/** Arguments cmd.exe would read as commands, redirections, variables, escapes or separators if they were handed to it carelessly. */
const TRICKY = [
  'a&b', 'a|b', 'a<b>c', '(x)', 'say "hi"', 'a"&b', '"', '\\"', 'a\\"b', '"a b"', 'a\\\\"&b', '\\\\',
  '%PATH%', '%cd%', '%%', '%~dp0', '%cd:~,%', '%PATH', 'PATH%', '!PATH!', 'x^y', '^', '^^&', '^"&',
  'two words', '', ' ', 'end\\', 'C:\\with space\\', 'a,b;c=d', '--flag=1', 'tab\there', "it's", 'caf\u00e9',
  'x" & echo injected> "C:\\marker" & "', 'x" ^& calc ^& "',
];

describe('cmdArgument', () => {
  it('leaves a plain argument as it is, so a batch file\'s %1 is what it would have been', () => {
    for (const arg of ['--version', 'start', '-e', 'C:\\dir\\file.txt', 'src/app.ts', '@scope/pkg', 'a.b-c_d+e#f$g*h?i:j']) expect(cmdArgument(arg)).toBe(arg);
  });

  it('quotes the rest, doubles a quote and the backslashes before it, and breaks up every %', () => {
    expect(cmdArgument('')).toBe('""');
    expect(cmdArgument('two words')).toBe('"two words"');
    expect(cmdArgument('a&b')).toBe('"a&b"');
    expect(cmdArgument('--port=3000')).toBe('"--port=3000"');
    expect(cmdArgument('say "hi"')).toBe('"say ""hi"""');
    expect(cmdArgument('a\\"b')).toBe('"a\\\\""b"');
    expect(cmdArgument('end\\')).toBe('"end\\\\"');
    expect(cmdArgument('%PATH%')).toBe('"%%cd:~,%PATH%%cd:~,%"');
    expect(cmdArgument('!PATH!')).toBe('"!PATH!"');
    expect(cmdArgument('x^y')).toBe('"x^y"');
  });

  it('refuses a line break, which would end cmd.exe\'s command there, and a NUL', () => {
    for (const arg of ['a\nb', 'a\rb', 'a\r\n', 'a\0b']) {
      expect(() => cmdArgument(arg), JSON.stringify(arg)).toThrow('an argument holds a line break or a NUL, which cannot be passed to a .cmd or .bat program');
    }
  });
});

describe('windowsLaunch', () => {
  const exists = disk(`${NODEJS}\\npm.cmd`, `${NODEJS}\\node.exe`, 'C:\\100%\\run.bat');

  it('starts a program as it is, by the full path it was found at', () => {
    expect(windowsLaunch(['node', '-e', 'x & y'], ENV, REPO, exists)).toEqual({ file: `${NODEJS}\\node.exe`, args: ['-e', 'x & y'], options: {} });
  });

  it('runs a .cmd or .bat through cmd.exe, named by its full path, with AutoRun off, delayed expansion off and one quoted command line', () => {
    expect(windowsLaunch(['npm', 'install', 'a b'], ENV, REPO, exists)).toEqual({
      file: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/D', '/E:ON', '/V:OFF', '/S', '/C', `""${NODEJS}\\npm.cmd" install "a b""`],
      options: { argv0: 'cmd.exe', windowsVerbatimArguments: true },
    });
    expect(windowsLaunch(['npm'], { ...ENV, SystemRoot: 'D:\\WINNT' }, REPO, exists).file).toBe('D:\\WINNT\\System32\\cmd.exe');
    // a % in the batch file's own path is broken up too
    expect(windowsLaunch(['C:\\100%\\run.bat'], ENV, REPO, exists).args.at(-1)).toBe('""C:\\100%%cd:~,%\\run.bat""');
  });

  it('builds a line on which cmd.exe expands no variable and sees no special character, and from which the program reads back exactly the arguments given', () => {
    const vars = { PATH: 'C:\\Windows', CD: REPO, '~DP0': 'X' };
    for (const args of [TRICKY, ...TRICKY.map((arg) => [arg])]) {
      const { args: cmdArgs } = windowsLaunch(['npm', ...args], ENV, REPO, exists);
      const line = cmdArgs.at(-1)!;
      // /S: cmd.exe drops the first and the last quote
      expect(line.startsWith('"') && line.endsWith('"')).toBe(true);
      const command = expandPercents(line.slice(1, -1), vars);
      // outside quotes, only characters cmd.exe passes on as they are
      expect(unquoted(command), JSON.stringify(args)).toMatch(/^[A-Za-z0-9#$*+\-./:?@\\_ ]*$/);
      // a batch file passing them on with %* hands its program the same text, read the same way
      expect(crtArgv(command), JSON.stringify(args)).toEqual([`${NODEJS}\\npm.cmd`, ...args]);
    }
  });

  it('refuses an argument with a line break before running anything', () => {
    expect(() => windowsLaunch(['npm', 'a\nb'], ENV, REPO, exists)).toThrow(/line break/);
  });

  it('uses System32\'s cmd.exe whatever ComSpec names', () => {
    expect(windowsLaunch(['npm'], { ...ENV, ComSpec: `${REPO}\\cmd.exe`, COMSPEC: `${REPO}\\cmd.exe` }, REPO, exists).file).toBe('C:\\Windows\\System32\\cmd.exe');
  });

  it('refuses a command line longer than cmd.exe takes, 8,191 characters, rather than have it cut short', () => {
    const line = (args: string[]) => {
      const launch = windowsLaunch(['npm', ...args], ENV, REPO, exists);
      return [launch.options.argv0, ...launch.args].join(' ');
    };
    const room = 8191 - line([]).length - 1;
    expect(line(['a'.repeat(room)])).toHaveLength(8191);
    const tooLong = 'the command is too long for cmd.exe (8,191 characters).';
    expect(() => line(['a'.repeat(room + 1)])).toThrow(expect.objectContaining({ code: 'E2BIG', message: tooLong }));
    // counted as cmd.exe is given it: each % takes 8
    expect(() => line(['%'.repeat(1100)])).toThrow(tooLong);
    expect(() => line(['b'.repeat(4000), 'c'.repeat(4200)])).toThrow(tooLong);
  });

  it('refuses to run a .cmd or .bat in a network folder, which cmd.exe cannot work in; a program itself runs there', () => {
    for (const cwd of ['\\\\server\\share\\app', '\\\\wsl.localhost\\Ubuntu\\home\\me\\app', '//server/share/app']) {
      expect(() => windowsLaunch(['npm', 'start'], ENV, cwd, exists), cwd).toThrow(
        expect.objectContaining({
          code: 'EINVAL',
          message: `cmd.exe, which runs .cmd and .bat programs, cannot work in a network folder (${cwd}): map it to a drive letter, or run the program's own .exe or node directly, as in \`depthchart run -- node server.js\``,
        }),
      );
    }
    expect(windowsLaunch(['node', 'app.js'], ENV, '\\\\server\\share\\app', exists).file).toBe(`${NODEJS}\\node.exe`);
  });
});

describe('passing', () => {
  it('on Windows passes on only SIGTERM: the console has given Ctrl+C, Ctrl+Break and its closing to the command itself; a second Ctrl+C or Ctrl+Break ends it', () => {
    for (const foreground of [true, false]) {
      expect(passing('SIGINT', 'win32', foreground)).toBe('again');
      expect(passing('SIGBREAK', 'win32', foreground)).toBe('again');
      expect(passing('SIGHUP', 'win32', foreground)).toBe('never');
      expect(passing('SIGTERM', 'win32', foreground)).toBe('now');
    }
  });

  it('elsewhere passes every signal on, a SIGINT in a terminal only if the command is still running a moment later', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      expect(passing('SIGINT', platform, true)).toBe('later');
      expect(passing('SIGINT', platform, false)).toBe('now');
      for (const foreground of [true, false]) {
        expect(passing('SIGTERM', platform, foreground)).toBe('now');
        expect(passing('SIGHUP', platform, foreground)).toBe('now');
      }
    }
  });
});
