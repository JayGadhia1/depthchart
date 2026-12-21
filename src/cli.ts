#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isCommand } from './cli/args.js';
import { demoCommand } from './cli/demo.js';
import { feedbackCommand } from './cli/feedback.js';
import { CliUsageError, processIo, shown, type CliIo } from './cli/io.js';
import { callsCommand, groupsCommand } from './cli/list.js';
import { replayCommand } from './cli/replay.js';
import { runCommand } from './cli/run.js';
import { startCommand } from './cli/start.js';
import { statusCommand } from './cli/status.js';
import { noProxyForLoopback } from './proxy/direct.js';
import { trustCommand } from './cli/trust.js';
import { VERSION } from './version.js';

export {
  parseCallsArgs,
  parseCliArgs,
  parseFeedbackArgs,
  parseFolderArgs,
  parseReplayArgs,
  parseRunArgs,
  upstreamWarnings,
  type CallsOptions,
  type CliOptions,
  type FeedbackOptions,
  type FolderOptions,
  type ReplayOptions,
  type RunOptions,
} from './cli/args.js';
export { CliUsageError, readAnswer, safeJson, shown, table, type CliIo } from './cli/io.js';
export { banner } from './cli/start.js';

/**
 * Runs the CLI and resolves with the exit code: 0 done, 1 a failure, 2 a usage error;
 * for `run`, the command's own. The command is the first word; none means `start`.
 */
export async function main(argv: string[], io: CliIo = processIo): Promise<number> {
  const [first] = argv;
  const named = first !== undefined && !first.startsWith('-');
  const command = named ? first : 'start';
  const rest = named ? argv.slice(1) : argv;
  const cwd = io.cwd ?? process.cwd();
  try {
    if (first === '--version') {
      if (argv.length > 1) throw new CliUsageError('--version takes nothing else');
      io.out(VERSION);
      return 0;
    }
    if (!isCommand(command)) {
      io.err(`Unknown command: ${shown(command)}`);
      io.err('Run "depthchart --help" for the commands.');
      return 2;
    }
    switch (command) {
      case 'start':
        return await startCommand(rest, io, cwd, named);
      case 'run':
        return await runCommand(rest, io, cwd);
      case 'demo':
        return await demoCommand(rest, io, cwd);
      case 'status':
        return await statusCommand(rest, io, cwd);
      case 'groups':
        return await groupsCommand(rest, io, cwd);
      case 'calls':
        return await callsCommand(rest, io, cwd);
      case 'replay':
        return await replayCommand(rest, io, cwd);
      case 'trust':
        return await trustCommand(rest, io, cwd);
      case 'feedback':
        return await feedbackCommand(rest, io);
    }
  } catch (err) {
    // A message can quote a file name from a cloned repository, escape sequences and all.
    if (err instanceof CliUsageError) {
      io.err(shown(err.message));
      io.err(`Run "depthchart ${named ? `${shown(command)} ` : ''}--help" for the options.`);
      return 2;
    }
    io.err(`depthchart: ${shown(err instanceof Error ? err.message : String(err))}`);
    return 1;
  }
}

/** Resolves once everything written to the stream so far has been handed on, so exiting loses none of it. */
const flushed = (stream: NodeJS.WriteStream) => new Promise<void>((resolve) => stream.write('', () => resolve()));

/**
 * A reader that has gone (`depthchart status | head -1`) makes the next write to stdout or stderr fail with
 * EPIPE, or ERR_STREAM_DESTROYED once the stream is torn down. Node emits that as an 'error' event, which with no
 * listener kills the process with a stack trace. Output nobody reads is dropped here instead, so the command ends
 * with the exit code it would have had, as `ls | head` does; and a long-running `start` whose terminal is gone
 * keeps serving. Any other error is thrown again, as it would have been.
 */
export function ignoreClosedOutput(streams: Array<Pick<NodeJS.WriteStream, 'on'>>): void {
  for (const stream of streams) {
    stream.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') return;
      throw err;
    });
  }
}

// Run only when this file is the program, not when a test imports it.
const entry = process.argv[1];
if (entry && existsSync(entry) && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  ignoreClosedOutput([process.stdout, process.stderr]);
  // a second guard beside the direct dispatcher (proxy/direct.ts): Node's env proxy reads NO_PROXY on
  // every request, so nothing this program sends to 127.0.0.1 goes through a proxy, whatever Node does
  noProxyForLoopback(process.env);
  main(process.argv.slice(2)).then(
    async (code) => {
      await Promise.all([flushed(process.stdout), flushed(process.stderr)]);
      process.exit(code);
    },
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
