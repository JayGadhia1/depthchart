// Types shared by the server and the UI. Keep this file free of imports so
// both sides can use it as is.

export type Provider = 'openai' | 'anthropic';

export type EndpointKind = 'openai.chat' | 'openai.responses' | 'anthropic.messages';

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** true when the provider reported no usage and Depth Chart estimated it. */
  estimated: boolean;
  /** The provider's own usage object, when it sent one. */
  raw?: unknown;
}

export interface Recording {
  version: 1;
  id: string;
  /** ISO time. */
  recordedAt: string;
  provider: Provider;
  kind: EndpointKind;
  /** Base URL the call was forwarded to. */
  upstream: string;
  /** Path and query after the route prefix. */
  path: string;
  /** request.body.model */
  model: string | null;
  /** From the x-depthchart-prompt header. */
  promptName?: string;
  request: { headers: Record<string, string>; body: unknown };
  response: { status: number; streamed: boolean; body: unknown | null; text?: string };
  timing: { firstByteMs: number | null; totalMs: number };
  usage: Usage | null;
  /** For example "stream could not be assembled: …". */
  note?: string;
  /** Kept cases only: the group's name. */
  group?: string;
}

export interface CallSummary {
  id: string;
  recordedAt: string;
  kind: EndpointKind;
  model: string | null;
  status: number;
  streamed: boolean;
  preview: string;
  usage: Usage | null;
  totalMs: number;
  groupId: string;
  kept: boolean;
  /** What the request asked for that changes its price, in its own words; left out when it asked for neither. */
  askedFor?: { speed?: string; inference_geo?: string };
  /**
   * Set only when true: a recording in .depthchart/recordings that this machine did not write (its
   * seal is missing or not this machine's), so it came with the folder, from a repository or an
   * archive. Costed as a kept case is, left out of replays unless asked for, never kept as a test case.
   */
  fromRepository?: true;
}

/**
 * What a prompt's answers are compared on, as the person chose for it: the whole answer, its
 * first non-empty line, the values of its JSON fields, or its tool calls. With no choice the
 * usual rule applies (tool calls where there are any, JSON fields for JSON, the whole text otherwise).
 */
export type CompareMode = 'whole' | 'first-line' | 'json' | 'tools';

/** GET /api/groups/<id>/compare, and a run view's own: what is compared, and what each choice would give. Worked out from stored answers: nothing is sent. */
export interface CompareInfo {
  /** The choice saved for the prompt; null for the usual rule. */
  chosen: CompareMode | null;
  /** What is compared now: the choice, or what the usual rule compares for these answers. */
  mode: CompareMode;
  /**
   * Every choice, in the menu's order: whether it applies to these answers (JSON fields to
   * JSON, tool calls where some were made), and of the answers sent (`total`), how many it
   * calls the same.
   */
  choices: Array<{ mode: CompareMode; available: boolean; same: number; total: number }>;
}

/**
 * Where a price came from: Depth Chart's own table (`bundled`), the project's
 * depthchart/prices.json (`override`), or the demo's made-up prices (`demo`), which are never a
 * real model's and are said to be made up wherever they are shown.
 */
export type PriceSource = 'bundled' | 'override' | 'demo';

/** GET /api/models: each model with a price, from Depth Chart's table or the project's depthchart/prices.json; in the demo, the demo's alone. */
export interface PricedModel {
  provider: TargetProvider;
  model: string;
  /** Dollars per million tokens. */
  inputPerMTok: number;
  outputPerMTok: number;
  source: PriceSource;
  /** The day the price was checked, YYYY-MM-DD. */
  asOf: string;
  /** For a price from depthchart/prices.json, how it stands against Depth Chart's own (see Estimate's priceCheck); null otherwise. */
  priceCheck: 'unchecked' | 'lower' | 'not-lower' | null;
}

export interface GroupSummary {
  id: string;
  name: string;
  kind: EndpointKind;
  calls: number;
  kept: number;
  lastSeen: string;
  models: string[];
  /** What its answers are compared on, when the person chose; absent for the usual rule. */
  compare?: CompareMode;
  /**
   * Only from GET /api/groups/<id>, when <id> was merged into another prompt: that
   * prompt's id, which the rest of the summary describes. A link to <id> should open it.
   */
  mergedInto?: string;
  /** Set only when true: the prompt's calls came with the folder (CallSummary.fromRepository). A prompt never holds both kinds. */
  fromRepository?: true;
}

export interface AppState {
  recording: boolean;
  dir: string;
  port: number;
  baseUrls: { openai: string; anthropic: string };
  /** Where each provider's calls and replays go, without credentials. Google is a replay target only. */
  upstreams: { openai: string; anthropic: string; google: string };
  calls: number;
  /** How many of the calls came with the folder and were not recorded on this machine (CallSummary.fromRepository). */
  fromRepository: number;
  bytes: number;
  version: string;
  /**
   * The no-cost demo (`depthchart demo`): every provider is a fake one on this machine, and the
   * prices are made up. The app says so on every page, so that no screenshot passes for real results.
   */
  demo: boolean;
}

/** GET /api/status. Every number is observed from what Depth Chart did; nothing is probed to find it. */
export interface StatusInfo {
  version: string;
  node: string;
  platform: string;
  startedAt: string;
  uptimeSeconds: number;
  recording: boolean;
  dir: string;
  port: number;
  url: string;
  /** The calls the proxy forwarded since the server started. An error is a failed connection or a status of 500 or more. */
  upstreams: Array<{
    provider: Provider;
    url: string;
    calls: number;
    errors: number;
    lastCallAt: string | null;
    lastStatus: number | null;
    /** Why the most recent failed call failed, kept after later calls succeed; null when none has failed. */
    lastError: string | null;
    lastErrorAt: string | null;
  }>;
  /** Where each provider's replay key came from. Never the key. */
  keys: Record<'openai' | 'anthropic' | 'google', 'env' | 'session' | null>;
  /** `fromRepository`: how many of the recordings came with the folder and were not recorded on this machine. */
  storage: { recordings: number; kept: number; fromRepository: number; groups: number; runs: number; bytes: number };
  /** Newest first, at most 20. */
  notices: Array<{ at: string; level: 'error' | 'info'; message: string }>;
  /**
   * Why the key that seals recordings is for this session only (what is recorded now will count as
   * not recorded on this machine once Depth Chart restarts, and nothing can be trusted), as
   * `status --json` says it; null when the key is the user's own.
   */
  keyProblem: string | null;
}

// ---- Replay, as the API sends it. The server's own definitions are in src/replay;
// test/ui-types.test.ts fails when these stop matching them.

export type TargetProvider = 'openai' | 'anthropic' | 'google';

/** GET /api/keys: where each provider's replay key came from. Never the key. */
export type KeySources = Record<TargetProvider, 'env' | 'session' | null>;

/** A model to replay on. */
export interface Target {
  id: string;
  provider: TargetProvider;
  model: string;
}

/** What a model said, in one shape for every API format. */
export interface Answer {
  text: string;
  toolCalls: Array<{ name: string; arguments: unknown }>;
  finish: 'stop' | 'length' | 'tool' | 'refusal' | 'other';
}

export type Flag = 'failed' | 'refused' | 'truncated' | 'empty' | 'invalid-json' | 'missing-keys' | 'extra-keys'
  | 'different-tool' | 'missing-tool-call' | 'unexpected-tool-call' | 'much-longer' | 'much-shorter';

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
  pid?: number;
  /** A start said that this run's prompt is gone and its calls are in several prompts now: said once. */
  spreadNoticed?: true;
  /**
   * `sent`: every request sent, retries included. `inFlight` (a stopped run only): of the
   * `cancelled` answers, how many had been sent and were waiting when the run stopped; the
   * provider may bill them, and their answers were not kept. Both missing from older run files.
   */
  counts: { total: number; ok: number; error: number; cannotReplay: number; cancelled: number; sent?: number; inFlight?: number };
  /**
   * The models the run stopped sending to after one answered 401 or 403 (the key is not good
   * for it): that first answer's status and the provider's words. The rest of their calls are
   * errors that were never sent. Left out when there were none, and by older runs.
   */
  stopped?: Array<{ targetId: string; httpStatus: number; reason: string }>;
}

/** GET /api/runs: each run, with the prompt that holds its calls now. */
export interface ListedRun extends RunFile {
  /**
   * The prompt the run's calls are shown in now: the one it was made on or, once that was
   * merged into another, that other one, however many merges on. The board files the run's
   * figures there too. Null when that prompt has no calls left.
   */
  heldBy: string | null;
}

/** POST /api/runs/estimate. */
export interface Estimate {
  /** First attempts: the cap must hold these. */
  requests: number;
  /**
   * The most requests the run can send, retries included (a 429, 500, 502, 503 or 529, or a
   * connection that fails before any of the request is written, is tried up to twice more while the
   * cap leaves room). Never more than the cap.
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
  /** How many calls recorded fewer input tokens than their request holds; the larger count is used, marked estimated. */
  undercounted: number;
  perTarget: Array<{
    target: Target;
    inputTokens: number;
    outputTokens: number;
    costUsd: number | null;
    estimated: boolean;
    price: { source: PriceSource; asOf: string } | null;
    /** Output tokens if every answer ran to its request's limit; null when a call sets none. */
    maxOutputTokens: number | null;
    /** "Up to": the cost if every answer ran to its limit, at the output rate; null when the price or a limit is unknown. */
    upToUsd: number | null;
    /** How many calls set no output limit for this model. */
    noOutputLimit: number;
    /**
     * A price from this project's depthchart/prices.json: `unchecked` (no bundled price to compare
     * it with), `lower` (below the bundled price) or `not-lower`. Null for any other price.
     */
    priceCheck: 'unchecked' | 'lower' | 'not-lower' | null;
    /** A sentence for an `unchecked` or `lower` price; null otherwise. */
    priceWarning: string | null;
    /** Images whose tokens are assumed (the most the provider counts for one image) rather than counted. */
    assumedImages: number;
    /** Why, in a sentence, when `assumedImages` is above 0; the counts are then marked estimated. */
    imageNote: string | null;
    /** Inline PDF pages counted at 4,600 tokens each (3,000 text, 1,600 image): the pages each PDF shows, at least one. */
    documentPages: number;
    /**
     * Inline PDFs the worst case (`upToUsd`) counts at 600 pages (1,000 for Google), whatever they
     * show: those no provider's count vouches for (in kept cases, or in recordings made here
     * without reported usage), and those whose pages could not be counted, unless the count is the target's own.
     */
    pdfDocuments: number;
    /** The part of `upToUsd` that allows for those PDFs' pages ("of which $X allows for N PDFs"); null when none. */
    pdfAllowanceUsd: number | null;
    /** Inline files that are neither a PDF nor UTF-8 text. Such calls are not replayed, so this is 0 in practice; when not, `upToUsd` is null. */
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
  confirm: string;
}

/** GET /api/runs/<id>. */
export interface RunView {
  run: RunFile;
  /**
   * The recorded calls: `calls` still stored, `ok` of them succeeded (status below 400). The
   * model, cost and times are the successful calls' only, as the board's starter counts them.
   */
  baseline: {
    model: string | null;
    /** The recorded model's provider, so a replay on that same model ("again") can be told from another model; null with no model. */
    provider: Provider | null;
    calls: number;
    ok: number;
    costUsd: number | null;
    costPer1000: number | null;
    medianMs: number | null;
    p95Ms: number | null;
    estimated: boolean;
    /** Where the recorded model's price came from; null when it is unknown. */
    price: { source: PriceSource; asOf: string } | null;
    /** How many of the successful calls ran in fast mode, which a replay never asks for: their times are not like a replay's. */
    fastMode: number;
  };
  /** Each answer that was sent is in exactly one of failed, notMeasured, flagged, same and differs. */
  targets: Array<{
    target: Target;
    ok: number;
    same: number;
    differs: number;
    flagged: number;
    notMeasured: number;
    failed: number;
    cannotReplay: number;
    costUsd: number | null;
    costPer1000: number | null;
    medianMs: number | null;
    p95Ms: number | null;
    /** The cost rests on token counts that were estimated, where the provider reported none. */
    estimated: boolean;
    price: { source: PriceSource; asOf: string } | null;
    /**
     * Why answers failed on this model: the first failure in the run's order of calls that was
     * sent, with the provider's status (null when there was none, as for a dropped connection).
     * `stopped`: it answered 401 or 403, and the run sent nothing more to this model after it.
     * Null when no answer failed.
     */
    firstError: { reason: string; httpStatus: number | null; stopped: boolean } | null;
    /** Of the answers that differ (not flagged), the median change score, 0 to 1: the share of words (or fields) changed. Null when none differs. */
    medianChange: number | null;
    /** The lowest and highest change score of those answers; null when none differs. */
    changeRange: { low: number; high: number } | null;
  }>;
  /** What the answers are compared on (the prompt's choice), and what each choice would give. */
  compare: CompareInfo;
  rows: Array<{
    callId: string;
    preview: string;
    recordedAt: string;
    baseline: Answer | null;
    results: Array<{
      targetId: string;
      status: 'ok' | 'error' | 'cannot-replay';
      reason?: string;
      answer: Answer | null;
      change: { score: number; flags: Flag[] } | null;
      costUsd: number | null;
      /** The cost rests on token counts that were estimated, where the provider reported none. */
      estimated: boolean;
      totalMs: number;
      /** What Depth Chart could not carry to the target ("Not carried over"). */
      notCarriedOver: string[];
      /** What the target's library then changed or dropped, in plain words; empty when nothing. */
      libraryWarnings: string[];
    }>;
  }>;
}

export type RunEvent = Extract<ServerEvent, { type: 'run' }>;

// ---- The board: GET /api/board  ->  { rows: BoardRow[] }

/** One row of the board: a prompt, the model the app uses for it, and the models it has been replayed on. */
export interface BoardRow {
  groupId: string;
  name: string;
  calls: number;
  kept: number;
  /** ISO time of the newest call. */
  lastSeen: string;
  /** Null when the prompt has no call that can be measured. */
  starter: BoardStarter | null;
  /** The models tried on this prompt, closest answers first. */
  strings: BoardString[];
  /**
   * Set only when true: a prompt of calls the folder came with, replayed in a run that waits, filed
   * under this machine's prompt of the same calls, for them to be trusted (after an upgrade from 0.2).
   */
  replayedBeforeTrust?: true;
}

export interface BoardStarter {
  provider: Provider;
  /** The model most of the prompt's calls used. */
  model: string;
  /** How many other models its calls also used. */
  otherModels: number;
  /** Dollars per 1,000 calls; null when no price is on file. */
  costPer1k: number | null;
  /** True when it rests on token counts Depth Chart estimated. */
  costEstimated: boolean;
  medianMs: number | null;
}

export interface BoardString {
  /** A replay target, so Google is a possible provider here. */
  target: { provider: TargetProvider; model: string };
  /** The most recent finished run of this model on this prompt. */
  runId: string;
  finishedAt: string;
  // Each answer is in exactly one of these five, and they add up to `total`.
  total: number;
  same: number;
  differs: number;
  flagged: number;
  failed: number;
  notMeasured: number;
  costPer1k: number | null;
  costEstimated: boolean;
  medianMs: number | null;
  /** The starter's own model replayed: the same provider and model id. It is the line the others are read against, and is not ranked. */
  again: boolean;
  /** Of the answers that differ (not flagged), the median change score, 0 to 1; null when none differs. */
  medianChange: number | null;
  /** The lowest and highest change score of those answers; null when none differs. */
  changeRange: { low: number; high: number } | null;
}

export type ServerEvent =
  | { type: 'call'; call: CallSummary }
  | { type: 'groups' }
  | { type: 'state'; state: AppState }
  | { type: 'notice'; level: 'error' | 'info'; message: string }
  /** A replay run's progress; `status` is RunFile['status']. */
  | { type: 'run'; runId: string; done: number; total: number; status: 'running' | 'done' | 'cancelled' | 'failed' };
