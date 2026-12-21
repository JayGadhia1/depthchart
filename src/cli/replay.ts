import { hasMark } from '../demo/mark.js';
import { anthropicRoot } from '../proxy/upstream.js';
import { bareUpstream, safeUpstream } from '../record/redact.js';
import { createEngine, MAX_CAP, RunRefusedError, type Estimate } from '../replay/engine.js';
import type { TargetProvider } from '../replay/types.js';
import { createKeys, ENV_NAMES } from '../replay/keys.js';
import { loadPriceOverrides } from '../replay/prices.js';
import { createRunStore, runPath } from '../replay/runs.js';
import type { RunFile, Target } from '../replay/types.js';
import { buildRunView, type RunView } from '../replay/view.js';
import { createEventHub } from '../server/events.js';
import type { GroupSummary, Provider, Recording, ServerEvent } from '../shared/types.js';
import { createStore } from '../store/store.js';
import { DEFAULT_ANTHROPIC_UPSTREAM, DEFAULT_OPENAI_UPSTREAM, parseReplayArgs, requireFolder, upstreamWarnings, type ReplayOptions } from './args.js';
import { findGroup, namesExactly, noSuchGroup, nothingRecorded, readFolder } from './folder.js';
import { helpFor } from './help.js';
import { STOPPING } from './start.js';
import { duration, plural, safeJson, shown, table, usd, type CliIo } from './io.js';

const PROVIDERS: TargetProvider[] = ['openai', 'anthropic', 'google'];

/** Said before the estimate in a folder `depthchart demo` made. */
export const DEMO_FOLDER_WARNING =
  'These are depthchart demo’s sample calls, recorded on its fake models. A replay here sends them to the providers you name, billed to your keys.';

/** Calls listed by id when they cannot be replayed; the rest are counted. */
const LISTED = 10;
/** About this many progress lines per run, plus one whenever 5 seconds pass with something new. */
const PROGRESS_LINES = 20;
const PROGRESS_EVERY_MS = 5000;

type Say = (line: string) => void;
type RunEvent = Extract<ServerEvent, { type: 'run' }>;

/** Under the estimate: a count is estimated where the provider reported none, where it was taken from the request, or where an image's or a document's tokens are assumed. */
const ESTIMATED_COUNTS =
  "~ marks counts Depth Chart estimated: where the provider reported none, where the request holds more than was recorded, or where an image's or a document's tokens are assumed.";

const nameOf = (target: Target) => `${target.provider}:${shown(target.model)}`;

/** `a`, `a and b`, `a, b and c`. */
const listed = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** Notes listed for each model under the chart; the rest are counted, and --json has them all. */
const NOTES_LISTED = 10;
const count = (n: number, estimated: boolean) => `${estimated ? '~' : ''}${n}`;

function printEstimate(say: Say, group: GroupSummary, calls: number, estimate: Estimate, cap: number): void {
  const models = estimate.perTarget.length;
  say(`Replay ${plural(calls, 'call')} from "${shown(group.name)}" on ${plural(models, 'model')}: ${plural(estimate.requests, 'request')} in all.`);
  say('');
  const rows = estimate.perTarget.map((t) => [
    nameOf(t.target),
    String(estimate.requests / models),
    count(t.inputTokens, t.estimated),
    count(t.outputTokens, t.estimated),
    t.costUsd === null || t.price === null
      ? 'unknown'
      : `${t.estimated ? '~' : ''}${usd(t.costUsd)} (${priceLabel(t)})`,
  ]);
  const header = ['MODEL', 'REQUESTS', 'INPUT TOKENS', 'OUTPUT TOKENS', 'COST'];
  for (const line of table([header, ...rows], ['left', 'right', 'right', 'right', 'left'])) say(line);
  say('');
  say('Token counts come from the recorded calls; each model counts its own way, so counts and costs are approximate.');
  // printed only when a cell above carries a "~", which every estimated count and its cost do
  if (estimate.perTarget.some((t) => t.estimated)) say(ESTIMATED_COUNTS);
  printSpendNotes(say, estimate, cap);
  // the calls left out only because the folder came with them, said apart from those that cannot be sent at all
  const leftOut = estimate.cannotReplay.filter((call) => call.fromRepository).length;
  const cannot = estimate.cannotReplay.filter((call) => !call.fromRepository);
  if (leftOut > 0) {
    const were = leftOut === 1 ? 'was' : 'were';
    say(`${plural(leftOut, 'call')} ${were} left out: the folder came with ${leftOut === 1 ? 'it' : 'them'}, and ${were} not recorded on this machine. To replay ${leftOut === 1 ? 'it' : 'them'} too, pass --include-repository.`);
  }
  if (cannot.length > 0) {
    say(`${plural(cannot.length, 'call')} cannot be replayed and will not be sent:`);
    for (const { callId, reason } of cannot.slice(0, LISTED)) say(`  ${shown(callId)}  ${shown(reason)}`);
    if (cannot.length > LISTED) say(`  and ${cannot.length - LISTED} more`);
  }
}

/** Where a model's price came from, and for one from the project's file how it stands against the bundled price. */
function priceLabel(t: Estimate['perTarget'][number]): string {
  if (t.price?.source === 'demo') return 'made up for the demo';
  if (t.price?.source !== 'override') return `bundled price, ${t.price?.asOf}`;
  const check = t.priceCheck === 'unchecked' ? ', not checked' : t.priceCheck === 'lower' ? ', below the bundled price' : '';
  return `this project's depthchart/prices.json${check}, ${t.price.asOf}`;
}

/** What could make the run cost more than the estimate says: the worst case, a low project price, and counts a repository supplied. */
function printSpendNotes(say: Say, estimate: Estimate, cap: number): void {
  if (estimate.maxRequests > estimate.requests) {
    say(
      `At most ${plural(estimate.maxRequests, 'request')}, retries included: a request answered with a 429, 500, 502, 503 or 529, or whose connection fails before any of the request is written, is tried up to twice more while the cap of ${cap} allows.`,
    );
  } else if (estimate.requests > 0 && !estimate.overCap) {
    say(`At most ${plural(estimate.maxRequests, 'request')}, retries included: the cap of ${cap} leaves no room to try a failed request again.`);
  }
  for (const t of estimate.perTarget) {
    if (t.noOutputLimit > 0) {
      const sets = t.noOutputLimit === 1 ? 'sets' : 'set';
      say(`${nameOf(t.target)}: ${plural(t.noOutputLimit, 'call')} ${sets} no output limit, so the cost has no upper bound short of the model’s own maximum.`);
    } else if (t.upToUsd !== null) {
      say(`Up to ${usd(t.upToUsd)} on ${nameOf(t.target)} (${priceLabel(t)}) if every answer runs to its output limit (${t.maxOutputTokens} tokens in all).`);
    }
    if (t.priceWarning) say(shown(t.priceWarning));
  }
  // each note once: a note every model has is said plainly, one only some have names them
  const byNote = new Map<string, string[]>();
  for (const t of estimate.perTarget) {
    for (const note of [t.imageNote, t.documentNote, ...t.ceilingNotes]) {
      if (note) byNote.set(note, [...(byNote.get(note) ?? []), nameOf(t.target)]);
    }
  }
  for (const [note, names] of byNote) say(shown(names.length === estimate.perTarget.length ? note : `${listed(names)}: ${note}`));
  if (estimate.fromCases > 0) {
    const verb = estimate.fromCases === 1 ? 'comes' : 'come';
    say(`${plural(estimate.fromCases, 'call')} ${verb} from kept cases in depthchart/cases, which a repository can carry, not from recordings made on this machine.`);
  }
  if (estimate.fromRepository > 0) {
    const [verb, was] = estimate.fromRepository === 1 ? ['came', 'was'] : ['came', 'were'];
    say(
      `${plural(estimate.fromRepository, 'call')} ${verb} with the folder in .depthchart/recordings and ${was} not recorded on this machine; ` +
        'the estimate costs them as it costs kept cases.',
    );
  }
  if (estimate.fromCaseTurns > 0) {
    const [is, it] = estimate.fromCaseTurns === 1 ? ['is', 'it'] : ['are', 'them'];
    say(
      `${plural(estimate.fromCaseTurns, 'call')} recorded here ${is} written out from an earlier turn kept in depthchart/cases, which a repository can carry, so the most it can cost treats ${it} as a kept case.`,
    );
  }
  if (estimate.rebuilt > 0) {
    const [verb, them] = estimate.rebuilt === 1 ? ['continues', 'it'] : ['continue', 'them'];
    say(
      `${plural(estimate.rebuilt, 'call')} ${verb} a conversation kept at the provider: Depth Chart wrote ${them} out from earlier calls recorded in this folder, so what is sent is not the recorded request, byte for byte.`,
    );
  }
  if (estimate.undercounted > 0) {
    const [its, holds] = estimate.undercounted === 1 ? ['its', 'holds'] : ['their', 'hold'];
    say(`${plural(estimate.undercounted, 'call')} recorded fewer input tokens than ${its} request ${holds}; the estimate counts the request instead (marked ~).`);
  }
}

/**
 * Where each provider's requests will be sent, said before anything is: a key goes to the
 * address configured for its provider. Origin and path only; the rest can carry a key.
 */
function printDestinations(say: Say, opts: ReplayOptions, env: NodeJS.ProcessEnv, google: URL | null): void {
  const providers = new Set(opts.targets.map((target) => target.provider));
  for (const { provider, address, fallback, variable } of [
    { provider: 'openai', address: opts.openaiUpstream, fallback: DEFAULT_OPENAI_UPSTREAM, variable: 'OPENAI_BASE_URL' },
    { provider: 'anthropic', address: opts.anthropicUpstream, fallback: DEFAULT_ANTHROPIC_UPSTREAM, variable: 'ANTHROPIC_BASE_URL' },
  ] as const) {
    if (!providers.has(provider)) continue;
    const isDefault = address === fallback;
    // as the engine takes it: an Anthropic address ending in /v1 is the API's root
    const url = provider === 'anthropic' ? anthropicRoot(new URL(address)) : new URL(address);
    say(`${provider} requests go to ${shown(safeUpstream(url))} (${isDefault ? 'the default' : `--${provider}-upstream`})`);
    // the app's address is the run command's business; replay sends only where it is told
    if (isDefault && env[variable]?.trim()) say(`${variable} is set, but replay does not read it: to send there, pass --${provider}-upstream.`);
  }
  if (providers.has('google')) {
    // an address from code (the demo's fake) is not the flag's
    const flag = opts.googleUpstream !== null ? ' (--google-upstream)' : '';
    say(google ? `google requests go to ${shown(safeUpstream(google))}${flag}` : "google requests go to Google's own address");
  }
}

/** What only code can ask of a replay: the no-cost demo sends Google replays to the fake provider. --google-upstream wins. */
export interface ReplaySettings {
  googleUpstream?: string;
}

/**
 * The depth chart: the recorded model first, then each model replayed on. Each answer sent
 * is counted in exactly one column, so a row adds up to the answers sent. NOT MEASURED is
 * shown only when some answer could not be measured.
 */
function printChart(say: Say, view: RunView, starter: Provider | null): void {
  const cost = (perThousand: number | null, estimated: boolean) => (perThousand === null ? 'unknown' : `${estimated ? '~' : ''}${usd(perThousand)}`);
  const { baseline } = view;
  const unmeasured = view.targets.some((t) => t.notMeasured > 0);
  const columns: Array<{ name: string; count: (t: RunView['targets'][number]) => number }> = [
    { name: 'SAME', count: (t) => t.same },
    { name: 'DIFFERS', count: (t) => t.differs },
    { name: 'FLAGGED', count: (t) => t.flagged },
    ...(unmeasured ? [{ name: 'NOT MEASURED', count: (t: RunView['targets'][number]) => t.notMeasured }] : []),
    { name: 'FAILED', count: (t) => t.failed },
  ];
  // the recorded model's provider is named when a model replayed on has the same id, or the two rows would read alike
  const named = starter !== null && view.targets.some((t) => t.target.model === baseline.model);
  const recorded = [
    baseline.model === null ? '(recorded)' : `${named ? `${starter}:` : ''}${shown(baseline.model)} (recorded)`,
    cost(baseline.costPer1000, baseline.estimated),
    duration(baseline.medianMs),
    ...columns.map(() => '-'),
  ];
  const targets = view.targets.map((t) => [
    nameOf(t.target),
    cost(t.costPer1000, false),
    duration(t.medianMs),
    ...columns.map((column) => String(column.count(t))),
  ]);
  const header = ['MODEL', 'COST / 1K CALLS', 'MEDIAN TIME', ...columns.map((column) => column.name)];
  for (const line of table([header, recorded, ...targets], ['left', ...header.slice(1).map(() => 'right' as const)])) say(line);
  say('');
  if (unmeasured) say('NOT MEASURED: an answer came back, but how much it changed could not be measured; --json says why.');
  // only under a table that has one: an unknown cost carries no "~"
  if (baseline.estimated && baseline.costPer1000 !== null) say('~ rests on token counts Depth Chart estimated, where the provider reported none.');
  const fast = fastModeLine(baseline);
  if (fast) say(fast);
  const notReplayed = view.targets.reduce((total, t) => total + t.cannotReplay, 0);
  if (notReplayed > 0) say(`${plural(notReplayed, 'answer')} could not be replayed; --json says why.`);
}

/**
 * What to say under the chart when the recorded calls ran in fast mode, timed and priced as such,
 * while a replay drops `speed` and runs at standard speed; null when none did. The browser says
 * the same (ui/src/run.ts, fastModeNote).
 */
export function fastModeLine({ ok, fastMode, costPer1000 }: Pick<RunView['baseline'], 'ok' | 'fastMode' | 'costPer1000'>): string | null {
  if (fastMode === 0) return null;
  const count = (n: number) => n.toLocaleString('en-US');
  // a cost not known (no fast-mode price for the model, say) is not called a fast-mode price
  const priced = costPer1000 !== null;
  const then = `ran in fast mode${priced ? ', at fast-mode prices,' : ''} and a replay runs at standard speed, so`;
  if (fastMode < ok) return `${count(fastMode)} of ${count(ok)} recorded ${ok === 1 ? 'call' : 'calls'} ${then} ${priced ? 'the recorded times and costs do not' : 'the recorded times do not'} compare like for like.`;
  if (ok === 1) return `The recorded call ${then} ${priced ? 'its time and cost do not' : 'its time does not'} compare like for like.`;
  return `The recorded calls ${then} ${priced ? 'their times and costs do not' : 'their times do not'} compare like for like.`;
}

/** `depthchart replay <group> --on <provider:model>`: estimate, ask, run in this process, print the depth chart. */
export async function replayCommand(argv: string[], io: CliIo, cwd: string, settings: ReplaySettings = {}): Promise<number> {
  const opts = parseReplayArgs(argv, cwd);
  if (opts.help) {
    io.out(helpFor('replay'));
    return 0;
  }
  requireFolder(opts.dir);
  // with --json, stdout carries the run and nothing else
  const say: Say = (line) => (opts.json ? io.err(line) : io.out(line));

  // the environment only: a key is never typed into the command line, where the shell keeps it
  const keys = createKeys(io.env ?? process.env);
  // before anything else: an estimate the run cannot follow is only in the way
  const missing = PROVIDERS.filter((provider) => opts.targets.some((t) => t.provider === provider) && !keys.get(provider));
  if (missing.length > 0) {
    const problems = keys.problems();
    for (const provider of missing) {
      const problem = problems[provider];
      // a key that is set but cannot be used is not "unset": saying so would send the user looking in the wrong place
      io.err(problem ? `${ENV_NAMES[provider]} is set, but Depth Chart cannot use it: ${problem}.` : `Set ${ENV_NAMES[provider]} to replay on ${provider}.`);
    }
    return 1;
  }
  // a recording an older build wrote with a replay key quoted back in it is printed without the key
  const folder = await readFolder(opts.dir, { secrets: () => keys.values() });
  if (!folder) {
    io.err(nothingRecorded(opts.dir));
    return 1;
  }
  for (const problem of folder.problems) io.err(shown(problem));
  const groups = folder.grouper.groups();
  const group = findGroup(groups, opts.group);
  if (!group) return noSuchGroup(io, groups, opts.group);
  // nobody is asked, so a name typed loosely or cut short must not choose the prompt
  if (opts.yes && !namesExactly(group, opts.group)) {
    io.err(
      `With --yes, replay takes only a prompt's exact id or name, so that a script never replays another prompt. "${shown(opts.group)}" would mean "${shown(group.name)}" (${shown(group.id)}).`,
    );
    return 2;
  }
  for (const warning of upstreamWarnings(opts)) io.err(warning);
  // a folder `depthchart demo` made: its calls are a sample app's, recorded on fake models
  if (await hasMark(opts.dir)) io.err(DEMO_FOLDER_WARNING);
  const googleAddress = opts.googleUpstream ?? settings.googleUpstream;
  const google = googleAddress === undefined ? null : bareUpstream(new URL(googleAddress));

  const events = createEventHub();
  const engine = createEngine({
    dir: opts.dir,
    readCall: (id) => folder.store.readCall(id),
    grouper: folder.grouper,
    keys,
    // origin and path only, as the server holds them: a credential in the address must not reach a fetch, whose error would quote it
    // every Anthropic path sent starts with /v1, so an address given with it is taken as the root
    upstreams: { openai: bareUpstream(new URL(opts.openaiUpstream)), anthropic: anthropicRoot(bareUpstream(new URL(opts.anthropicUpstream))) },
    ...(google && { googleBaseUrl: google.href }),
    events,
  });

  // newest first
  const members = folder.grouper.callsIn(group.id).map((call) => call.id);
  // Which calls can be replayed, as the engine judges them. Only those are sent: --limit then
  // counts the newest n that can be, and the run's progress counts what the estimate counted.
  const options = { includeRepository: opts.includeRepository };
  const survey = await engine.estimate(group.id, members, opts.targets, opts.cap, options);
  const cannot = new Map(survey.cannotReplay.map((entry) => [entry.callId, entry]));
  const replayable = members.filter((id) => !cannot.has(id));
  const callIds = opts.limit === null ? replayable : replayable.slice(0, opts.limit);
  // the calls that cannot be replayed among those passed over to reach the chosen ones
  const reach = callIds.length === 0 ? members.length : members.indexOf(callIds[callIds.length - 1]) + 1;
  const passedOver = members.slice(0, reach).flatMap((callId) => (cannot.has(callId) ? [cannot.get(callId)!] : []));
  const estimate = callIds.length === 0 ? { ...survey, cannotReplay: [] } : await engine.estimate(group.id, callIds, opts.targets, opts.cap, options);
  printEstimate(say, group, callIds.length, { ...estimate, cannotReplay: [...passedOver, ...estimate.cannotReplay] }, opts.cap);
  printDestinations(say, opts, io.env ?? process.env, google);

  if (estimate.requests === 0) {
    io.err('None of these calls can be replayed, so there is nothing to send.');
    return 1;
  }
  if (estimate.overCap) {
    io.err(`The run would send ${estimate.requests} requests, more than the cap of ${opts.cap}.`);
    io.err(`Raise the cap with --cap (at most ${MAX_CAP}), or replay fewer calls with --limit.`);
    return 1;
  }
  if (!opts.yes) {
    const answer = await io.ask('Proceed? [y/N] ');
    if (answer === null) {
      // no answer at all, as when nothing is there to type one: not a "no" a script could take for done
      io.err('');
      io.err('Nothing was sent: nobody answered the question. To replay without being asked, pass --yes.');
      return 1;
    }
    const said = answer.trim().toLowerCase();
    if (said !== 'y' && said !== 'yes') {
      say('Nothing was sent.');
      return 0;
    }
  }

  // .depthchart ignores itself before answers are written into it
  await createStore(opts.dir).init();

  let printed = -1;
  let printedAt = 0;
  const progress = (event: RunEvent) => {
    if (event.status !== 'running' || event.done === 0 || event.done === printed) return;
    const step = Math.max(1, Math.ceil(event.total / PROGRESS_LINES));
    const now = Date.now();
    if (event.done !== event.total && event.done % step !== 0 && now - printedAt < PROGRESS_EVERY_MS) return;
    printed = event.done;
    printedAt = now;
    say(`  ${event.done} of ${plural(event.total, 'answer')}`);
  };
  const ended = new Map<string, RunFile['status']>();
  let wake = () => {};
  const unsubscribe = events.subscribe((event) => {
    if (event.type !== 'run') return;
    progress(event);
    if (event.status !== 'running') {
      ended.set(event.runId, event.status);
      wake();
    }
  });

  const signals = io.signals ?? process;
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    say('Stopping: cancelling the requests still going.');
    void engine.cancelAll();
  };
  // SIGHUP too: a replay whose terminal closes stops as on Ctrl+C, and its run says it was cancelled
  for (const signal of STOPPING) signals.on(signal, stop);
  let run: RunFile;
  try {
    try {
      run = await engine.start(estimate.confirm);
    } catch (err) {
      if (!(err instanceof RunRefusedError)) throw err;
      io.err(
        err.code === 'expired'
          ? 'The estimate is more than 10 minutes old, so nothing was sent. Run the command again.'
          : `Nothing was sent: ${shown(err.message)}`,
      );
      return 1;
    }
    // a signal that came before the run existed
    if (stopping) engine.cancel(run.id);
    say(`Started run ${run.id}.`);
    while (!ended.has(run.id)) {
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    for (const signal of STOPPING) signals.off(signal, stop);
    unsubscribe();
  }

  const runs = createRunStore(opts.dir);
  const file = await runs.readRun(run.id);
  if (!file) {
    io.err(`The run's file could not be read back from ${shown(runPath(opts.dir, run.id))}.`);
    return 1;
  }
  // one at a time: a run can name thousands of calls
  const calls: Recording[] = [];
  for (const id of file.callIds) {
    const stored = await folder.store.readCall(id);
    if (stored) calls.push(stored.recording);
  }
  // compared as the prompt's own choice says, as the app compares it
  const view = buildRunView(file, await runs.readResults(run.id), calls, await loadPriceOverrides(opts.dir), group.compare ?? null);

  const { counts } = file;
  if (file.status === 'cancelled') say(`The run was cancelled: ${counts.total - counts.cancelled} of ${plural(counts.total, 'answer')} were finished.`);
  if (file.status === 'failed') io.err('The run failed: its answers could not all be written.');
  if (opts.json) {
    io.out(safeJson(view));
    printFailures(say, view, counts);
  } else {
    say('');
    printChart(say, view, calls.find((rec) => rec.model === view.baseline.model)?.provider ?? null);
    printNotCarried(say, view);
    printFailures(say, view, counts);
    say(`Saved in ${shown(runPath(opts.dir, run.id))}`);
  }
  // a run in which nothing came back did not do what it was asked: a script must be able to tell
  const allFailed = counts.ok === 0 && counts.error > 0;
  return file.status === 'done' && !allFailed ? 0 : 1;
}

/**
 * Under the chart: what each model was not given as recorded, or was given in another form, by
 * Depth Chart or by the target's own library, with how many of its answers each note is on.
 */
function printNotCarried(say: Say, view: RunView): void {
  for (const t of view.targets) {
    const notes = new Map<string, number>();
    let answers = 0;
    for (const row of view.rows) {
      for (const result of row.results) {
        if (result.targetId !== t.target.id || result.status === 'cannot-replay') continue;
        answers += 1;
        for (const note of [...result.notCarriedOver, ...result.libraryWarnings.map((warning) => `the target’s library: ${warning}`)]) {
          notes.set(note, (notes.get(note) ?? 0) + 1);
        }
      }
    }
    if (notes.size === 0) continue;
    say(`Not carried over to ${nameOf(t.target)} as recorded:`);
    const all = [...notes];
    for (const [note, n] of all.slice(0, NOTES_LISTED)) say(`  ${shown(note)} (${n} of ${plural(answers, 'answer')})`);
    if (all.length > NOTES_LISTED) say(`  and ${all.length - NOTES_LISTED} more; --json lists them`);
  }
}

/** Under the chart: why answers failed on each model, the first reason each gave, and how many failed in all. */
function printFailures(say: Say, view: RunView, counts: RunFile['counts']): void {
  for (const t of view.targets) {
    if (!t.firstError) continue;
    const { reason, httpStatus, stopped } = t.firstError;
    const why = `${httpStatus === null ? '' : `${httpStatus} `}${shown(reason).replace(/[\s.]+$/, '')}`;
    say(`${nameOf(t.target)}: ${plural(t.failed, 'answer')} failed. First error: ${why}.${stopped ? ' Nothing more was sent to this model after it.' : ''}`);
  }
  if (counts.error === 0) return;
  const answered = counts.ok + counts.error;
  if (counts.ok > 0) say(`${counts.error} of ${plural(answered, 'answer')} failed.`);
  else say(answered === 1 ? 'The answer failed.' : `All ${answered} answers failed.`);
}
