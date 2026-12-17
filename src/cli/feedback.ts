import { release, type } from 'node:os';
import { feedbackUrl, type FeedbackFacts } from '../shared/feedback.js';
import { VERSION } from '../version.js';
import { parseFeedbackArgs } from './args.js';
import { openBrowser } from './browser.js';
import { helpFor } from './help.js';
import { shown, type CliIo } from './io.js';

/** What a report may be filled in with, read from this machine: the version, the OS's name and release, and Node's version. */
export function machineFacts(): Required<FeedbackFacts> {
  return { version: VERSION, os: `${type()} ${release()}`, node: process.version };
}

/**
 * `depthchart feedback`: prints a new-issue address on GitHub and opens it in the browser. It
 * sends nothing: the browser shows the form, and only the user's own submit sends it.
 */
export async function feedbackCommand(argv: string[], io: CliIo): Promise<number> {
  const opts = parseFeedbackArgs(argv);
  if (opts.help) {
    io.out(helpFor('feedback'));
    return 0;
  }
  const facts = machineFacts();
  const url = feedbackUrl(opts.kind, facts);
  // stdout is the address alone, for a script; what it holds goes to stderr
  io.out(url);
  const filled = opts.kind === 'bug' ? `Depth Chart ${facts.version}, ${facts.os}, Node ${facts.node}` : `Depth Chart ${facts.version}`;
  io.err(`Filled in: ${shown(filled)}. Nothing is sent until you submit the form on GitHub.`);
  if (opts.open) (io.open ?? openBrowser)(url);
  return 0;
}
