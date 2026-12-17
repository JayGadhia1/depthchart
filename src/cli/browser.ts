import { spawn } from 'node:child_process';

/**
 * The program that opens a URL in the browser on `platform`, and its arguments. The URL is
 * one argument, as it is, and no shell reads it: on Windows not `cmd /c start`, since cmd
 * would take each & between a URL's fields for the end of a command.
 */
export function browserOpener(platform: NodeJS.Platform, url: string): [string, string[]] {
  if (platform === 'darwin') return ['open', [url]];
  if (platform === 'win32') return ['rundll32', ['url.dll,FileProtocolHandler', url]];
  return ['xdg-open', [url]];
}

/** Opens `url` in the browser with the system's own opener. Nothing happens when there is none: the caller prints the URL. */
export function openBrowser(url: string): void {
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
}
