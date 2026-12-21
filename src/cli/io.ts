import { createInterface } from 'node:readline';
import { isatty } from 'node:tty';
import type { Readable, Writable } from 'node:stream';

/** An argument a command cannot use. The command exits 2. */
export class CliUsageError extends Error {}

/** SIGBREAK: Ctrl+Break, on Windows only. */
export type Signal = 'SIGINT' | 'SIGTERM' | 'SIGHUP' | 'SIGBREAK';

export interface Signals {
  on(signal: Signal, listener: () => void): unknown;
  off(signal: Signal, listener: () => void): unknown;
}

/** The terminal and process a command runs in. Everything a command prints goes through here, so tests need no terminal. */
export interface CliIo {
  out(line: string): void;
  err(line: string): void;
  /**
   * Asks one question and resolves with the line typed in answer ('' for Enter alone), or with
   * null when there is no answer: the input ends first (nobody is there to type one), or Ctrl+C.
   */
  ask(question: string): Promise<string | null>;
  /** Where replay keys are read from, and what `run` hands its command. process.env unless replaced (tests). */
  env?: NodeJS.ProcessEnv;
  /** Where relative paths start, and where `run` runs its command. process.cwd() unless replaced. */
  cwd?: string;
  /** Where SIGINT, SIGTERM, SIGHUP and (on Windows) SIGBREAK arrive. The process unless replaced (tests). */
  signals?: Signals;
  /** Opens a URL in the browser, for `start` and `feedback`. openBrowser (browser.ts) unless replaced (tests). */
  open?: (url: string) => void;
  /**
   * Whether the command was started from a terminal, in its foreground process group, so that a
   * Ctrl+C reaches every process in the group. Read from stdin being a terminal, unless replaced (tests).
   */
  foreground?: boolean;
  /**
   * Writes `line` over the line it wrote last, for a count that moves ("7 of 19"); `last` ends the
   * line. Only when stdout is a terminal: elsewhere it is left out, and a command says its line once.
   */
  progress?: (line: string, last?: boolean) => void;
}

/**
 * One line from `input`, after showing `question` on `output`. An input that ends, and Ctrl+C
 * at the question, answer null: no answer, so whoever asked does nothing, and can say why.
 */
export function readAnswer(question: string, input: Readable, output: Writable): Promise<string | null> {
  const terminal = Boolean((input as { isTTY?: boolean }).isTTY && (output as { isTTY?: boolean }).isTTY);
  const lines = createInterface({ input, output, terminal });
  return new Promise((resolve) => {
    lines.once('close', () => resolve(null));
    lines.once('SIGINT', () => lines.close());
    lines.question(question, (answer) => {
      resolve(answer);
      lines.close();
    });
  });
}

export const processIo: CliIo = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  // on stderr, so that stdout carries only what a script asked for
  ask: (question) => readAnswer(question, process.stdin, process.stderr),
  // fd 0 asked directly: process.stdin would open a stream on it
  foreground: isatty(0),
  // fd 1 asked directly, as fd 0 is above
  ...(isatty(1) && { progress: (line: string, last = false) => void process.stdout.write(`\r${line}\u001b[K${last ? '\n' : ''}`) }),
};

// ---- printing ------------------------------------------------------------------------

/** Characters that can act on a terminal: controls (an escape sequence starts with one) and direction overrides. */
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const BREAKS = /[\t\n\v\f\r\u2028\u2029]/g;

/** Recorded text is untrusted. Printed, a line break becomes a space and anything that could act on the terminal a '?'. */
export function shown(text: string): string {
  return text.replace(BREAKS, ' ').replace(UNSAFE, '?');
}

/** JSON.stringify escapes the C0 controls; this escapes the rest of what `shown` replaces, so the JSON still parses to the same value. */
export function safeJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(
    /[\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

const widthOf = (text: string) => [...text].length;

/** Columns two spaces apart, each as wide as its widest cell. No colour, so it reads the same in a file. */
export function table(rows: string[][], align: Array<'left' | 'right'>): string[] {
  const widths = align.map((_, i) => Math.max(...rows.map((row) => widthOf(row[i] ?? ''))));
  return rows.map((row) =>
    align
      .map((side, i) => {
        const cell = row[i] ?? '';
        const pad = ' '.repeat(widths[i] - widthOf(cell));
        return side === 'right' ? pad + cell : cell + pad;
      })
      .join('  ')
      .trimEnd(),
  );
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function usd(amount: number): string {
  if (amount > 0 && amount < 0.01) return '<$0.01';
  return `$${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function duration(ms: number | null): string {
  if (ms === null) return '-';
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

export function size(bytes: number): string {
  const units = ['KB', 'MB', 'GB'];
  if (bytes < 1024) return `${bytes} B`;
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/** Local time to the minute. A time from a hand-edited file may not be a time at all. */
export function when(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '-';
  const two = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}
