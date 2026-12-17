import { spawn } from 'node:child_process';
import { win32 } from 'node:path';

/** SystemRoot, when it is a full path on a drive; otherwise where Windows usually is. */
function windowsRoot(env: NodeJS.ProcessEnv): string {
  const root = env.SystemRoot;
  return root !== undefined && /^[A-Za-z]:[\\/]/.test(root) ? root : 'C:\\Windows';
}

/**
 * The program that opens a URL in the browser on `platform`, and its arguments. The URL is
 * one argument, as it is, and no shell reads it: on Windows not `cmd /c start`, since cmd
 * would take each & between a URL's fields for the end of a command.
 *
 * On Windows rundll32 is named by its full path: given a bare name, Windows looks in the
 * current folder first, where a cloned repository could have put a rundll32.com. `open` and
 * `xdg-open` are named bare: on macOS and Linux a bare name is looked for only in PATH, never
 * in the current folder (unless PATH itself names it).
 */
export function browserOpener(platform: NodeJS.Platform, url: string, env: NodeJS.ProcessEnv = process.env): [string, string[]] {
  if (platform === 'darwin') return ['open', [url]];
  if (platform === 'win32') return [win32.join(windowsRoot(env), 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url]];
  return ['xdg-open', [url]];
}

/**
 * Whether `url` is an address the opener may be given: http or https, then printable ASCII
 * with no space and no quote. Not a file: address, a path or an option, and nothing an opener
 * could split or read as something else.
 */
export const isOpenableUrl = (url: string): boolean => /^https?:\/\/[\x21\x23-\x7e]+$/.test(url);

/**
 * Opens `url` in the browser with the system's own opener, and says whether it tried. An
 * address `isOpenableUrl` refuses is not opened; nor is any when there is no opener. Either
 * way the caller has printed the URL.
 */
export function openBrowser(url: string): boolean {
  if (!isOpenableUrl(url)) return false;
  const [command, args] = browserOpener(process.platform, url);
  try {
    // an argument array, never a shell string
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {
      // no browser opener on this machine: the URL is printed
    });
    child.unref();
  } catch {
    // same
  }
  return true;
}
