import type { CallSummary, Estimate, KeySources, PricedModel, TargetProvider } from '../../src/shared/types.js';
import { costDelta, type Delta } from './comparison.js';
import { formatCount, formatUsd, isAgain, modelInText, plural, providerLabel, sharedIds, type StarterModel } from './format.js';

// The server's limits (src/replay/engine.ts). It checks them again; these let the page say so before
// asking. test/ui-replay.test.ts compares each with the server's.
export const MAX_TARGETS = 3;
export const DEFAULT_CAP = 200;
export const MAX_CAP = 5000;
export const MAX_MODEL_LENGTH = 200;
/** How long an estimate's confirmation code can start a run. */
export const ESTIMATE_MINUTES = 10;

export const PROVIDERS: TargetProvider[] = ['openai', 'anthropic', 'google'];

export interface TargetDraft {
  provider: TargetProvider;
  model: string;
}

/** What decides which requests a run sends: the models, how many calls, and the cap. */
export interface Selection {
  targets: TargetDraft[];
  /** All of the prompt's calls, or the newest this many. */
  calls: 'all' | number;
  /** Null for the default cap. */
  cap: number | null;
  /** Also replay the calls the folder came with, which this machine did not record; left out unless ticked. */
  includeRepository?: boolean;
}

/**
 * Equal for two targets the server takes for one model. Its ids (makeTarget in
 * src/replay/types.ts) add a short hash of the name wherever making it file-safe changed it,
 * so they are equal only for the same provider and the same model id, as sent: trimmed.
 */
export const targetKey = (provider: TargetProvider, model: string) => `${provider}:${model.trim()}`;

/** What is wrong with each target, in order; undefined where nothing is. */
export function targetErrors(drafts: TargetDraft[]): Array<string | undefined> {
  const seen = new Set<string>();
  return drafts.map(({ provider, model }) => {
    const name = model.trim();
    if (name === '') return 'Type a model id.';
    if (name.length > MAX_MODEL_LENGTH) return `A model id has at most ${MAX_MODEL_LENGTH} characters.`;
    if (/[\x00-\x1f\x7f]/.test(name)) return 'A model id cannot contain control characters.';
    const key = targetKey(provider, name);
    if (seen.has(key)) return 'This model is already in the list.';
    seen.add(key);
    return undefined;
  });
}

/**
 * Whether the dialog offers to replay on the starter again: there is a starter, and no row
 * names it already (a row that does is the baseline itself).
 */
export const againShown = (rows: readonly TargetDraft[], starter: StarterModel | null): boolean =>
  starter !== null && !rows.some((row) => targetKey(row.provider, row.model) === targetKey(starter.provider, starter.model));

/**
 * The models a run replays on: the rows, then the starter again when it is ticked and offered.
 * It is an ordinary target from here on: in the selection's key, the estimate and the run.
 */
export const targetsOf = (rows: readonly TargetDraft[], starter: StarterModel | null, again: boolean): TargetDraft[] =>
  again && starter !== null && againShown(rows, starter) ? [...rows, { provider: starter.provider, model: starter.model }] : [...rows];

/** Equal for two selections that would send the same run. An estimate is good only for the key it was made for. */
export const selectionKey = (selection: Selection) =>
  JSON.stringify([selection.targets.map((t) => [t.provider, t.model.trim()]), selection.calls, selection.cap, selection.includeRepository === true]);

/**
 * Whether the dialog offers to include the calls the folder came with: the prompt holds some, or
 * the estimate left some out for that reason; and, once ticked, so it can be unticked.
 */
export const repositoryChoiceShown = (
  calls: ReadonlyArray<{ id: string; fromRepository?: true }>,
  estimate: Estimate | null,
  ticked: boolean,
): boolean => ticked || calls.some((call) => call.fromRepository === true) || Boolean(estimate?.cannotReplay.some((call) => call.fromRepository === true));

const SAMPLES = [10, 25, 50, 100, 250, 500, 1000, 2500];

/** The choices for how many calls to replay. Values are strings, for a <select>. */
export function callChoices(total: number): Array<{ value: string; label: string }> {
  const all = { value: 'all', label: total === 1 ? 'The only call' : `All ${formatCount(total)} calls` };
  return [all, ...SAMPLES.filter((n) => n < total).map((n) => ({ value: String(n), label: `The newest ${formatCount(n)}` }))];
}

/** The ids to replay. `calls` is the prompt's calls, newest first, as the API lists them. */
export const callIdsFor = (calls: ReadonlyArray<{ id: string }>, choice: 'all' | number) =>
  (choice === 'all' ? calls : calls.slice(0, choice)).map((call) => call.id);

/** Providers among the targets that have no key. Nothing is asked until the key status is known. */
export function keysToAsk(targets: TargetDraft[], keys: KeySources | null): TargetProvider[] {
  if (!keys) return [];
  return PROVIDERS.filter((p) => targets.some((t) => t.provider === p) && keys[p] === null);
}

const joinNames = (names: string[]) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/**
 * Whether Run may be pressed, and if not, why. Only an estimate made for exactly the
 * current choices counts; keys saved since the estimate count at once, because the
 * server checks keys again when the run starts.
 */
export function readiness(input: {
  estimate: Estimate | null;
  /** The selection key the estimate was made for. */
  estimateKey: string | null;
  /** The current selection's key. */
  key: string;
  keys: KeySources | null;
  starting: boolean;
  /** A newer estimate is on its way: the one on screen is about to be replaced. */
  estimating?: boolean;
}): { ready: boolean; blockers: string[] } {
  const { estimate } = input;
  if (!estimate || input.estimateKey === null) {
    return { ready: false, blockers: ['Estimate first: nothing is sent until you have seen what the run would send and cost.'] };
  }
  if (input.estimateKey !== input.key) return { ready: false, blockers: ['The choices changed since the estimate. Estimate again.'] };
  if (input.estimating) return { ready: false, blockers: ['Wait for the new estimate.'] };
  const blockers: string[] = [];
  if (estimate.requests === 0) {
    // left out only because the folder came with them, they can be included (EstimateNotes says how)
    const leftOut = estimate.cannotReplay.length > 0 && estimate.cannotReplay.every((call) => call.fromRepository === true);
    blockers.push(leftOut ? 'Every call was left out, so there is nothing to send.' : 'None of these calls can be replayed, so there is nothing to send.');
  }
  if (estimate.overCap) blockers.push('The run is over the cap. Raise the cap for this run, or replay fewer calls.');
  const missing = estimate.missingKeys.filter((p) => !input.keys || input.keys[p] === null);
  if (missing.length > 0) blockers.push(`Save an API key for ${joinNames(missing.map(providerLabel))} first.`);
  return { ready: blockers.length === 0 && !input.starting, blockers };
}

/** For a run over the cap: the cap in force, and what to raise it to, or null when even the largest cap is too small. */
export function capAdvice(estimate: Estimate, cap: number | null): { cap: number; raiseTo: number | null } | null {
  if (!estimate.overCap) return null;
  return { cap: cap ?? DEFAULT_CAP, raiseTo: estimate.requests <= MAX_CAP ? estimate.requests : null };
}

/** The calls that cannot be replayed, counted by reason, most common first. */
export function reasonsOf(cannotReplay: Estimate['cannotReplay']): Array<{ reason: string; count: number }> {
  const counts = new Map<string, number>();
  for (const { reason } of cannotReplay) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  // a stable sort: equal counts keep the order they first appeared in
  return [...counts].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count);
}

// ---- the estimate-and-run flow. Everything that decides whether a request costs money is here, tested,
// so that the panel holds only markup and calls to these.

export interface EstimateBody {
  groupId: string;
  callIds: string[];
  targets: Array<{ provider: TargetProvider; model: string }>;
  cap?: number;
  includeRepository?: boolean;
}

/**
 * The estimate request for a selection, and the key of that same selection. They are made
 * together so that the key an estimate is filed under always names exactly what was sent.
 * `calls` is the prompt's calls, newest first.
 */
export function estimateRequest(groupId: string, calls: ReadonlyArray<{ id: string }>, selection: Selection): { body: EstimateBody; key: string } {
  return {
    body: {
      groupId,
      callIds: callIdsFor(calls, selection.calls),
      targets: selection.targets.map((t) => ({ provider: t.provider, model: t.model.trim() })),
      ...(selection.cap !== null && { cap: selection.cap }),
      ...(selection.includeRepository === true && { includeRepository: true }),
    },
    key: selectionKey(selection),
  };
}

/** An estimate, with the key of the choices it was made for and the cap it was made with. */
export interface Estimated {
  key: string;
  estimate: Estimate;
  cap: number | null;
}

export interface Flow {
  /** The newest estimate that came back. */
  estimated: Estimated | null;
  /** The ticket of the estimate request on its way; null when none is. */
  pending: number | null;
  /** Run was pressed and the server has not answered yet. */
  starting: boolean;
  error: string;
}

export const initialFlow: Flow = { estimated: null, pending: null, starting: false, error: '' };

/** Each estimate request has a ticket, a number larger than any before it; only the newest request's answer counts. */
export type FlowAction =
  | { type: 'estimate-sent'; ticket: number }
  | { type: 'estimate-received'; ticket: number; estimated: Estimated }
  | { type: 'estimate-failed'; ticket: number; error: string }
  | { type: 'start-sent' }
  | { type: 'start-refused'; error: string };

export function flowReducer(flow: Flow, action: FlowAction): Flow {
  switch (action.type) {
    case 'estimate-sent':
      return { ...flow, pending: action.ticket, error: '' };
    case 'estimate-received':
      // an older request finishing late, after a newer one was sent, is dropped
      return action.ticket === flow.pending ? { ...flow, estimated: action.estimated, pending: null } : flow;
    case 'estimate-failed':
      return action.ticket === flow.pending ? { ...flow, estimated: null, pending: null, error: action.error } : flow;
    case 'start-sent':
      return { ...flow, starting: true, error: '' };
    case 'start-refused':
      // the code was refused, or is used up: it cannot start a run again
      return { ...flow, estimated: null, starting: false, error: action.error };
  }
}

/** What the panel shows and allows, for the flow and the choices now on screen. */
export interface FlowView {
  /** The estimate to show: one made for exactly the current choices. */
  current: Estimated | null;
  /** An estimate came back, but for choices since changed. */
  stale: boolean;
  estimating: boolean;
  ready: boolean;
  blockers: string[];
  canEstimate: boolean;
  canRaiseCap: boolean;
  /** The confirmation code Run sends: null whenever Run must not be pressed. */
  confirm: string | null;
}

export function flowView(flow: Flow, key: string, keys: KeySources | null): FlowView {
  const { estimated } = flow;
  const current = estimated && estimated.key === key ? estimated : null;
  const estimating = flow.pending !== null;
  const { ready, blockers } = readiness({
    estimate: estimated?.estimate ?? null,
    estimateKey: estimated?.key ?? null,
    key,
    keys,
    starting: flow.starting,
    estimating,
  });
  const idle = !estimating && !flow.starting;
  return {
    current,
    stale: estimated !== null && current === null,
    estimating,
    ready,
    blockers,
    canEstimate: idle,
    canRaiseCap: idle,
    confirm: ready && current ? current.estimate.confirm : null,
  };
}

// ---- what the dialog says before anything is spent, worked out here so it is tested

/**
 * How long Run ignores a click once an estimate arrives. Estimate and Run sit in the
 * same place, so without this the second click of a double-click on Estimate would
 * land on Run before anyone had read the estimate.
 */
export const RUN_SETTLE_MS = 600;

/** Whether a click on Run counts: not within RUN_SETTLE_MS of the estimate arriving, and not the second click of a double-click (`detail` is 0 from the keyboard). */
export const runClickCounts = (arrivedAt: number, now: number, clickDetail: number): boolean =>
  clickDetail <= 1 && now - arrivedAt >= RUN_SETTLE_MS;

/** The dialog's title: how many of the prompt's `total` calls the chosen replay sends. */
export const replayTitle = (total: number, choice: 'all' | number): string =>
  `Replay ${plural(choice === 'all' ? total : Math.min(choice, total), 'call')}`;

/** One model's cost for the run: "about $0.021", or "~$0.021" when it rests on estimated token counts. */
export function estimateCost(t: { costUsd: number | null; estimated: boolean }): string {
  if (t.costUsd === null) return 'no price on file';
  return t.estimated ? formatUsd(t.costUsd, true) : `about ${formatUsd(t.costUsd)}`;
}

/** What the whole run would cost: the priced models added up, with "+ unknown" when some model has no price. */
export function estimateTotal(estimate: Estimate): string {
  const priced = estimate.perTarget.filter((t) => t.costUsd !== null);
  if (priced.length === 0) return 'unknown';
  const total = estimateCost({ costUsd: priced.reduce((sum, t) => sum + (t.costUsd ?? 0), 0), estimated: priced.some((t) => t.estimated) });
  return priced.length < estimate.perTarget.length ? `${total} + unknown` : total;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2026-11-03" as "3 Nov 2026". */
const dayText = (iso: string) => {
  const parts = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return parts ? `${Number(parts[3])} ${MONTHS[Number(parts[2]) - 1]} ${parts[1]}` : iso;
};

type PerTarget = Estimate['perTarget'][number];

/** How a sentence names each model: by its id, with "again" for the starter's own, and its provider where two share one. */
function names(perTarget: PerTarget[], starter: StarterModel | null = null): (t: PerTarget) => string {
  const shared = sharedIds(null, perTarget.map((t) => t.target));
  return (t) => modelInText(t.target, shared[perTarget.indexOf(t)], isAgain(t.target, starter));
}

/**
 * Where a price came from. One from the project's depthchart/prices.json says whether
 * Depth Chart could check it against its own: the file can come with a cloned repository.
 */
function priceSource(t: PerTarget): { where: string; label: string | null } | null {
  if (!t.price) return null;
  // said apart, in priceSentences: the demo's prices are no real model's
  if (t.price.source === 'demo') return null;
  if (t.price.source === 'bundled') return { where: 'Depth Chart’s table', label: dayText(t.price.asOf) };
  const label = t.priceCheck === 'unchecked' ? 'not checked' : t.priceCheck === 'lower' ? 'lower than Depth Chart’s price' : null;
  return { where: 'depthchart/prices.json', label };
}

/** Where the estimate's prices came from, and the models that have none, as two sentences; each empty when there is nothing to say. */
function priceSentences(estimate: Estimate, starter: StarterModel | null = null): { sources: string; unpriced: string } {
  const model = names(estimate.perTarget, starter);
  const sources = new Map<string, string[]>();
  for (const t of estimate.perTarget) {
    const source = priceSource(t);
    if (source === null) continue;
    const name = source.label === null ? source.where : `${source.where}, ${source.label},`;
    sources.set(name, [...(sources.get(name) ?? []), model(t)]);
  }
  // "…, not checked, for a" when the sources differ; "…, not checked." when there is one
  const named = [...sources].map(([name, models]) => (sources.size === 1 ? name.replace(/,$/, '') : `${name} for ${joinNames(models)}`));
  const unpriced = estimate.perTarget.filter((t) => t.costUsd === null).map(model);
  const madeUp = estimate.perTarget.some((t) => t.price?.source === 'demo');
  return {
    sources: [...(madeUp ? [DEMO_PRICES_NOTE] : []), ...(named.length > 0 ? [`Prices from ${named.join('; ')}.`] : [])].join(' '),
    unpriced: unpriced.length > 0 ? `None on file for ${joinNames(unpriced)}: add it to depthchart/prices.json.` : '',
  };
}

/** Under a demo estimate, in sight: its prices are made up, so its figures are no real model's. */
export const DEMO_PRICES_NOTE = 'Prices made up for the demo: not what any real model costs.';

/** Where the estimate's prices came from, each source named once (with its models, when there are several), and the models that have none. */
export function priceSources(estimate: Estimate): string {
  const { sources, unpriced } = priceSentences(estimate);
  return [sources, unpriced].filter(Boolean).join(' ');
}

/** Said under an estimate with a figure marked ~: here a count can be estimated for more reasons than elsewhere. */
export const ESTIMATE_TILDE_NOTE =
  '~ marks a cost built on token counts Depth Chart estimated: where the provider reported none, where the request holds more than was recorded, or where an image or a document is assumed.';

/**
 * The worst case: what the priced models would cost if every answer ran to its output limit,
 * and that nothing bounds a model whose calls set no limit. `total` is the line kept in sight:
 * the whole figure, or, while some priced model has no bound, each bounded model's figure by
 * name (a total of only some would read as the whole). `each` is every model's own figure, for
 * the fold, when there are several and the total stands for them. `open` says which models
 * nothing bounds; `assumed`, what the counts and the worst case assume (images, documents,
 * prices above the base rate), each said once.
 */
function worstCase(perTarget: PerTarget[], starter: StarterModel | null): { total: string | null; each: string | null; open: string[]; assumed: string[] } {
  const several = perTarget.length > 1;
  const name = names(perTarget, starter);
  const once = (notes: Array<string | null>) => [...new Set(notes.filter((note): note is string => note !== null))];
  const bounded = perTarget.filter((t) => t.upToUsd !== null);
  // models with no price have no cost to bound
  const unbounded = perTarget.filter((t) => t.noOutputLimit > 0 && t.costUsd !== null);
  // A PDF whose pages no provider's count vouches for counts the most pages a provider accepts,
  // so the worst case can sit far above the expected figure: how much of it that is goes with it.
  const pdfs = (t: PerTarget) =>
    t.pdfDocuments > 0 && t.pdfAllowanceUsd !== null ? `of which ${formatUsd(t.pdfAllowanceUsd, t.estimated)} allows for ${plural(t.pdfDocuments, 'PDF')}` : null;
  const figures = bounded.map((t) => {
    const figure = `${formatUsd(t.upToUsd, t.estimated)}${several ? ` on ${name(t)}` : ''}`;
    const of = pdfs(t);
    return of === null ? figure : several ? `${figure} (${of})` : `${figure}, ${of},`;
  });
  let total: string | null = null;
  let each: string | null = null;
  if (bounded.length > 0 && (!several || unbounded.length > 0)) {
    total = `Up to ${joinNames(figures)} if every answer runs to its output limit.`;
  } else if (bounded.length > 0) {
    const sum = bounded.reduce((n, t) => n + (t.upToUsd ?? 0), 0);
    total = `Up to ${formatUsd(sum, bounded.some((t) => t.estimated))} if every answer runs to its output limit.`;
    each = `Up to ${joinNames(figures)}.`;
  }
  const open: string[] = [];
  const byCount = new Map<number, string[]>();
  for (const t of unbounded) byCount.set(t.noOutputLimit, [...(byCount.get(t.noOutputLimit) ?? []), name(t)]);
  for (const [calls, models] of byCount) {
    const which = several ? `${joinNames(models)}: ` : '';
    const whose = models.length > 1 ? 'each model’s' : 'the model’s';
    open.push(`${which}${plural(calls, 'call')} ${calls === 1 ? 'sets' : 'set'} no output limit, so the cost has no upper bound short of ${whose} own maximum.`);
  }
  const assumed = [...once(perTarget.map((t) => t.imageNote)), ...once(perTarget.map((t) => t.documentNote)), ...once(perTarget.flatMap((t) => t.ceilingNotes))];
  return { total, each, open, assumed };
}

/** The quiet lines under an estimate: those kept in sight, and those folded under "How this is estimated". */
export interface EstimateNoteLines {
  shown: string[];
  folded: string[];
}

/**
 * The quiet lines under the estimate, one per fact that applies. In sight: the worst case,
 * and anything that must not be missed: a price from depthchart/prices.json that is not checked
 * or is lower than Depth Chart's, a model with no price, calls that set no output limit, and
 * what ~ means when a figure carries one. Folded: where trusted prices came from, each
 * model's own worst case, what the counts assume (images, documents, the tokenizer allowance,
 * prices above the base rate), the most requests with retries, counts taken from the request,
 * and calls from kept cases. `starter` names the starter's own replay "again".
 */
export function estimateNotes(estimate: Estimate, starter: StarterModel | null = null): EstimateNoteLines {
  const { perTarget } = estimate;
  const { sources, unpriced } = priceSentences(estimate, starter);
  // a made-up price is kept in sight too: a figure from it must never pass for a real one
  const untrusted = perTarget.some((t) => t.priceCheck === 'unchecked' || t.priceCheck === 'lower' || t.price?.source === 'demo');
  const worst = worstCase(perTarget, starter);
  const tilde = perTarget.some((t) => t.estimated && t.costUsd !== null);
  const shown = [
    ...(worst.total ? [worst.total] : []),
    ...(sources && untrusted ? [sources] : []),
    ...(unpriced ? [unpriced] : []),
    ...worst.open,
    ...(tilde ? [ESTIMATE_TILDE_NOTE] : []),
  ];
  // how a price of one's own looks, for the first model with none (`provider:model`, as the file keys it)
  const firstUnpriced = perTarget.find((t) => t.costUsd === null);
  const folded = [
    ...(sources && !untrusted ? [sources] : []),
    ...(firstUnpriced
      ? [
          `A price in depthchart/prices.json, in dollars per million tokens: "${firstUnpriced.target.provider}:${firstUnpriced.target.model}": { "inputPerMTok": …, "outputPerMTok": …, "asOf": "YYYY-MM-DD" }`,
        ]
      : []),
    ...(worst.each ? [worst.each] : []),
    ...worst.assumed,
    ...(estimate.maxRequests > estimate.requests
      ? [
          `At most ${plural(estimate.maxRequests, 'request')}, retries included: a request answered with a 429, 500, 502, 503 or 529, or whose connection fails before any of the request is written, is tried up to twice more while the cap allows.`,
        ]
      : []),
    ...(estimate.undercounted > 0
      ? [
          estimate.undercounted === 1
            ? '1 call recorded fewer input tokens than its request holds; the estimate counts the request instead (marked ~).'
            : `${formatCount(estimate.undercounted)} calls recorded fewer input tokens than their request holds; the estimate counts the request instead (marked ~).`,
        ]
      : []),
    ...(estimate.fromCases > 0
      ? [
          `${plural(estimate.fromCases, 'call')} ${estimate.fromCases === 1 ? 'comes' : 'come'} from kept cases in depthchart/cases, which a repository can carry, not from recordings made on this machine.`,
        ]
      : []),
    // as the command line says it
    ...(estimate.fromRepository > 0
      ? [
          `${plural(estimate.fromRepository, 'call')} came with the folder in .depthchart/recordings and ${estimate.fromRepository === 1 ? 'was' : 'were'} not recorded on this machine; the estimate costs them as it costs kept cases.`,
        ]
      : []),
    ...(estimate.fromCaseTurns > 0
      ? [
          `${plural(estimate.fromCaseTurns, 'call')} recorded here ${estimate.fromCaseTurns === 1 ? 'is' : 'are'} written out from an earlier turn kept in depthchart/cases, which a repository can carry, so the most it can cost treats ${estimate.fromCaseTurns === 1 ? 'it' : 'them'} as a kept case.`,
        ]
      : []),
    ...(estimate.rebuilt > 0
      ? [
          `${plural(estimate.rebuilt, 'call')} ${estimate.rebuilt === 1 ? 'continues' : 'continue'} a conversation kept at the provider: Depth Chart wrote ${estimate.rebuilt === 1 ? 'it' : 'them'} out from earlier calls recorded in this folder, so what is sent is not the recorded request, byte for byte.`,
        ]
      : []),
  ];
  return { shown, folded };
}

/**
 * The calls the estimate left out only because the folder came with them, said apart from those
 * that cannot be sent at all, as the command line says it; null when there are none. The dialog
 * offers the way to include them beside it.
 */
export function leftOutText(estimate: Estimate): string | null {
  const n = estimate.cannotReplay.filter((call) => call.fromRepository === true).length;
  if (n === 0) return null;
  const were = n === 1 ? 'was' : 'were';
  return `${plural(n, 'call')} ${were} left out: the folder came with ${n === 1 ? 'it' : 'them'}, and ${were} not recorded on this machine.`;
}

/**
 * The server refuses a start with 409 and these words when the estimate's code is too old
 * or already used (src/replay/engine.ts; test/ui-replay-dialog.test.ts checks they match).
 */
const OLD_OR_USED = /more than \d+ minutes old|has already started a run/;

/**
 * What to say when a start fails. For a code that is too old or already used, also how
 * long an estimate can start a run; anything else (a restart, a lost connection) as it is.
 */
export function refusedText(status: number, error: string): string {
  if (status !== 409 || !OLD_OR_USED.test(error)) return error;
  return `${error.replace(/\.$/, '')}. An estimate can start one run, within ${ESTIMATE_MINUTES} minutes of being made.`;
}

// ---- the models to choose from (GET /api/models), costed on the prompt's own calls

/** A price per million tokens as people read it: "$0.10 in, $0.50 out", "$2 in, $10 out". */
export function perMillion(price: { inputPerMTok: number; outputPerMTok: number }): string {
  const amount = (n: number) => `$${Number.isInteger(n) ? n : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
  return `${amount(price.inputPerMTok)} in, ${amount(price.outputPerMTok)} out`;
}

/** Where a price came from, for its title. */
export function priceOrigin(price: PricedModel): string {
  if (price.source === 'demo') return 'Per million tokens, made up for the demo';
  if (price.source === 'bundled') return `Per million tokens, Depth Chart’s table, ${dayText(price.asOf)}`;
  const check = price.priceCheck === 'unchecked' ? ', not checked' : price.priceCheck === 'lower' ? ', lower than Depth Chart’s price' : '';
  return `Per million tokens, from depthchart/prices.json${check}`;
}

/** A prompt's tokens per call: the average over its starter's calls that succeeded and reported counts. */
export interface PromptTokens {
  input: number;
  output: number;
}

/** The tokens of an average call of the prompt on its starter; null when no successful call of it has counts. */
export function promptTokens(calls: readonly CallSummary[], starter: StarterModel | null): PromptTokens | null {
  if (starter === null) return null;
  const counted = calls.filter((call) => call.model === starter.model && call.status < 400 && call.usage !== null);
  if (counted.length === 0) return null;
  const sum = counted.reduce((n, call) => ({ input: n.input + call.usage!.inputTokens, output: n.output + call.usage!.outputTokens }), { input: 0, output: 0 });
  return { input: sum.input / counted.length, output: sum.output / counted.length };
}

/** What 1,000 such calls cost at a model's list price. */
const per1kOn = (price: { inputPerMTok: number; outputPerMTok: number }, tokens: PromptTokens) =>
  ((tokens.input * price.inputPerMTok + tokens.output * price.outputPerMTok) / 1_000_000) * 1000;

/** One model the picker offers: its price, what this prompt's calls would cost on it, and that against the starter. */
export interface Suggestion {
  provider: TargetProvider;
  model: string;
  price: PricedModel;
  /** 1,000 of this prompt's calls at list price; null without token counts. */
  costPer1k: number | null;
  /** Against the starter at list price, on the same tokens; null for the starter, or when either cannot be costed. */
  delta: Delta | null;
  starter: boolean;
}

/** The picker's list: priced models grouped by provider, what was typed when it names none, and the providers with no price at all. */
export interface Suggestions {
  groups: Array<{ provider: TargetProvider; items: Suggestion[] }>;
  /** What was typed, offered as it is, when no priced model has exactly that id. */
  asTyped: string | null;
  /** Providers with no model priced: their ids must be typed. Said only when nothing is typed. */
  unpriced: TargetProvider[];
}

/** At most this many models in the list: depthchart/prices.json could name thousands. */
const MAX_SUGGESTIONS = 60;

function suggestion(price: PricedModel, tokens: PromptTokens | null, starter: StarterModel | null, starterPrice: PricedModel | undefined): Suggestion {
  const own = isAgain(price, starter);
  const costPer1k = tokens ? per1kOn(price, tokens) : null;
  const base = tokens && starterPrice ? per1kOn(starterPrice, tokens) : null;
  return {
    provider: price.provider,
    model: price.model,
    price,
    costPer1k,
    delta: own ? null : costDelta({ costPer1k, costEstimated: false, medianMs: null }, { costPer1k: base, costEstimated: false, medianMs: null }),
    starter: own,
  };
}

/** Cheapest first: by this prompt's calls when their tokens are known, else by price; then by id. */
const cheapest = (a: Suggestion, b: Suggestion) =>
  (a.costPer1k ?? a.price.inputPerMTok + a.price.outputPerMTok) - (b.costPer1k ?? b.price.inputPerMTok + b.price.outputPerMTok) ||
  (a.model < b.model ? -1 : a.model > b.model ? 1 : 0);

/**
 * The models to offer for what was typed: those with a price whose id holds it (any case),
 * grouped by provider, the starter's provider first, each group cheapest first, with what this
 * prompt's calls (`tokens`) would cost on each against the starter. Nothing is asked of a provider.
 * `listedOnly` (the demo, which replays on its own models alone): nothing else is offered, neither
 * what was typed nor a provider whose ids must be typed.
 */
export function suggestModels(
  query: string,
  models: readonly PricedModel[],
  tokens: PromptTokens | null,
  starter: StarterModel | null,
  { listedOnly = false }: { listedOnly?: boolean } = {},
): Suggestions {
  const typed = query.trim();
  const needle = typed.toLowerCase();
  const starterPrice = starter ? models.find((m) => isAgain(m, starter)) : undefined;
  const found = models.filter((m) => m.model.toLowerCase().includes(needle)).slice(0, MAX_SUGGESTIONS);
  const order = [...(starter ? [starter.provider] : []), ...PROVIDERS.filter((p) => p !== starter?.provider)];
  const groups = order
    .map((provider) => ({ provider, items: found.filter((m) => m.provider === provider).map((m) => suggestion(m, tokens, starter, starterPrice)).sort(cheapest) }))
    .filter((group) => group.items.length > 0);
  if (listedOnly) return { groups, asTyped: null, unpriced: [] };
  return {
    groups,
    asTyped: typed !== '' && !models.some((m) => m.model === typed) ? typed : null,
    unpriced: typed === '' ? PROVIDERS.filter((p) => !models.some((m) => m.provider === p)) : [],
  };
}

/** In the demo, where its requests go and with which key, in place of each provider's key. `host` is the fake provider's. */
export const demoKeysLine = (host: string): string => `Every request goes to the demo’s fake provider on ${host}, with a made-up key.`;

/** What the replay dialog says under its title and beside its buttons: in the demo, that its models are fake and nothing is billed. */
export function dialogWords(demo: boolean): { sub: string; foot: string } {
  return demo
    ? { sub: 'Each call is sent again to the demo’s fake models below.', foot: 'Fake models, made-up prices: nothing is billed. Nothing is sent until you press Run.' }
    : { sub: 'Each call is sent again to the models below, with your own keys.', foot: 'Billed to your provider accounts. Nothing is sent until you press Run.' };
}

/**
 * The next step on a prompt nothing has been replayed on: the cheapest priced model of the
 * starter's own provider (a key the person already has), when it is cheaper than the starter on
 * this prompt's calls. Null when the starter has no price, the calls no counts, or none is cheaper.
 */
export function cheaperModel(starter: StarterModel, models: readonly PricedModel[], tokens: PromptTokens | null): Suggestion | null {
  const starterPrice = models.find((m) => isAgain(m, starter));
  if (!tokens || !starterPrice) return null;
  const base = per1kOn(starterPrice, tokens);
  const cheaper = models
    .filter((m) => m.provider === starter.provider && m.model !== starter.model && per1kOn(m, tokens) < base)
    .map((m) => suggestion(m, tokens, starter, starterPrice))
    .sort(cheapest);
  return cheaper[0] ?? null;
}
