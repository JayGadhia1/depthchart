import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { APICallError } from 'ai';
import type { Grouper } from '../group/grouper.js';
import { answerTexts, joinHoldsSecret, scrubSecrets } from '../record/redact.js';
import { estimateUsage, extractUsage } from '../record/usage.js';
import type { EventHub } from '../server/events.js';
import type { CallSummary, PriceSource, Recording, Usage } from '../shared/types.js';
import { newRecordingId } from '../store/paths.js';
import type { StoredCall } from '../store/store.js';
import { answerOf } from './answer.js';
import { changeBetween } from './change.js';
import { continues, indexConversations, rebuildConversation, type ConversationIndex } from './conversation.js';
import { convertedOutputLimit, countedRequest, forTarget, sendConverted, toNeutral, type Neutral, type SdkResult } from './convert.js';
import { IMAGE_TOKENS_AT_MOST, MAX_PDF_PAGES, PDF_PAGE_TOKENS, requestTokens, TOOLS_OVERHEAD_TOKENS, type RequestCount } from './count.js';
import type { Keys } from './keys.js';
import { ANSWER_TOO_LARGE, isAnswerTooLarge, readAnswer } from './limit.js';
import {
  BELOW_THRESHOLD,
  checkProjectPrice,
  costOf,
  isLongPrompt,
  isSearchModel,
  loadPriceOverrides,
  priceFactors,
  priceFor,
  ratesFor,
  searchPriceNote,
  type Price,
} from './prices.js';
import { createRunStore } from './runs.js';
import { refusesKey } from './refusal.js';
import { pathFor, replayable, replayAsks, sameFormatRequest } from './sameFormat.js';
import { makeTarget, type Answer, type HttpRequest, type ReplayResult, type RunFile, type Target, type TargetProvider } from './types.js';
import { mayResend, newWire, watchedFetch, type Wire } from './wire.js';

export interface Estimate {
  /** Replayable calls × targets: what the run would send first. The cap must hold these. */
  requests: number;
  /**
   * The most requests the run can send, retries included: a request that gets a 429, 500, 502,
   * 503 or 529, or whose connection fails before any of the request is written, is tried up to
   * twice more while the cap leaves room. Never more than the cap.
   */
  maxRequests: number;
  /** `fromRepository`: the call came with the folder, and is left out because the request did not include such calls. */
  cannotReplay: Array<{ callId: string; reason: string; fromRepository?: true }>;
  /** How many of the calls counted are kept cases from depthchart/cases (a repository), not this machine's own recordings. */
  fromCases: number;
  /**
   * How many of the calls counted came with the folder in .depthchart/recordings and were not
   * recorded on this machine: included because the request asked (`includeRepository`), and costed as kept cases are.
   */
  fromRepository: number;
  /**
   * How many calls recorded here are written out from an earlier turn that is a kept case (no
   * recording gives its id, as when the user kept it): the estimate costs them as kept cases.
   */
  fromCaseTurns: number;
  /**
   * How many of the calls counted continue a conversation kept at the provider
   * (previous_response_id, item_reference) and were written out from this folder's recordings:
   * the request sent is not the one recorded, byte for byte. The counts are of what is sent.
   */
  rebuilt: number;
  /**
   * How many calls recorded fewer input tokens than the request that will be sent holds,
   * by Depth Chart's own count; for those the larger count is used, marked as estimated.
   */
  undercounted: number;
  /**
   * Input tokens are the larger of the recorded count and Depth Chart's count of the request
   * that will be sent; output tokens are as recorded. `estimated` when any count used was a
   * local estimate. `price` says where the price came from, and is null when the cost is unknown.
   */
  perTarget: Array<{
    target: Target;
    inputTokens: number;
    outputTokens: number;
    costUsd: number | null;
    estimated: boolean;
    price: { source: PriceSource; asOf: string } | null;
    /** The output tokens if every answer ran to the limit its request sets (a thinking budget included); null when a call sets none. */
    maxOutputTokens: number | null;
    /** The worst case: the input as counted, and every answer at its limit, priced at the output rate. Null when either is unknown. */
    upToUsd: number | null;
    /** How many calls set no output limit for this model, so that the worst case has no bound. */
    noOutputLimit: number;
    /**
     * For a price from this project's depthchart/prices.json, which a cloned repository can
     * ship: `unchecked` when there is no bundled price to compare it with, `lower` when it is
     * below the bundled price, `not-lower` otherwise. Null for any other price. The "up to"
     * figure uses the same price.
     */
    priceCheck: 'unchecked' | 'lower' | 'not-lower' | null;
    /** What to tell the user about an `unchecked` or `lower` price, in a sentence; null otherwise. */
    priceWarning: string | null;
    /** Images in the requests whose tokens are assumed (the most the provider counts for one image), not counted. */
    assumedImages: number;
    /** Why, in a sentence, when `assumedImages` is above 0; the input count is then marked estimated. */
    imageNote: string | null;
    /** PDF pages the expected figure counts at PDF_PAGE_TOKENS each: the page objects each PDF shows, at least one. */
    documentPages: number;
    /**
     * Inline PDFs the worst case counts at MAX_PDF_PAGES pages for the target's provider, whatever
     * they show: those no provider's count vouches for (kept cases, recordings made here without
     * reported usage), and those whose pages could not be counted, unless the count is the target's own.
     */
    pdfDocuments: number;
    /** The part of `upToUsd` that allows for those PDFs' pages; null when there are none or `upToUsd` is null. */
    pdfAllowanceUsd: number | null;
    /**
     * Inline files that are neither a PDF nor UTF-8 text. Such a call cannot be replayed, so this
     * is 0 for any call the estimate counts; when it is not, `upToUsd` is null.
     */
    unboundedDocuments: number;
    /** Other inline files, counted by their text. */
    textFiles: number;
    /** What was assumed about documents and files, in sentences; null when nothing was. */
    documentNote: string | null;
    /** What else the worst case allows for, in sentences: reasoning stored with the provider, and prices above the base rate. */
    ceilingNotes: string[];
  }>;
  overCap: boolean;
  missingKeys: TargetProvider[];
  /** Starts exactly this run, once, within 10 minutes. */
  confirm: string;
}

export interface EstimateOptions {
  /**
   * Also count the calls that came with the folder (StoredCall.fromRepository). Left out otherwise:
   * nothing vouches for them, and they may have been put there to be replayed with the user's key.
   */
  includeRepository?: boolean;
}

/** Why a call the folder came with is not in the run, when such calls were not asked for. */
export const LEFT_OUT_FROM_REPOSITORY =
  'it was not recorded on this machine (it came with the folder, as from a repository), so it is left out unless calls from the repository are included';

export interface Engine {
  estimate(groupId: string, callIds: string[], targets: Target[], cap?: number, options?: EstimateOptions): Promise<Estimate>;
  start(confirm: string): Promise<RunFile>;
  /**
   * A run this process is carrying out, as its run.json will say, with what it has sent,
   * answered and failed so far; null for any other run (one finished, or one a replay from the
   * command line is carrying out, whose run.json says how far it is).
   */
  progress(runId: string): RunFile | null;
  /** False when no run of that id is going on in this process, such as one a replay from the command line is carrying out. */
  cancel(runId: string): boolean;
  /** Cancels every run in progress and resolves once each has written its final run.json. */
  cancelAll(): Promise<void>;
}

export interface EngineDeps {
  /** The project folder. */
  dir: string;
  readCall(id: string): Promise<StoredCall | null>;
  grouper: Pick<Grouper, 'groups' | 'callsIn'>;
  keys: Keys;
  /** The upstreams the server was started with: the only places an OpenAI or Anthropic key goes. */
  upstreams: { openai: URL; anthropic: URL };
  /** Tests and the no-cost demo only, never a flag. Left out, Google calls go to Google's own address. */
  googleBaseUrl?: string;
  events: EventHub;
  now?: () => Date;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** How long one attempt may take. 300 seconds unless replaced (tests). */
  requestTimeoutMs?: number;
  /** How often a run in progress writes its counts so far to its run.json. Every second unless replaced (tests). */
  progressEveryMs?: number;
  /** The prices to use: the project's depthchart/prices.json unless replaced (the demo's own). */
  prices?: () => Promise<Record<string, Price>>;
  /** The demo: a replay goes only to a model `prices` names, so no real model's name shows a fake answer. */
  onlyPriced?: boolean;
}

/** The request to estimate was not one Depth Chart can run. The API answers 400. */
export class InvalidRunRequestError extends Error {
  name = 'InvalidRunRequestError';
}

export type RefusalCode = 'unknown' | 'expired' | 'used' | 'missing-keys' | 'over-cap';

/** `start` would not start this run. The API answers 409. */
export class RunRefusedError extends Error {
  name = 'RunRefusedError';
  constructor(
    readonly code: RefusalCode,
    message: string,
  ) {
    super(message);
  }
}

const PROVIDERS: TargetProvider[] = ['openai', 'anthropic', 'google'];
const CONFIRM_TTL_MS = 10 * 60_000;
/** Codes are only held in memory; past this many, the oldest are forgotten. */
const MAX_PENDING = 100;
export const DEFAULT_CAP = 200;
export const MAX_CAP = 5000;
export const MAX_TARGETS = 3;
export const MAX_MODEL_LENGTH = 200;
const PER_PROVIDER = 4;
export const MAX_ATTEMPTS = 3;
/**
 * The answers that say the provider did not carry out the request, so sending it again
 * cannot bill it twice. Not 504 or 524: a gateway gave up waiting, and the provider may
 * have finished, and billed, the work behind it.
 */
const RETRIED_STATUSES = new Set([429, 500, 502, 503, 529]);
const BACKOFF_MS = 500;
const MAX_RETRY_AFTER_MS = 30_000;
const REQUEST_TIMEOUT_MS = 300_000;
/** A run going on rewrites its run.json this often when its counts moved, so the app and `status` see it move. */
const PROGRESS_EVERY_MS = 1000;
const MAX_REASON = 300;
const CHANGED = 'the recorded call changed since the estimate, so it was not sent';

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** How long to wait before attempt `failedAttempts + 1`: retry-after when the provider gave one, at most 30 s; else 500 ms doubling, with jitter. */
export function retryDelay(failedAttempts: number, retryAfter: string | null | undefined, nowMs: number, random: () => number = Math.random): number {
  const text = typeof retryAfter === 'string' ? retryAfter.trim() : '';
  let asked: number | null = null;
  if (/^\d+$/.test(text)) asked = Number(text) * 1000;
  // an HTTP date always starts with the day's name
  else if (/^[A-Za-z]/.test(text) && !Number.isNaN(Date.parse(text))) asked = Math.max(0, Date.parse(text) - nowMs);
  if (asked !== null) return Math.min(asked, MAX_RETRY_AFTER_MS);
  const base = BACKOFF_MS * 2 ** (failedAttempts - 1);
  return Math.round(base + (random() * base) / 2);
}

/** What a key becomes in a reason, an answer or a run file. */
const KEY_REDACTED = '[key]';

/**
 * Every occurrence of each key, also as it appears inside a JSON string, becomes [key]. Longest
 * first, in case one key contains another. Whole keys only: safe on serialised JSON, where it is
 * the last pass over each run file (pieces of a key are scrubbed from the value before).
 */
function redactWholeKeys(text: string, keys: string[]): string {
  let out = text;
  for (const key of [...keys].sort((a, b) => b.length - a.length)) {
    out = out.replaceAll(key, KEY_REDACTED);
    const escaped = JSON.stringify(key).slice(1, -1);
    if (escaped !== key) out = out.replaceAll(escaped, KEY_REDACTED);
  }
  return out;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const causeOf = (err: unknown): string => (err instanceof Error && err.cause instanceof Error ? err.cause.message : messageOf(err));

/** The provider's own error text from a body: `error.message` when it is JSON that has one, else the text. */
function providerMessage(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    const error = isObject(parsed) ? parsed.error : undefined;
    const message = isObject(error) ? error.message : isObject(parsed) ? parsed.message : undefined;
    if (typeof message === 'string' && message.trim() !== '') return message;
  } catch {
    // not JSON: the text itself
  }
  return text;
}

/**
 * The model a prompt's calls were recorded on: the one most of them named, the most recent on a
 * tie, as the board's starter is chosen. Null when none names one.
 */
function recordedModelOf(members: CallSummary[]): { provider: TargetProvider; model: string } | null {
  const byModel = new Map<string, { count: number; last: string; kind: CallSummary['kind'] }>();
  for (const call of members) {
    if (call.model === null) continue;
    const entry = byModel.get(call.model) ?? { count: 0, last: '', kind: call.kind };
    entry.count += 1;
    if (call.recordedAt > entry.last) entry.last = call.recordedAt;
    byModel.set(call.model, entry);
  }
  let best: [string, { count: number; last: string; kind: CallSummary['kind'] }] | null = null;
  for (const entry of byModel) if (!best || entry[1].count > best[1].count || (entry[1].count === best[1].count && entry[1].last > best[1].last)) best = entry;
  return best && { provider: best[1].kind === 'anthropic.messages' ? 'anthropic' : 'openai', model: best[0] };
}

/**
 * The models to replay on: one to MAX_TARGETS, and one more when it is the `recorded` model
 * itself (the starter "again", a baseline of the model's own variation).
 */
function checkedTargets(targets: unknown, recorded: { provider: TargetProvider; model: string } | null = null): Target[] {
  if (!Array.isArray(targets) || targets.length === 0 || targets.length > MAX_TARGETS + 1) {
    throw new InvalidRunRequestError(`choose one to ${MAX_TARGETS} models to replay on`);
  }
  const again = recorded !== null && targets.some((t) => isObject(t) && t.provider === recorded.provider && t.model === recorded.model);
  if (targets.length > MAX_TARGETS + (again ? 1 : 0)) throw new InvalidRunRequestError(`choose one to ${MAX_TARGETS} models to replay on`);
  const checked = targets.map((t) => {
    if (!isObject(t) || !PROVIDERS.includes(t.provider as TargetProvider)) throw new InvalidRunRequestError('a target names a provider Depth Chart cannot replay on');
    const model = t.model;
    if (typeof model !== 'string' || model.trim() === '' || model.length > MAX_MODEL_LENGTH || /[\x00-\x1f\x7f]/.test(model)) {
      throw new InvalidRunRequestError(`a model name must be 1 to ${MAX_MODEL_LENGTH} characters, with no control characters`);
    }
    // the id names result files, so it is always made here, never taken from the caller
    return makeTarget(t.provider as TargetProvider, model);
  });
  if (new Set(checked.map((t) => t.id)).size !== checked.length) throw new InvalidRunRequestError('two targets name the same model');
  return checked;
}

function capOf(cap: unknown): number {
  if (typeof cap !== 'number' || !Number.isFinite(cap)) return DEFAULT_CAP;
  return Math.min(MAX_CAP, Math.max(1, Math.floor(cap)));
}

const providersOf = (targets: Target[]): TargetProvider[] => PROVIDERS.filter((p) => targets.some((t) => t.provider === p));

/** A hand-edited case could hold any number; a count is never negative. */
const tokens = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);

/**
 * What the worst case adds for each Responses reasoning item the provider looks up by id: the
 * stored reasoning it reads, which the request's bytes do not show.
 */
const STORED_REASONING_TOKENS = 1000;

/** What was assumed about a model's documents and files, in sentences; null when nothing was. */
function documentNote(assumed: { pages: number; pdfs: number; textFiles: number; unbounded: number }, provider: TargetProvider): string | null {
  const notes: string[] = [];
  const perPage = (PDF_PAGE_TOKENS.text + PDF_PAGE_TOKENS.image).toLocaleString('en-US');
  if (assumed.pages > 0) {
    notes.push(
      `${assumed.pages === 1 ? '1 PDF page is' : `${assumed.pages} PDF pages are`} counted at ${perPage} tokens each ` +
        `(${PDF_PAGE_TOKENS.text.toLocaleString('en-US')} for its text and ${PDF_PAGE_TOKENS.image.toLocaleString('en-US')} for its image).`,
    );
  }
  if (assumed.pdfs > 0) {
    const pages = MAX_PDF_PAGES[provider];
    const why = provider === 'google' ? 'the most pages any provider documents for one PDF' : 'the most pages a provider accepts in one request';
    notes.push(
      // a kept case's PDF, or one in a recording made here with no counts of its own: not only kept cases
      `The most it can cost counts ${assumed.pdfs === 1 ? 'the PDF' : `each of the ${assumed.pdfs} PDFs`} at ${pages.toLocaleString('en-US')} pages, ` +
        `${why}, whatever ${assumed.pdfs === 1 ? 'it shows' : 'they show'}.`,
    );
  }
  if (assumed.unbounded > 0) {
    notes.push(
      `${assumed.unbounded === 1 ? '1 file is' : `${assumed.unbounded} files are`} neither a PDF nor text, ` +
        `so ${assumed.unbounded === 1 ? 'its' : 'their'} cost cannot be bounded before sending.`,
    );
  }
  if (assumed.textFiles > 0) notes.push(`${assumed.textFiles === 1 ? '1 file is counted by its text' : `${assumed.textFiles} files are counted by their text`}.`);
  return notes.length > 0 ? notes.join(' ') : null;
}

/**
 * Whether a recorded input count made on this machine fits the request that will be sent, by
 * Depth Chart's rough count of it. A provider counts its own way, and the rough count reads
 * JSON punctuation as text, so it often comes out a little above a true count; only a request
 * that holds clearly more (a quarter more, and 100 tokens more) shows a count too low to
 * believe. A kept case gets no such leeway: anyone could have written it.
 */
const believable = (recorded: number, sent: number) => sent <= recorded * 1.25 + 100;

/**
 * How many more input tokens the worst case allows when the call was recorded on another model
 * than the one it is replayed on: a provider's count is for its own tokenizer. Anthropic says its
 * newer tokenizers count "approximately 30% more tokens" for the same text than its earlier ones;
 * Depth Chart allows 35% for any change of model, across providers too, where no figure is published.
 */
export const OTHER_MODEL_TOKENS = 1.35;

/** The line under the estimate for calls whose input the worst case counted at OTHER_MODEL_TOKENS times, with what it added. */
function rescaledNote({ calls, images, tools }: { calls: number; images: boolean; tools: boolean }): string {
  const extras = [
    ...(images ? ['each image and PDF page again at the most this model counts for one'] : []),
    ...(tools ? [`${TOOLS_OVERHEAD_TOKENS.toLocaleString('en-US')} tokens for this model’s instructions for tools, which another provider’s count leaves out`] : []),
  ];
  // worded for any change of model: replaying on OpenAI or Google, Anthropic's own figure (the README gives it) means nothing
  const allowance = `${Math.round((OTHER_MODEL_TOKENS - 1) * 100)}%`;
  return (
    `A different model can count more tokens for the same text; the most it can cost allows ${allowance} more input for ${calls === 1 ? 'the call' : `the ${calls} calls`} recorded on another model` +
    `${extras.length > 0 ? `, and adds ${extras.join(' and ')}` : ''}.`
  );
}

/** A token limit as a request states it, or null when it states none that a provider could use. */
const limitIn = (x: unknown): number | null => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : null);

/**
 * The most output tokens one replay of `rec` on `target` can bring back: the limit the request
 * that is sent carries, or null when it carries none and the model's own maximum applies. A
 * same-format replay sends the recorded body, where a thinking budget larger than the limit is
 * the larger bound; a converted one carries the recorded limit and no thinking.
 */
function outputLimit(rec: Recording, target: Target): number | null {
  const body = isObject(rec.request.body) ? rec.request.body : {};
  if (pathFor(rec, target) === 'converted') {
    try {
      return limitIn(convertedOutputLimit(toNeutral(rec), target));
    } catch {
      return null;
    }
  }
  if (rec.kind === 'openai.responses') return limitIn(body.max_output_tokens);
  if (rec.kind === 'openai.chat') {
    const limits = [limitIn(body.max_completion_tokens), limitIn(body.max_tokens)].filter((n) => n !== null);
    return limits.length > 0 ? Math.max(...limits) : null;
  }
  const limit = limitIn(body.max_tokens);
  const thinking = isObject(body.thinking) ? limitIn(body.thinking.budget_tokens) : null;
  return limit === null ? null : Math.max(limit, thinking ?? 0);
}

/**
 * What a replay of this call would send, as a hash. A kept case can change on disk
 * (a git pull) between the estimate and the run; the run sends only calls whose
 * fingerprint is the one the user confirmed. The `group` a case gains when kept is
 * not part of it, so keeping a call in between is no change. Null when the request
 * cannot be serialised at all.
 */
function fingerprintOf(rec: Recording): string | null {
  try {
    return createHash('sha256')
      .update(JSON.stringify([rec.provider, rec.kind, rec.path, rec.request.headers, rec.request.body]))
      .digest('hex');
  } catch {
    return null;
  }
}

/** Waiting turns for a limited number of places, given up when the run is cancelled. */
class Limiter {
  private free: number;
  private readonly waiting: Array<() => void> = [];

  constructor(places: number) {
    this.free = places;
  }

  /** A release function, or null when the signal aborted first. */
  acquire(signal: AbortSignal): Promise<(() => void) | null> {
    if (signal.aborted) return Promise.resolve(null);
    if (this.free > 0) {
      this.free -= 1;
      return Promise.resolve(this.releaser());
    }
    return new Promise((resolve) => {
      const wake = () => {
        signal.removeEventListener('abort', onAbort);
        this.free -= 1;
        resolve(this.releaser());
      };
      const onAbort = () => {
        const at = this.waiting.indexOf(wake);
        if (at !== -1) this.waiting.splice(at, 1);
        resolve(null);
      };
      this.waiting.push(wake);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.free += 1;
      this.waiting.shift()?.();
    };
  }
}

interface Pending {
  groupId: string;
  groupName: string;
  callIds: string[];
  /** The calls the estimate counted, with the fingerprint of each: the only ones a run may send. */
  confirmed: Map<string, string>;
  /** Why each of the other calls could not be replayed, as the estimate said. */
  reasons: Map<string, string>;
  targets: Target[];
  requests: number;
  cap: number;
  expiresAt: number;
  used: boolean;
}

interface ActiveRun {
  /** The run as its run.json says; its counts move as answers are written. */
  file: RunFile;
  controller: AbortController;
  /** Taken when the run started, so a key changed mid-run does not change where the run's requests go. */
  keys: Map<TargetProvider, string>;
  confirmed: Pending['confirmed'];
  reasons: Pending['reasons'];
  /** Requests sent so far, retries included. Never more than `cap`. */
  sent: number;
  /** The most requests the run may send, retries included. */
  cap: number;
  /** What the cap leaves for retries once every call has been sent once; each retry takes one. */
  spare: number;
  /** Requests sent whose answer has not finished arriving. */
  inFlight: number;
  /** `inFlight` at the moment the run was stopped. */
  inFlightAtStop?: number;
  /** Models that answered 401 or 403, by target id, with the first such answer: nothing more is sent to them. */
  stopped: Map<string, { httpStatus: number; reason: string }>;
  /** This folder's Responses answers by id, read the first time a call of the run needs them. */
  conversations: () => Promise<ConversationIndex>;
}

/** A call as a replay sends it, or why it cannot be. */
type Prepared =
  | {
      rec: Recording;
      /** It is a kept case, or a turn written into it is one: costed as a kept case either way. */
      kept: boolean;
      /** A call recorded here, written out from an earlier turn that is a kept case. */
      fromCaseTurn: boolean;
      /** For the answer's notes: what was written out from earlier calls. */
      notes: string[];
      rebuilt: boolean;
    }
  | { reason: string };

/**
 * Called as each request leaves; the function it returns, once that request's answer is in or
 * abandoned. Throws CapReachedError, and the request is not sent, when the run has sent all its
 * cap allows.
 */
type Track = () => () => void;

/** The run has sent as many requests as its cap allows. Never expected: retries only take the room the cap leaves. */
class CapReachedError extends Error {
  name = 'CapReachedError';
}

/** One attempt: `onSend` is called as its request leaves, and `wire` notes what became of the request. */
type Attempt<T> = (onSend: () => void, wire: Wire) => Promise<T | Failure>;

/**
 * `keyRefused`: the provider said the key, the account or the region cannot be used with this
 * model, so nothing more is sent to it (see refusal.ts).
 */
type Failure = { kind: 'failure'; retry: boolean; reason: string; httpStatus?: number; retryAfter?: string | null; keyRefused?: boolean };

/** What sending one call to one target came to, before it is scored and written. */
type Sent =
  | { status: 'ok'; answer: Answer; usage: Usage | null; raw?: unknown; httpStatus?: number; notCarriedOver: string[]; libraryWarnings: string[]; totalMs: number }
  | { status: 'error'; reason: string; httpStatus?: number; keyRefused?: boolean; notCarriedOver: string[]; totalMs: number }
  | { status: 'cannot-replay'; reason: string };

/** The models a run stopped sending to, as run.json lists them. */
const stoppedOf = (run: ActiveRun): NonNullable<RunFile['stopped']> =>
  [...run.stopped].map(([targetId, { httpStatus, reason }]) => ({ targetId, httpStatus, reason }));

/** A run going on as its run.json says it so far: the answers written, the requests sent, and the models stopped. */
const soFar = (run: ActiveRun): RunFile => ({
  ...run.file,
  counts: { ...run.file.counts, sent: run.sent },
  ...(run.stopped.size > 0 && { stopped: stoppedOf(run) }),
});

export function createEngine(deps: EngineDeps): Engine {
  const now = deps.now ?? (() => new Date());
  const pricesNow = deps.prices ?? (() => loadPriceOverrides(deps.dir));
  const sleep = deps.sleep ?? ((ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }));
  const timeoutMs = deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const pending = new Map<string, Pending>();
  const active = new Map<string, ActiveRun>();
  /** Each run in progress, settled once its final run.json is written. */
  const executing = new Set<Promise<void>>();
  // shared by every run, so two runs at once still send at most four to a provider
  const limiters: Record<TargetProvider, Limiter> = {
    openai: new Limiter(PER_PROVIDER),
    anthropic: new Limiter(PER_PROVIDER),
    google: new Limiter(PER_PROVIDER),
  };

  /** Every key a run could meet: the current ones, and the ones runs in progress took when they started. */
  const keysInUse = (): string[] => {
    const all = new Set<string>();
    for (const p of PROVIDERS) {
      const key = deps.keys.get(p);
      if (key) all.add(key);
    }
    for (const run of active.values()) for (const key of run.keys.values()) all.add(key);
    return [...all];
  };
  /** `value` with every key in use, and every piece of one (see PIECE_CHARS), as [key]. */
  const scrub = <T>(value: T): T => scrubSecrets(value, keysInUse(), { replacement: KEY_REDACTED }).value;
  /**
   * Redacted before it is cut short, so no part of a key survives the cut. `context`: the whole
   * answer the text was taken from, where the rest of a key cut in two may be.
   */
  const reasonOf = (text: string, context = '') => scrub([text, context])[0].replace(/\s+/g, ' ').trim().slice(0, MAX_REASON);
  const runs = createRunStore(deps.dir, { value: scrub, text: (text) => redactWholeKeys(text, keysInUse()) });

  /** Reads this folder's Responses answers once, when first asked. */
  const conversationsOnce = (): (() => Promise<ConversationIndex>) => {
    let index: Promise<ConversationIndex> | undefined;
    return () => (index ??= indexConversations(deps.grouper.groups().flatMap((group) => deps.grouper.callsIn(group.id)), deps.readCall));
  };

  /**
   * A call as a replay sends it: as recorded, or, when it leaves its conversation at the provider
   * (previous_response_id, item_reference), with the conversation written out from this folder's
   * recordings. A call that failed is left as it is: the gate says why it is not replayed.
   */
  async function prepare(call: StoredCall | null, conversations: () => Promise<ConversationIndex>): Promise<Prepared> {
    const rec = call?.recording;
    if (!call || !rec) return { reason: 'the recorded call could not be read' };
    // a case this machine kept, as its sealed ledger says (keptHere), is its own recording; one it did not keep, or a
    // recording the folder came with, is held to a kept case's rules: anyone could have written either
    const unvouched = (call.kept && call.keptHere !== true) || call.fromRepository === true;
    if (!continues(rec) || rec.response.status >= 400) return { rec, kept: unvouched, fromCaseTurn: false, notes: [], rebuilt: false };
    const rebuilt = await rebuildConversation(rec, await conversations(), deps.readCall, unvouched);
    if (!rebuilt.ok) return { reason: rebuilt.reason };
    return { rec: rebuilt.rec, kept: unvouched || rebuilt.fromKept, fromCaseTurn: !unvouched && rebuilt.fromKept, notes: rebuilt.notes, rebuilt: true };
  }

  const emit = (run: RunFile, done: number) =>
    deps.events.emit({ type: 'run', runId: run.id, done, total: run.counts.total, status: run.status });

  function remember(code: string, entry: Pending) {
    const t = now().getTime();
    // expired codes are kept a while longer, so start can say "expired" rather than "unknown"
    for (const [old, e] of pending) if (e.expiresAt + CONFIRM_TTL_MS < t) pending.delete(old);
    while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!);
    pending.set(code, entry);
  }

  /**
   * Tries up to three times while the failure is one worth retrying. Throws only when the run
   * is cancelled. `attempt` calls `onSend` as each request leaves, so that every request is
   * counted, and known to be waiting for its answer, whatever then happens to it.
   */
  async function withRetries<T extends { kind: string }>(attempt: Attempt<T>, signal: AbortSignal, run: ActiveRun, track: Track, target: Target) {
    /** A model that refused this run's key, meanwhile, would refuse a retry too. */
    const stoppedSince = (failure: Failure) => {
      const stop = run.stopped.get(target.id);
      return stop ? { ...failure, retry: false, reason: `${failure.reason}; not tried again: this model answered ${stop.httpStatus} to another request in this run` } : null;
    };
    for (let n = 1; ; n += 1) {
      signal.throwIfAborted();
      const started = performance.now();
      const answered: Array<() => void> = [];
      let outcome: T | Failure;
      try {
        outcome = await attempt(() => void answered.push(track()), newWire());
      } finally {
        for (const done of answered) done();
      }
      const totalMs = Math.round(performance.now() - started);
      if (outcome.kind !== 'failure' || !(outcome as Failure).retry || n >= MAX_ATTEMPTS) return { outcome, totalMs };
      // The cap counts every request. A retry takes only the room the first attempts leave, so
      // every call the user confirmed is still sent once.
      if (run.spare <= 0) {
        const failure = outcome as Failure;
        return { outcome: { ...failure, retry: false, reason: `${failure.reason}; not tried again: a retry would pass the run's cap of ${run.cap} requests` }, totalMs };
      }
      const before = stoppedSince(outcome as Failure);
      if (before) return { outcome: before, totalMs };
      run.spare -= 1;
      await sleep(retryDelay(n, (outcome as Failure).retryAfter, now().getTime()), signal);
      signal.throwIfAborted();
      // the answer that stops the model may have come while this one waited to try again
      const waited = stoppedSince(outcome as Failure);
      if (waited) return { outcome: waited, totalMs };
    }
  }

  /** One attempt's signal: aborted when the run is cancelled, or when the attempt takes longer than the timeout. */
  function attemptSignal(runSignal: AbortSignal) {
    const timer = new AbortController();
    const handle = setTimeout(() => timer.abort(), timeoutMs);
    return {
      signal: AbortSignal.any([runSignal, timer.signal]),
      timedOut: () => timer.signal.aborted && !runSignal.aborted,
      done: () => clearTimeout(handle),
    };
  }

  // Not retried: the request reached the provider, which may have done the work and billed it.
  const timedOut = (): Failure => ({
    kind: 'failure',
    retry: false,
    reason: `the request timed out after ${Math.round(timeoutMs / 1000)} s; it was not tried again, because the provider may already have done the work`,
  });

  /** An answer that began with a 2xx and did not arrive whole: the provider did the work, so it is not sent again. */
  const cutOff = (detail: string, httpStatus: number): Failure => ({
    kind: 'failure',
    retry: false,
    reason: reasonOf(`network error: the answer was cut off (${detail}); it was not tried again, because the provider had already begun answering`),
    httpStatus,
  });

  /** A request that got no answer at all, not even a status line: sent again only when none of it was written. */
  function noAnswer(err: unknown, wire: Wire): Failure {
    // the client's own second try after a 421, stopped before any of it was written
    if (wire.resendRefused) {
      const status = wire.status ?? undefined;
      const said = status === 421 ? '421 (misdirected request)' : String(status ?? 'with an error');
      return { kind: 'failure', retry: false, reason: `the upstream answered ${said}; the request was not sent again`, ...(status !== undefined && { httpStatus: status }) };
    }
    const detail = `network error: ${causeOf(err)}`;
    if (mayResend(wire, err)) return { kind: 'failure', retry: true, reason: reasonOf(detail) };
    // what reached the provider cannot be known from here, so it is not claimed either way
    return { kind: 'failure', retry: false, reason: reasonOf(`${detail}; Depth Chart could not tell whether this request reached the provider, so it was not sent again`) };
  }

  async function fetchOnce(req: HttpRequest, runSignal: AbortSignal, onSend: () => void, wire: Wire): Promise<{ kind: 'body'; body: unknown; httpStatus: number } | Failure> {
    try {
      onSend();
    } catch (err) {
      if (err instanceof CapReachedError) return { kind: 'failure', retry: false, reason: err.message };
      throw err;
    }
    const attempt = attemptSignal(runSignal);
    try {
      let res: Response;
      try {
        // a redirect is never followed: a key in x-api-key would go wherever it pointed
        res = await watchedFetch(wire, req.url, { method: req.method, headers: req.headers, body: req.body, redirect: 'error', signal: attempt.signal });
      } catch (err) {
        if (runSignal.aborted) throw err;
        if (attempt.timedOut()) return timedOut();
        if (causeOf(err) === 'unexpected redirect') {
          return { kind: 'failure', retry: false, reason: 'the upstream answered with a redirect, which Depth Chart does not follow with a key attached' };
        }
        return noAnswer(err, wire);
      }
      let text: string;
      try {
        // never more than a recording may hold: an endless answer would take all the memory there is
        text = await readAnswer(res);
      } catch (err) {
        if (runSignal.aborted) throw err;
        if (attempt.timedOut()) return timedOut();
        if (isAnswerTooLarge(err)) return { kind: 'failure', retry: false, reason: ANSWER_TOO_LARGE, httpStatus: res.status };
        if (res.ok) return cutOff(causeOf(err), res.status);
        return { kind: 'failure', retry: RETRIED_STATUSES.has(res.status), reason: reasonOf(`network error: the answer was cut off (${causeOf(err)})`), httpStatus: res.status };
      }
      if (!res.ok) {
        // a refused key is refused again: not tried again, and the model gets nothing more
        const keyRefused = refusesKey(res.status, text);
        return {
          kind: 'failure',
          retry: RETRIED_STATUSES.has(res.status) && !keyRefused,
          reason: reasonOf(providerMessage(text), text) || `the provider answered ${res.status}`,
          httpStatus: res.status,
          retryAfter: res.headers.get('retry-after'),
          keyRefused,
        };
      }
      try {
        return { kind: 'body', body: JSON.parse(text), httpStatus: res.status };
      } catch {
        return { kind: 'failure', retry: false, reason: 'the response was not JSON', httpStatus: res.status };
      }
    } finally {
      attempt.done();
    }
  }

  async function sendSameFormat(rec: Recording, target: Target, key: string, run: ActiveRun, track: Track): Promise<Sent> {
    const { signal } = run.controller;
    const upstream = target.provider === 'anthropic' ? deps.upstreams.anthropic : deps.upstreams.openai;
    let req: HttpRequest;
    try {
      req = sameFormatRequest(rec, target, upstream, key);
    } catch (err) {
      return { status: 'cannot-replay', reason: reasonOf(messageOf(err)) };
    }
    // sameFormatRequest guarantees this too; checked again because the key depends on it
    if (req.url.origin !== upstream.origin) return { status: 'cannot-replay', reason: 'the request would not go to the configured upstream' };
    const notCarriedOver = req.adjusted ?? [];
    const { outcome, totalMs } = await withRetries((onSend, wire) => fetchOnce(req, signal, onSend, wire), signal, run, track, target);
    if (outcome.kind === 'failure') return { status: 'error', reason: outcome.reason, httpStatus: outcome.httpStatus, keyRefused: outcome.keyRefused, notCarriedOver, totalMs };
    const { body, httpStatus } = outcome;
    let answer: Answer | null = null;
    let usage: Usage | null = null;
    try {
      answer = answerOf(rec.kind, body);
      usage = extractUsage(rec.kind, body);
    } catch {
      // an odd body is reported below, not thrown
    }
    if (!answer) return { status: 'error', reason: 'the response is not an answer Depth Chart can read', httpStatus, notCarriedOver, totalMs };
    // An answer that quotes a key is kept scrubbed, but not its raw body: the key may be in it in
    // pieces no scrubber finds. So too a key quoted in blocks or choices too short to find one by one.
    const keys = keysInUse();
    const quoted = scrubSecrets(body, keys).scrubbed || answerTexts(body).some((parts) => joinHoldsSecret(parts, keys));
    if (!quoted) return { status: 'ok', answer, usage, raw: body, httpStatus, notCarriedOver, libraryWarnings: [], totalMs };
    // the answer is scrubbed beside the body it came from, so that a piece of a key in it is
    // found from the piece the body holds elsewhere; then the body goes
    const scrubbedAnswer = scrub({ answer, raw: body }).answer;
    return { status: 'ok', answer: scrubbedAnswer, usage, httpStatus, notCarriedOver, libraryWarnings: [], totalMs };
  }

  function sdkFailure(err: unknown, wire: Wire): Failure {
    // the package's read of the answer hit the cap (limitedResponse): the provider had answered
    if (isAnswerTooLarge(err)) return { kind: 'failure', retry: false, reason: ANSWER_TOO_LARGE, ...(APICallError.isInstance(err) && err.statusCode !== undefined && { httpStatus: err.statusCode }) };
    if (!APICallError.isInstance(err)) return { kind: 'failure', retry: false, reason: reasonOf(messageOf(err)) };
    const status = err.statusCode;
    const said = reasonOf(err.responseBody ? providerMessage(err.responseBody) : err.message, err.responseBody ?? '') || reasonOf(err.message);
    if (status !== undefined && (status < 200 || status >= 300)) {
      const keyRefused = refusesKey(status, err.responseBody);
      return { kind: 'failure', retry: RETRIED_STATUSES.has(status) && !keyRefused, reason: said, httpStatus: status, retryAfter: err.responseHeaders?.['retry-after'], keyRefused };
    }
    // a 2xx that could not be read whole: the provider did the work
    if (status !== undefined) return err.isRetryable ? cutOff(causeOf(err), status) : { kind: 'failure', retry: false, reason: said, httpStatus: status };
    // no status: the connection failed before any answer
    if (err.isRetryable) return noAnswer(err, wire);
    return { kind: 'failure', retry: false, reason: said };
  }

  async function sendConvertedCall(rec: Recording, target: Target, key: string, run: ActiveRun, track: Track): Promise<Sent> {
    const { signal } = run.controller;
    let neutral: Neutral;
    try {
      neutral = forTarget(toNeutral(rec), target);
    } catch (err) {
      return { status: 'cannot-replay', reason: reasonOf(`the recording could not be converted: ${messageOf(err)}`) };
    }
    const notCarriedOver = [...neutral.notCarriedOver];
    if (neutral.maxTokens === undefined && convertedOutputLimit(neutral, target) !== undefined) {
      notCarriedOver.push(
        `max_tokens: none was recorded; sent as ${convertedOutputLimit(neutral, target)}, as Anthropic needs a limit (the most it advises for an answer that is not streamed)`,
      );
    }
    // the TARGET's upstream: a key goes only where its own provider was configured
    const baseUrl =
      target.provider === 'openai' ? deps.upstreams.openai.href : target.provider === 'anthropic' ? deps.upstreams.anthropic.href : deps.googleBaseUrl;
    const { outcome, totalMs } = await withRetries(async (onSend, wire): Promise<{ kind: 'sdk'; result: SdkResult } | Failure> => {
      const attempt = attemptSignal(signal);
      try {
        return { kind: 'sdk', result: await sendConverted(neutral, target, { key, baseUrl, signal: attempt.signal, onSend, wire }) };
      } catch (err) {
        if (signal.aborted) throw err;
        if (attempt.timedOut()) return timedOut();
        return sdkFailure(err, wire);
      } finally {
        attempt.done();
      }
    }, signal, run, track, target);
    if (outcome.kind === 'failure') {
      return { status: 'error', reason: outcome.reason, httpStatus: outcome.httpStatus, keyRefused: outcome.keyRefused, notCarriedOver, totalMs };
    }
    const { usage, warnings, raw } = outcome.result;
    // The provider's body is not kept, but the rest of a key cut in two may be in it: the answer
    // taken from it is scrubbed with it.
    const { answer } = scrub({ answer: outcome.result.answer, raw });
    // kept apart: what Depth Chart could not carry, and what the target's library then changed
    return { status: 'ok', answer, usage, notCarriedOver, libraryWarnings: warnings, totalMs };
  }

  /** Scoring must never fail a run: an answer it cannot measure is kept with no score. */
  function score(rec: Recording, answer: Answer | null): { change: ReplayResult['change']; note?: string } {
    try {
      const baseline = answerOf(rec.kind, rec.response.body);
      if (!baseline) return { change: null, note: 'the recorded answer could not be read, so the change was not measured' };
      return { change: changeBetween(baseline, answer) };
    } catch {
      return { change: null, note: 'the change could not be measured for this answer' };
    }
  }

  /** One call on one target, as the result to write, or null when the run was cancelled first. */
  async function replayOne(callId: string, target: Target, runId: string, run: ActiveRun, overrides: Record<string, Price>): Promise<ReplayResult | null> {
    const { signal } = run.controller;
    const call = await deps.readCall(callId).catch(() => null);
    const prepared = await prepare(call, run.conversations);
    if (signal.aborted) return null;
    const rec = 'rec' in prepared ? prepared.rec : undefined;
    const kept = 'rec' in prepared && prepared.kept;
    const notes = 'rec' in prepared ? prepared.notes : [];
    const head = { version: 1 as const, runId, callId, target, path: call ? pathFor(call.recording, target) : ('converted' as const) };
    const notSent = (reason: string): ReplayResult => ({
      ...head,
      status: 'cannot-replay',
      reason,
      answer: null,
      notCarriedOver: [],
      timing: { totalMs: 0 },
      usage: null,
      costUsd: null,
      change: null,
    });
    // Only what the user confirmed is sent: the calls the estimate counted, as they were then.
    const confirmed = run.confirmed.get(callId);
    if (confirmed === undefined) {
      const said = run.reasons.get(callId);
      // left out by choice, whatever it holds
      if (said === LEFT_OUT_FROM_REPOSITORY) return notSent(said);
      return notSent(rec && replayable(rec, { kept }).ok ? CHANGED : (said ?? 'the estimate did not count this call'));
    }
    // an earlier turn gone since the estimate, say
    if (!rec) return notSent('reason' in prepared ? prepared.reason : 'the recorded call could not be read');
    if (fingerprintOf(rec) !== confirmed) return notSent(CHANGED);
    const gate = replayable(rec, { kept });
    if (!gate.ok) return notSent(gate.reason);

    // A model that refused this run's key once would refuse it again: nothing more goes to it.
    // The provider's words are in run.json once, not in every answer.
    const refused = (): ReplayResult | null => {
      const stop = run.stopped.get(target.id);
      if (!stop) return null;
      return {
        ...head,
        status: 'error',
        reason: `not sent: this model answered ${stop.httpStatus} to an earlier request in this run, so nothing more was sent to it`,
        attempts: 0,
        answer: null,
        notCarriedOver: [],
        timing: { totalMs: 0 },
        usage: null,
        costUsd: null,
        change: score(rec, null).change,
      };
    };
    const before = refused();
    if (before) return before;
    const release = await limiters[target.provider].acquire(signal);
    if (!release) return null;
    // the answer that stopped this model may have come while this call waited for its turn
    const waited = refused();
    if (waited) {
      release();
      return waited;
    }
    let attempts = 0;
    const track: Track = () => {
      // the last word on the cap, whatever decided to send: a request past it is not sent
      if (run.sent >= run.cap) throw new CapReachedError(`not sent: the run had sent the ${run.cap} requests its cap allows`);
      attempts += 1;
      run.sent += 1;
      run.inFlight += 1;
      return () => void (run.inFlight -= 1);
    };
    let sent: Sent;
    try {
      const key = run.keys.get(target.provider)!;
      sent = head.path === 'same-format' ? await sendSameFormat(rec, target, key, run, track) : await sendConvertedCall(rec, target, key, run, track);
    } catch (err) {
      if (signal.aborted) return null;
      sent = { status: 'error', reason: reasonOf(`unexpected error: ${messageOf(err)}`), notCarriedOver: [], totalMs: 0 };
    } finally {
      release();
    }

    if (sent.status === 'cannot-replay') return notSent(sent.reason);
    if (sent.status === 'error' && sent.keyRefused && sent.httpStatus !== undefined && !run.stopped.has(target.id)) {
      run.stopped.set(target.id, { httpStatus: sent.httpStatus, reason: sent.reason });
    }
    const { change, note } = score(rec, sent.status === 'ok' ? sent.answer : null);
    if (sent.status === 'error') {
      return {
        ...head,
        status: 'error',
        reason: sent.reason,
        ...(sent.httpStatus !== undefined && { httpStatus: sent.httpStatus }),
        attempts,
        answer: null,
        notCarriedOver: [...notes, ...sent.notCarriedOver],
        timing: { totalMs: sent.totalMs },
        usage: null,
        costUsd: null,
        change,
      };
    }
    return {
      ...head,
      status: 'ok',
      ...(note !== undefined && { reason: note }),
      ...(sent.httpStatus !== undefined && { httpStatus: sent.httpStatus }),
      attempts,
      answer: sent.answer,
      ...(sent.raw !== undefined && { raw: sent.raw }),
      notCarriedOver: [...notes, ...sent.notCarriedOver],
      libraryWarnings: sent.libraryWarnings,
      timing: { totalMs: sent.totalMs },
      usage: sent.usage,
      costUsd: costOf(sent.usage, priceFor(target.provider, target.model, overrides), replayAsks(rec, target)),
      change,
    };
  }

  /** Runs every call on every target, writing each answer as it finishes, then the final run.json. */
  async function execute(file: RunFile, run: ActiveRun): Promise<void> {
    const { signal } = run.controller;
    let failed = false;
    let done = 0;
    // run.json says how far the run has gone, for a server reading a replay from the command line
    let written = JSON.stringify(soFar(run));
    let writing: Promise<void> = Promise.resolve();
    const progress = setInterval(() => {
      const now = soFar(run);
      const text = JSON.stringify(now);
      if (text === written) return;
      written = text;
      // one write after another; a write that fails is left to the final one
      writing = writing.then(() => runs.writeRun(now)).catch(() => undefined);
    }, deps.progressEveryMs ?? PROGRESS_EVERY_MS);
    progress.unref();
    try {
      const overrides = await pricesNow();
      const queues = new Map<TargetProvider, Array<{ callId: string; target: Target }>>();
      for (const callId of file.callIds) {
        for (const target of file.targets) {
          const queue = queues.get(target.provider) ?? [];
          queue.push({ callId, target });
          queues.set(target.provider, queue);
        }
      }
      const worker = async (queue: Array<{ callId: string; target: Target }>) => {
        try {
          for (let task = queue.shift(); task && !signal.aborted; task = queue.shift()) {
            const result = await replayOne(task.callId, task.target, file.id, run, overrides);
            if (!result) continue;
            await runs.writeResult(result);
            file.counts[result.status === 'cannot-replay' ? 'cannotReplay' : result.status] += 1;
            done += 1;
            emit(file, done);
          }
        } catch {
          // only writing can fail here; a run that cannot write its answers stops
          failed = true;
          run.controller.abort();
        }
      };
      await Promise.all([...queues.values()].flatMap((queue) => Array.from({ length: Math.min(PER_PROVIDER, queue.length) }, () => worker(queue))));
    } catch {
      failed = true;
    } finally {
      clearInterval(progress);
    }
    // the last word is the final run.json, written after any progress still being written
    await writing;

    file.counts.cancelled = file.counts.total - done;
    file.counts.sent = run.sent;
    if (run.stopped.size > 0) file.stopped = stoppedOf(run);
    if (signal.aborted) file.counts.inFlight = run.inFlightAtStop ?? 0;
    file.status = failed ? 'failed' : signal.aborted ? 'cancelled' : 'done';
    file.finishedAt = now().toISOString();
    try {
      await runs.writeRun(file);
    } catch {
      file.status = 'failed';
    }
    active.delete(file.id);
    emit(file, done);
  }

  return {
    async estimate(groupId, callIds, targets, cap, options = {}) {
      const members = typeof groupId === 'string' ? deps.grouper.callsIn(groupId) : [];
      const chosenTargets = checkedTargets(targets, recordedModelOf(members));
      if (members.length === 0) throw new InvalidRunRequestError('no such group, or it has no calls');
      if (!Array.isArray(callIds) || callIds.length === 0) throw new InvalidRunRequestError('choose at least one call');
      const inGroup = new Set(members.map((m) => m.id));
      const chosen = [...new Set(callIds)];
      if (!chosen.every((id) => typeof id === 'string' && inGroup.has(id))) throw new InvalidRunRequestError('a chosen call is not in this group');
      const resolvedId = members[0].groupId;
      const groupName = deps.grouper.groups().find((g) => g.id === resolvedId)?.name ?? resolvedId;
      const limit = capOf(cap);
      const overrides = await pricesNow();
      // the demo answers any name with its fake: a real model's name must not show a fake answer
      for (const target of deps.onlyPriced ? chosenTargets : []) {
        if (!Object.hasOwn(overrides, `${target.provider}:${target.model}`)) {
          throw new InvalidRunRequestError(`The demo replays on its own fake models only, and ${target.provider}:${target.model} is not one of them.`);
        }
      }
      // A search model bills each search on top of its tokens: only a project price with a note says
      // what was counted. A call recorded on one is replayed on another model as any call: nothing is searched there.
      for (const target of chosenTargets) {
        if (isSearchModel(target.provider, target.model) && searchPriceNote(target.provider, target.model, overrides) === null) {
          throw new InvalidRunRequestError(
            `${target.provider}:${target.model} is an OpenAI search model, which bills each search on top of its tokens, and Depth Chart cannot price that; ` +
              'to replay on it, price it in depthchart/prices.json with a "note" saying what the price includes',
          );
        }
      }

      /**
       * The input tokens in the request a replay of `rec` on `target` sends: the same-format body
       * as it is built for sending, or what a converted request carries over.
       */
      const sentTokens = (rec: Recording, target: Target): RequestCount => {
        const each = IMAGE_TOKENS_AT_MOST[target.provider];
        const pages = MAX_PDF_PAGES[target.provider];
        try {
          if (pathFor(rec, target) === 'converted') return requestTokens(countedRequest(forTarget(toNeutral(rec), target), target), each, pages);
          const upstream = target.provider === 'anthropic' ? deps.upstreams.anthropic : deps.upstreams.openai;
          return requestTokens(JSON.parse(sameFormatRequest(rec, target, upstream, 'not-a-key').body), each, pages);
        } catch {
          return requestTokens(isObject(rec.request.body) ? rec.request.body : {}, each, pages);
        }
      };

      const cannotReplay: Estimate['cannotReplay'] = [];
      const confirmed = new Map<string, string>();
      /**
       * Each call that will be sent, with the token counts it recorded. `kept`: nothing vouches for
       * its counts, as for a kept case or a recording the folder came with, which anyone could have written.
       */
      const counted: Array<{ rec: Recording; recorded: Usage; kept: boolean }> = [];
      let fromCases = 0;
      let fromRepository = 0;
      let fromCaseTurns = 0;
      let rebuilt = 0;
      const conversations = conversationsOnce();
      for (const id of chosen) {
        const call = await deps.readCall(id).catch(() => null);
        if (call?.recording && call.fromRepository && options.includeRepository !== true) {
          cannotReplay.push({ callId: id, reason: LEFT_OUT_FROM_REPOSITORY, fromRepository: true });
          continue;
        }
        // what is counted and confirmed is what will be sent: a conversation written out in full
        const prepared = await prepare(call, conversations);
        if ('reason' in prepared) {
          cannotReplay.push({ callId: id, reason: prepared.reason });
          continue;
        }
        // `kept`: nothing vouches for its counts (a kept case, a recording the folder came with, or a turn of either)
        const { rec, kept } = prepared;
        const gate = replayable(rec, { kept });
        const fingerprint = gate.ok ? fingerprintOf(rec) : null;
        if (!gate.ok) cannotReplay.push({ callId: id, reason: gate.reason });
        else if (fingerprint === null) cannotReplay.push({ callId: id, reason: 'the recorded request could not be read' });
        else {
          confirmed.set(id, fingerprint);
          if (call!.fromRepository) fromRepository += 1;
          else if (prepared.fromCaseTurn) fromCaseTurns += 1;
          else if (kept) fromCases += 1;
          if (prepared.rebuilt) rebuilt += 1;
          counted.push({ rec, recorded: rec.usage ?? estimateUsage(rec.kind, rec.request.body, rec.response.body), kept });
        }
      }

      /** Calls whose recorded input count is below what they send, on at least one model. */
      const under = new Set<string>();
      const perTarget = chosenTargets.map((target) => {
        // A kept case is a file anyone could have written: its usage may claim far fewer tokens
        // than its request holds, so the request that is sent sets the least that is counted.
        const assumed = { images: 0, pages: 0, pdfs: 0, textFiles: 0, unbounded: 0 };
        let storedReasoning = 0;
        /** The input side of each call's worst case, and of it what allows for PDFs' pages. */
        const ceilings: number[] = [];
        const pdfAllowances: number[] = [];
        /** Calls whose worst case counts their input at OTHER_MODEL_TOKENS times the count reported for another model, and what it added. */
        const rescaled = { calls: 0, images: false, tools: false };
        const usages = counted.map(({ rec, recorded, kept }): Usage => {
          const sent = sentTokens(rec, target);
          const claimed = tokens(recorded.inputTokens);
          const low = kept ? sent.tokens > claimed : !believable(claimed, sent.tokens);
          if (low) {
            under.add(rec.id);
            assumed.images += sent.images;
            assumed.pages += sent.pages;
            assumed.textFiles += sent.textFiles;
          }
          // a file that is neither a PDF nor text has no bound, whichever count is used (such a call is refused before this)
          assumed.unbounded += sent.unboundedFiles;
          const inputTokens = low ? sent.tokens : claimed;
          // A kept case's worst case takes every byte it sends as a token, the rough count can run low
          // on hostile text, and each PDF at the most pages a provider documents; so does a recording
          // made here whose usage the provider did not report. One it did report keeps that count,
          // or Depth Chart's own count where that is more (with none of the leeway above), and a
          // count reported for another model is taken at OTHER_MODEL_TOKENS times, as the target's
          // tokenizer may count more.
          const unvouched = kept || recorded.estimated;
          const sameModel = rec.provider === target.provider && rec.model === target.model;
          // The PDFs the worst case counts at the most pages the target takes: every one, where no
          // provider's count vouches for the call; else each whose pages could not be counted (none
          // shows, or they sit in a stream that cannot be read), unless the count is this very model's.
          const atMost = unvouched ? sent.pdfs : sameModel ? 0 : sent.uncountedPdfs;
          const pdfAllowance = atMost * MAX_PDF_PAGES[target.provider] * (PDF_PAGE_TOKENS.text + PDF_PAGE_TOKENS.image);
          assumed.pdfs += atMost;
          // reasoning the provider looks up by id is billed beyond the request's own bytes
          storedReasoning += sent.storedReasoning;
          const reasoning = sent.storedReasoning * STORED_REASONING_TOKENS;
          // Images grow between Claude models more than text does (about 1,600 tokens at most up to
          // the 4.6 models, 4,784 from Opus 4.7, Sonnet 5 and Fable on), and so may a PDF page's
          // image: each is added again at the most the target counts for one, over the scaled count
          // that already holds it. Another provider's count leaves out the target's own
          // instructions for tools.
          const pictures = (sent.images + sent.pages) * IMAGE_TOKENS_AT_MOST[target.provider];
          const tools = rec.provider === target.provider ? 0 : sent.toolsOverhead;
          const scaled = sameModel ? 0 : Math.ceil(claimed * OTHER_MODEL_TOKENS) + pictures + tools;
          const bound = Math.max(inputTokens, sent.tokens, unvouched ? sent.ceiling : sent.tokens + pdfAllowance);
          if (scaled > bound) {
            rescaled.calls += 1;
            rescaled.images ||= pictures > 0;
            rescaled.tools ||= tools > 0;
          }
          ceilings.push(Math.max(scaled, bound) + reasoning);
          pdfAllowances.push(pdfAllowance);
          return { inputTokens, outputTokens: tokens(recorded.outputTokens), estimated: recorded.estimated || low || sent.unboundedFiles > 0 };
        });
        const price = priceFor(target.provider, target.model, overrides);
        const limits = counted.map((c) => outputLimit(c.rec, target));
        const noOutputLimit = limits.filter((limit) => limit === null).length;
        const maxOutputTokens = noOutputLimit > 0 ? null : (limits as number[]).reduce((sum, limit) => sum + limit, 0);
        const sum = (costs: Array<number | null>) => costs.reduce<number>((total, cost) => total + (cost ?? 0), 0);
        const check = checkProjectPrice(target.provider, target.model, price);
        // The worst case prices what a request asks for above the base rate; the expected cost does
        // not. Both take the prices each call's prompt length calls for (Claude Haiku 5.5's are
        // higher over 100,000 tokens): the expected cost by its count, the worst case by its
        // ceiling, which already allows for the target's tokenizer, so taken as exact.
        const priced = new Set<string>();
        let longPrompts = 0;
        const factored = counted.map(({ rec }, i) => {
          const factors = priceFactors(target, rec.request, pathFor(rec, target) === 'same-format');
          for (const reason of factors.reasons) priced.add(reason);
          if (!price) return null;
          const prompt = { tokens: ceilings[i], below: BELOW_THRESHOLD.exact };
          if (isLongPrompt(price, prompt)) longPrompts += 1;
          const rates = ratesFor(price, prompt);
          return { ...rates, inputPerMTok: rates.inputPerMTok * factors.input, outputPerMTok: rates.outputPerMTok * factors.output };
        });
        const threshold = price?.longPrompt?.overTokens ?? 0;
        const tokensText = (n: number) => `${n.toLocaleString('en-US')} tokens`;
        const ceilingNotes = [
          ...(storedReasoning > 0
            ? [
                `${storedReasoning === 1 ? '1 reasoning item refers' : `${storedReasoning} reasoning items refer`} to reasoning stored with the provider; ` +
                  `the most it can cost adds ${STORED_REASONING_TOKENS.toLocaleString('en-US')} tokens for each.`,
              ]
            : []),
          ...(rescaled.calls > 0 ? [rescaledNote(rescaled)] : []),
          ...(isSearchModel(target.provider, target.model)
            ? [
                `${target.provider}:${target.model} is an OpenAI search model; its price comes from depthchart/prices.json, whose note says: ` +
                  searchPriceNote(target.provider, target.model, overrides),
              ]
            : []),
          ...[...priced].map((reason) => `The most it can cost prices ${reason}.`),
          ...(longPrompts > 0
            ? [
                `The most it can cost prices ${longPrompts === 1 ? '1 call' : `${longPrompts} calls`} at the higher prices for prompts over ${tokensText(threshold)}: ` +
                  `${longPrompts === 1 ? 'its prompt' : 'their prompts'} may count more than that on this model.`,
              ]
            : []),
        ];
        const upToUsd =
          price && maxOutputTokens !== null && assumed.unbounded === 0
            ? sum(ceilings.map((input, i) => costOf({ inputTokens: input, outputTokens: limits[i]!, estimated: true }, factored[i])))
            : null;
        const pdfAllowanceUsd =
          upToUsd !== null && assumed.pdfs > 0 ? sum(pdfAllowances.map((pdfTokens, i) => costOf({ inputTokens: pdfTokens, outputTokens: 0, estimated: true }, factored[i]))) : null;
        return {
          target,
          inputTokens: usages.reduce((total, u) => total + u.inputTokens, 0),
          outputTokens: usages.reduce((total, u) => total + u.outputTokens, 0),
          costUsd: price ? sum(usages.map((u) => costOf(u, price))) : null,
          estimated: usages.some((u) => u.estimated),
          price: price ? { source: price.source, asOf: price.asOf } : null,
          maxOutputTokens,
          upToUsd,
          noOutputLimit,
          priceCheck: check?.check ?? null,
          priceWarning: check?.warning ?? null,
          assumedImages: assumed.images,
          imageNote:
            assumed.images === 0
              ? null
              : `${assumed.images === 1 ? '1 image is' : `${assumed.images} images are`} counted at ${IMAGE_TOKENS_AT_MOST[target.provider].toLocaleString('en-US')} tokens each, ` +
                `the most ${target.provider} counts for one image; the real count depends on each image's size and the model.`,
          documentPages: assumed.pages,
          pdfDocuments: assumed.pdfs,
          pdfAllowanceUsd,
          unboundedDocuments: assumed.unbounded,
          textFiles: assumed.textFiles,
          documentNote: documentNote(assumed, target.provider),
          ceilingNotes,
        };
      });
      const undercounted = under.size;
      const requests = counted.length * chosenTargets.length;
      const confirm = randomBytes(16).toString('hex');
      remember(confirm, {
        groupId: resolvedId,
        groupName,
        callIds: chosen,
        confirmed,
        reasons: new Map(cannotReplay.map(({ callId, reason }) => [callId, reason])),
        targets: chosenTargets,
        requests,
        cap: limit,
        expiresAt: now().getTime() + CONFIRM_TTL_MS,
        used: false,
      });
      return {
        requests,
        // retries count against the cap: the run sends no more than it, whatever fails
        maxRequests: Math.max(requests, Math.min(requests * MAX_ATTEMPTS, limit)),
        cannotReplay,
        fromCases,
        fromRepository,
        fromCaseTurns,
        rebuilt,
        undercounted,
        perTarget,
        overCap: requests > limit,
        missingKeys: providersOf(chosenTargets).filter((p) => !deps.keys.get(p)),
        confirm,
      };
    },

    async start(confirm) {
      // Everything up to `used = true` runs without awaiting, so two starts with one code cannot both pass.
      const entry = typeof confirm === 'string' ? pending.get(confirm) : undefined;
      if (!entry) throw new RunRefusedError('unknown', 'this confirmation code is not known; estimate the run again');
      if (entry.used) throw new RunRefusedError('used', 'this confirmation code has already started a run; estimate the run again');
      const startedAt = now();
      if (startedAt.getTime() > entry.expiresAt) {
        throw new RunRefusedError('expired', 'this confirmation code is more than 10 minutes old; estimate the run again');
      }
      if (entry.requests > entry.cap) {
        throw new RunRefusedError('over-cap', `the run would send ${entry.requests} requests, more than the cap of ${entry.cap}`);
      }
      const missing = providersOf(entry.targets).filter((p) => !deps.keys.get(p));
      if (missing.length > 0) throw new RunRefusedError('missing-keys', `no API key for ${missing.join(', ')}`);
      entry.used = true;

      const file: RunFile = {
        version: 1,
        id: newRecordingId(startedAt),
        createdAt: startedAt.toISOString(),
        groupId: entry.groupId,
        groupName: entry.groupName,
        callIds: entry.callIds,
        targets: entry.targets,
        status: 'running',
        pid: process.pid,
        counts: { total: entry.callIds.length * entry.targets.length, ok: 0, error: 0, cannotReplay: 0, cancelled: 0, sent: 0 },
      };
      const run: ActiveRun = {
        file,
        controller: new AbortController(),
        keys: new Map(providersOf(entry.targets).map((p) => [p, deps.keys.get(p)!])),
        confirmed: entry.confirmed,
        reasons: entry.reasons,
        sent: 0,
        inFlight: 0,
        cap: entry.cap,
        spare: entry.cap - entry.requests,
        stopped: new Map(),
        conversations: conversationsOnce(),
      };
      // taken as the run stops, before the requests it abandons settle and leave the count
      run.controller.signal.addEventListener('abort', () => void (run.inFlightAtStop = run.inFlight), { once: true });
      active.set(file.id, run);
      try {
        await runs.writeRun(file);
      } catch (err) {
        active.delete(file.id);
        throw err;
      }
      emit(file, 0);
      const started = structuredClone(file);
      const finished = execute(file, run);
      executing.add(finished);
      const forget = () => void executing.delete(finished);
      finished.then(forget, forget);
      return started;
    },

    progress(runId) {
      const run = active.get(runId);
      return run ? structuredClone(soFar(run)) : null;
    },

    cancel(runId) {
      const run = active.get(runId);
      run?.controller.abort();
      return run !== undefined;
    },

    async cancelAll() {
      for (const run of active.values()) run.controller.abort();
      await Promise.allSettled([...executing]);
    },
  };
}
