import { createHash } from 'node:crypto';
import type { Usage } from '../shared/types.js';
import type { Flag } from './change.js';

export type TargetProvider = 'openai' | 'anthropic' | 'google';

/** A model to replay on. `id` names its result files: see makeTarget. */
export interface Target {
  id: string;
  provider: TargetProvider;
  model: string;
}

/**
 * `${provider}-${model}` in lowercase letters, digits, dots and dashes, so that it can name a
 * file. Where making it so changed the name, a short hash of the name as given follows, so that
 * `a/b`, `a_b` and `a-b` stay three models. Runs written before the hash keep the ids they have.
 */
export function makeTarget(provider: TargetProvider, model: string): Target {
  const name = `${provider}-${model}`;
  const safe = name.toLowerCase().replace(/[^a-z0-9.-]/g, '-');
  if (safe === name) return { id: safe, provider, model };
  return { id: `${safe}-${createHash('sha256').update(`${provider}:${model}`).digest('hex').slice(0, 8)}`, provider, model };
}

/** What a model said, in one shape for every API format. */
export interface Answer {
  text: string;
  toolCalls: Array<{ name: string; arguments: unknown }>;
  finish: 'stop' | 'length' | 'tool' | 'refusal' | 'other';
}

export interface HttpRequest {
  url: URL;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  /** Fields of the recorded body that were changed or dropped, for example `n: sent as 1`. */
  adjusted?: string[];
}

/** `.depthchart/runs/<id>/run.json`. Written when a run starts and again when it ends. */
export interface RunFile {
  version: 1;
  id: string;
  createdAt: string;
  finishedAt?: string;
  groupId: string;
  groupName: string;
  callIds: string[];
  targets: Target[];
  status: 'running' | 'done' | 'cancelled' | 'failed';
  /**
   * The process carrying out the run. A replay from the command line runs outside the
   * server, so a server starting meanwhile must not take its `running` for a crash.
   */
  pid?: number;
  /**
   * Set when a start has said that this run's prompt is gone and its calls are now in several
   * prompts, so that no prompt shows it (see refileRuns): that is said once.
   */
  spreadNoticed?: true;
  /**
   * `cancelled` counts the answers that were never finished; nothing is written for them.
   * `sent` counts every request sent, retries included. `inFlight`, written when a run was
   * stopped, counts the requests that had been sent and were waiting for their answers then:
   * the provider may bill them, and their answers were not kept. Runs written before these
   * were added leave them out.
   */
  counts: { total: number; ok: number; error: number; cannotReplay: number; cancelled: number; sent?: number; inFlight?: number };
  /**
   * The models the run stopped sending to after one answered 401 or 403 (the key is not good
   * for it), with that first answer's status and the provider's words. The rest of their calls
   * are errors that were never sent. Left out when there were none, and by older runs.
   */
  stopped?: Array<{ targetId: string; httpStatus: number; reason: string }>;
}

/** `.depthchart/runs/<run id>/<call id>.<target id>.json`: one replayed answer. */
export interface ReplayResult {
  version: 1;
  runId: string;
  callId: string;
  target: Target;
  path: 'same-format' | 'converted';
  status: 'ok' | 'error' | 'cannot-replay';
  reason?: string;
  httpStatus?: number;
  /** Requests sent for this answer, retries included. Older result files leave it out. */
  attempts?: number;
  answer: Answer | null;
  /** The provider's response body, for same-format answers. */
  raw?: unknown;
  /** What Depth Chart could not carry to the target, or sent in another form. */
  notCarriedOver: string[];
  /**
   * What the target's own library then changed or dropped, for example JSON mode on Anthropic
   * or an output cap. Converted answers only; older result files leave it out, and hold these in `notCarriedOver`.
   */
  libraryWarnings?: string[];
  timing: { totalMs: number };
  usage: Usage | null;
  costUsd: number | null;
  change: { score: number; flags: Flag[] } | null;
}
