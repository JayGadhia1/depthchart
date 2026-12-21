import { lstatSync, statSync } from 'node:fs';
import { win32 } from 'node:path';

// How `run` starts its command on Windows. Node starts a program as it is only when it is an
// .exe or a .com, and refuses a .cmd or .bat without a shell: so npm, pnpm, yarn, npx and every
// shim in node_modules\.bin would not start. Each is found here as cmd.exe would find it, though
// never in the folder the command runs in, and a .cmd or .bat is run through cmd.exe with every
// argument quoted for it. No shell string is ever built from an argument as it was given.

/**
 * A variable of `env` read as Windows reads it, in any case. Of two names that differ only in
 * case, the first in sorted order: the one Node hands a child process.
 */
export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  const [key] = Object.keys(env)
    .filter((each) => each.toUpperCase() === upper)
    .sort();
  return key === undefined ? undefined : env[key];
}

/** SystemRoot, when it is a full path on a drive; otherwise where Windows usually is. */
export function windowsRoot(env: NodeJS.ProcessEnv): string {
  const root = envValue(env, 'SystemRoot');
  return root !== undefined && /^[A-Za-z]:[\\/]/.test(root) ? root : 'C:\\Windows';
}

/** What Windows can start: programs itself, batch files through cmd.exe. */
const STARTABLE = ['.com', '.exe', '.bat', '.cmd'];
const BATCH = /\.(?:bat|cmd)$/i;

/** The extensions PATHEXT lists that Windows can start, in its order; the four when it lists none. */
function extensions(env: NodeJS.ProcessEnv): string[] {
  const listed = (envValue(env, 'PATHEXT') ?? '')
    .split(';')
    .map((ext) => ext.toLowerCase())
    .filter((ext) => STARTABLE.includes(ext));
  return listed.length > 0 ? [...new Set(listed)] : STARTABLE;
}

/**
 * The folders of PATH that are full paths. A relative one (`.`, `bin`, an empty entry, `C:bin`)
 * would name a folder of the cloned repository the command may be running in.
 */
function pathFolders(env: NodeJS.ProcessEnv): string[] {
  return (envValue(env, 'PATH') ?? '')
    .split(';')
    .map((folder) => folder.replace(/^"(.*)"$/, '$1'))
    .filter((folder) => /^(?:[A-Za-z]:)?[\\/]/.test(folder));
}

interface Entry {
  isFile(): boolean;
  isDirectory(): boolean;
}

/**
 * Whether `path` is a file Windows could start. An app execution alias in WindowsApps (the Store's
 * python.exe and py.exe, winget.exe, wt.exe) is a link stat cannot follow, failing with EACCES,
 * though Windows starts it: so on EACCES alone the entry itself is looked at, and taken unless it
 * is a folder.
 */
export function isProgramFile(path: string, stat: (path: string) => Entry = statSync, lstat: (path: string) => Entry = lstatSync): boolean {
  try {
    return stat(path).isFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EACCES') return false;
    try {
      return !lstat(path).isDirectory();
    } catch {
      return false;
    }
  }
}

const isFile = (path: string): boolean => isProgramFile(path);

function failure(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * The file Windows would start for `name`. A name with a folder in it is taken from `cwd`, the
 * folder the command runs in. A bare name is looked for in each folder of PATH in turn, with each
 * extension of PATHEXT in turn, as cmd.exe does; but never in `cwd` first, as cmd.exe and
 * CreateProcess both do, since a cloned repository could put an npm.cmd or a node.exe there
 * (PowerShell does not look there either). A name with its extension already is taken as it is.
 * Throws an error with code ENOENT when there is nothing to start.
 */
export function findProgram(name: string, env: NodeJS.ProcessEnv, cwd: string, exists: (path: string) => boolean = isFile): string {
  // Windows drops a trailing dot or space, and reads name:stream as the file name: `npm.cmd.` and
  // `npm.cmd::$DATA` would start npm.cmd, though nothing here would see it is one (CVE-2024-36138)
  if (/[. ]$/.test(name) || name.replace(/^[A-Za-z]:/, '').includes(':')) {
    throw failure('a program\'s name may not end with a dot or a space, nor hold a colon, which Windows reads as another name', 'EINVAL');
  }
  const named = /[\\/]/.test(name) || /^[A-Za-z]:/.test(name);
  const places = named ? [win32.resolve(cwd, name)] : pathFolders(env).map((folder) => win32.join(folder, name));
  const exts = extensions(env);
  const startable = STARTABLE.includes(win32.extname(name).toLowerCase());
  for (const place of places) {
    const found = (startable ? [place] : exts.map((ext) => place + ext)).find(exists);
    if (found !== undefined) return found;
  }
  if (!startable && win32.extname(name) !== '' && places.some(exists)) {
    throw failure('Windows starts only .exe, .com, .bat and .cmd files: name the program that runs it first, as in `depthchart run -- node app.js`', 'EFTYPE');
  }
  throw failure(`${name} not found`, 'ENOENT');
}

/** Characters cmd.exe passes on as they are, outside quotes too; and a batch file's %1 splits on none of them. */
const PLAIN = /^[A-Za-z0-9#$*+\-./:?@\\_]+$/;

/** No %NAME% is left for cmd.exe to expand: %cd:~,% is always an empty string, and the % before it stays as it is. */
const unexpandable = (text: string) => text.replace(/%/g, '%%cd:~,%');

/**
 * One argument on cmd.exe's command line, written so that cmd.exe, and a batch file passing it
 * on with %* or %1 as npm's and every other shim does, hands the program it runs exactly `arg`.
 * Anything but plain characters is quoted, so that cmd.exe reads & | < > ( ) ^ ! , ; = and
 * spaces as text; a quote inside is doubled, which a program reads as one quote and which leaves
 * cmd.exe's own quoting as it was, and the backslashes before it doubled, as a program expects;
 * and each % is broken up, since cmd.exe expands %NAME% inside quotes too. This is what Rust's
 * standard library does for batch files since CVE-2024-24576.
 */
export function cmdArgument(arg: string): string {
  // cmd.exe would end the command at a line break, and run what follows as another
  if (/[\0\r\n]/.test(arg)) throw failure('an argument holds a line break or a NUL, which cannot be passed to a .cmd or .bat program', 'EINVAL');
  if (PLAIN.test(arg) && !arg.endsWith('\\')) return arg;
  let quoted = '';
  let backslashes = 0;
  for (const c of arg) {
    if (c === '\\') backslashes += 1;
    else {
      if (c === '"') quoted += `${'\\'.repeat(backslashes)}"`;
      backslashes = 0;
    }
    quoted += c;
  }
  return `"${unexpandable(quoted)}${'\\'.repeat(backslashes)}"`;
}

/** The most characters cmd.exe takes on its command line. */
const CMD_LIMIT = 8191;

export interface Launch {
  file: string;
  args: string[];
  /** For cmd.exe: its command line passed exactly as written here. */
  options: { argv0?: string; windowsVerbatimArguments?: boolean };
}

/**
 * How to start `command` on Windows. A program is started as it is, by the full path it was found
 * at. A .cmd or .bat is run by cmd.exe, named by its full path for the same reason; with /D, so no
 * AutoRun command from the registry runs first, /E:ON for the %cd:~,% above, /V:OFF so that ! is
 * never read as a variable, and /S /C: cmd.exe drops the outer quotes and runs the line inside.
 */
export function windowsLaunch(command: string[], env: NodeJS.ProcessEnv, cwd: string, exists: (path: string) => boolean = isFile): Launch {
  const [name, ...args] = command;
  const file = findProgram(name, env, cwd, exists);
  if (!BATCH.test(file)) return { file, args, options: {} };
  // cmd.exe would say it cannot, and run the program in the Windows folder instead
  if (/^[\\/]{2}/.test(cwd)) {
    throw failure(
      `cmd.exe, which runs .cmd and .bat programs, cannot work in a network folder (${cwd}): map it to a drive letter, or run the program's own .exe or node directly, as in \`depthchart run -- node server.js\``,
      'EINVAL',
    );
  }
  // a Windows file name holds no quote
  const line = [`"${unexpandable(file)}"`, ...args.map(cmdArgument)].join(' ');
  const launch: Launch = {
    file: win32.join(windowsRoot(env), 'System32', 'cmd.exe'),
    args: ['/D', '/E:ON', '/V:OFF', '/S', '/C', `"${line}"`],
    options: { argv0: 'cmd.exe', windowsVerbatimArguments: true },
  };
  // cmd.exe would cut a longer line short, wherever that falls
  if (['cmd.exe', ...launch.args].join(' ').length > CMD_LIMIT) throw failure('the command is too long for cmd.exe (8,191 characters).', 'E2BIG');
  return launch;
}
