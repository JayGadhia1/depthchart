import { createHash } from 'node:crypto';
import type { Grouper } from '../group/grouper.js';
import { answerOf } from '../replay/answer.js';
import { COMPARE_MODES, modesFor, usualMode, type CompareMode } from '../replay/change.js';
import { askedOf, loadPriceOverrides, priceFor, type Price } from '../replay/prices.js';
import type { RunStore } from '../replay/runs.js';
import type { RunFile } from '../replay/types.js';
import { buildRunView, cost, per1000, times, total, type RunView } from '../replay/view.js';
import type { Answer, BoardRow, BoardStarter, BoardString, CallSummary, CompareInfo, EndpointKind, GroupSummary, Provider, Recording } from '../shared/types.js';

/** Runs whose figures are held at once. An entry is a few numbers per model, so this is far from a memory concern. */
export const MAX_CACHED_RUNS = 5000;
/** Prompts worked out between two turns of the event loop. */
const YIELD_EVERY = 500;
/** The newest recorded answers of a prompt that name what its usual rule compares. */
const USUAL_FROM = 50;
/** Prompts whose compare choices are held at once: the Models tab asks again after every recorded call. */
const MAX_COMPARED = 200;

/** A recorded body that cannot be read names nothing. */
function attempt<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

type Figures = RunView['targets'];

interface Held {
  /** A digest of the run file and the prices the figures were worked out with: a change to either makes them stale. */
  key: string;
  /** The groups the run is filed under: the one it was made on, and the one that holds it now. */
  groups: string[];
  targets: Figures;
}

/** Each finished run's per-model figures, as the run view works them out. A finished run does not change, so they are kept. */
export class RunSummaries {
  private readonly held = new Map<string, Held & { request: number }>();
  private request = 0;

  constructor(private readonly max = MAX_CACHED_RUNS) {}

  get size(): number {
    return this.held.size;
  }

  /** A new request begins: the entries it uses are the last to be given up. */
  begin(): void {
    this.request += 1;
  }

  /** The figures for a run, if they were worked out for this key. */
  get(runId: string, key: string): Figures | undefined {
    const entry = this.held.get(runId);
    if (!entry || entry.key !== key) return undefined;
    entry.request = this.request;
    return entry.targets;
  }

  /**
   * Holds a run's figures. When full, an entry the current request has not used is given
   * up; when the request uses them all, nothing is pushed out. A request that walks more
   * runs than fit would otherwise push out, in turn, every entry the next one needs.
   */
  set(runId: string, entry: Held): void {
    if (!this.held.has(runId) && this.held.size >= this.max) {
      let unused: string | undefined;
      for (const [id, held] of this.held) {
        if (held.request !== this.request) {
          unused = id;
          break;
        }
      }
      if (unused === undefined) return;
      this.held.delete(unused);
    }
    this.held.set(runId, { ...entry, request: this.request });
  }

  forgetGroup(groupId: string): void {
    for (const [runId, entry] of this.held) if (entry.groups.includes(groupId)) this.held.delete(runId);
  }

  forgetRun(runId: string): void {
    this.held.delete(runId);
  }
}

const providerOf = (kind: EndpointKind): Provider => (kind === 'anthropic.messages' ? 'anthropic' : 'openai');
/** In ms; NaN when the text is not a date. */
const timeOf = (iso: string | undefined) => (iso === undefined ? Number.NaN : Date.parse(iso));
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The model the app uses for a prompt today, from the calls the server holds in memory:
 * the model most of its calls named, whether or not they succeeded (a tie goes to the one
 * used most recently), so that a switch to a model whose calls fail still shows. Its cost
 * per 1,000 calls and its median time come from that model's successful calls, worked out
 * as the run view works out the recorded calls' cost; each is null when there are none, and
 * the cost is null too when the price or a call's token counts are unknown.
 */
export function starterOf(calls: CallSummary[], overrides: Record<string, Price>): BoardStarter | null {
  const byModel = new Map<string, { calls: CallSummary[]; last: number }>();
  for (const call of calls) {
    if (call.model === null) continue;
    const entry = byModel.get(call.model) ?? { calls: [], last: -Infinity };
    entry.calls.push(call);
    const at = timeOf(call.recordedAt);
    if (at > entry.last) entry.last = at;
    byModel.set(call.model, entry);
  }
  let model: string | null = null;
  for (const [name, entry] of byModel) {
    const best = model === null ? undefined : byModel.get(model)!;
    if (!best || entry.calls.length > best.calls.length || (entry.calls.length === best.calls.length && entry.last > best.last)) model = name;
  }
  if (model === null) return null;

  const all = byModel.get(model)!.calls;
  const succeeded = all.filter((call) => call.status < 400);
  const provider = providerOf(all[0].kind);
  const price = priceFor(provider, model, overrides);
  return {
    provider,
    model,
    otherModels: byModel.size - 1,
    // total() of nothing is null: no successful call, no cost
    costPer1k: per1000(total(succeeded.map((call) => cost(call.usage, price, askedOf({ provider, model }, call.askedFor)))), succeeded.length),
    costEstimated: succeeded.some((call) => call.usage?.estimated === true),
    medianMs: times(succeeded.map((call) => call.totalMs)).medianMs,
  };
}

/**
 * Closest first: the most answers the same, then the fewest flagged or failed, then the
 * smallest share of words changed in the answers that differ (none differing is the smallest),
 * then by model id.
 */
export const byClosest = (a: BoardString, b: BoardString): number =>
  b.same - a.same ||
  a.flagged + a.failed - (b.flagged + b.failed) ||
  (a.medianChange ?? 0) - (b.medianChange ?? 0) ||
  compare(a.target.model, b.target.model) ||
  compare(a.target.provider, b.target.provider);

/** A run on the board: finished, with an end time that reads as a date. */
type Finished = RunFile & { finishedAt: string };

/** The starter's own model, replayed: the same provider and model id. */
const isAgain = (target: { provider: string; model: string }, starter: BoardStarter | null) =>
  starter !== null && target.provider === starter.provider && target.model === starter.model;

function stringOf(run: Finished, t: Figures[number], starter: BoardStarter | null): BoardString {
  return {
    target: { provider: t.target.provider, model: t.target.model },
    runId: run.id,
    finishedAt: run.finishedAt,
    total: t.same + t.differs + t.flagged + t.failed + t.notMeasured,
    same: t.same,
    differs: t.differs,
    flagged: t.flagged,
    failed: t.failed,
    notMeasured: t.notMeasured,
    costPer1k: t.costPer1000,
    costEstimated: t.estimated,
    medianMs: t.medianMs,
    again: isAgain(t.target, starter),
    medianChange: t.medianChange,
    changeRange: t.changeRange,
  };
}

/** The starter's own replay first, as the line the others are read against; then the others, closest first. */
const boardOrder = (a: BoardString, b: BoardString) => Number(b.again) - Number(a.again) || byClosest(a, b);

/** Latest end first; runs ending at the same moment, the later id first. */
const latestFirst = (a: Finished, b: Finished) => timeOf(b.finishedAt) - timeOf(a.finishedAt) || compare(b.id, a.id);

export interface Board {
  /** One row per prompt, in the order of the groups list. */
  rows(): Promise<BoardRow[]>;
  /**
   * What a prompt compares, and what each choice would give over each model's latest run on it,
   * worked out from the stored answers: nothing is sent. Undefined for a prompt with no calls.
   */
  compare(groupId: string): Promise<CompareInfo | undefined>;
  /** Drops what is held about a prompt's runs: its calls were deleted, merged or moved. */
  forgetGroup(groupId: string): void;
  /** Drops what is held about a run: calls were taken out of it, or it was removed. */
  forgetRun(runId: string): void;
}

export function createBoard(deps: {
  /** The project folder, for depthchart/prices.json. */
  dir: string;
  /** The prices to use: the project's depthchart/prices.json unless replaced (the demo's own). */
  prices?: () => Promise<Record<string, Price>>;
  grouper: Pick<Grouper, 'groups' | 'callsIn'> & Partial<Pick<Grouper, 'awaitingTrust'>>;
  runs: Pick<RunStore, 'listRuns' | 'readResults'>;
  /** A stored call, for a prompt compared on a choice of its own: its answers are compared again with the recorded one. */
  readCall?: (id: string) => Promise<Recording | null>;
  maxRuns?: number;
}): Board {
  const held = new RunSummaries(deps.maxRuns);
  const pricesNow = deps.prices ?? (() => loadPriceOverrides(deps.dir));
  /**
   * Each prompt's compare choices, under a key of everything they are worked out from: the
   * choice, the prices, the latest run of each model (as listed) and the newest calls. Stored
   * answers do not change, so a prompt whose runs and calls did not change is not read again.
   */
  const compared = new Map<string, { key: string; info: CompareInfo }>();

  /** The run's recorded calls that are still stored, one at a time: a run can name thousands. */
  async function recordingsOf(run: RunFile): Promise<Recording[]> {
    const out: Recording[] = [];
    if (!deps.readCall) return out;
    for (const id of run.callIds) {
      const rec = await deps.readCall(id).catch(() => null);
      if (rec) out.push(rec);
    }
    return out;
  }

  /**
   * A run's per-model figures, as the run view works them out. On the usual rule they come from
   * the run's own files and the prices alone, and no recording is read. On a prompt's own choice
   * (`mode`), each answer is compared again with its recorded answer, so the recordings are read.
   */
  async function figures(run: Finished, groups: string[], prices: string, overrides: Record<string, Price>, mode: CompareMode | null): Promise<Figures> {
    // the run file as listed, not only its id: a hand edit to a finished run.json changes the figures
    const key = createHash('sha256').update(JSON.stringify(run)).update('\n').update(prices).update('\n').update(mode ?? '').digest('hex');
    const kept = held.get(run.id, key);
    if (kept) return kept;
    const calls = mode === null ? [] : await recordingsOf(run);
    const { targets } = buildRunView(run, await deps.runs.readResults(run.id), calls, overrides, mode);
    held.set(run.id, { key, groups, targets });
    return targets;
  }

  /**
   * The finished runs on the board, under the group that holds each one's prompt now, and the
   * calls of those whose prompt holds no calls now: after an upgrade, one that waits for its calls,
   * which came with the folder as far as this version can tell, to be trusted.
   */
  async function finishedRuns(): Promise<{ finished: Map<string, Finished[]>; waiting: Set<string> }> {
    // A run is filed under the group that holds its prompt now, so runs made on a group
    // since merged into another show on the surviving row. callsIn follows merges.
    const holder = new Map<string, string | undefined>();
    const holderOf = (groupId: string) => {
      if (!holder.has(groupId)) holder.set(groupId, deps.grouper.callsIn(groupId)[0]?.groupId);
      return holder.get(groupId);
    };
    // running, cancelled and failed runs are not on the board, nor is a run whose end is not a date
    const finished = new Map<string, Finished[]>();
    const waiting = new Set<string>();
    for (const run of await deps.runs.listRuns()) {
      if (run.status !== 'done' || Number.isNaN(timeOf(run.finishedAt))) continue;
      const groupId = holderOf(run.groupId);
      if (groupId === undefined) {
        if (deps.grouper.awaitingTrust?.(run.groupId)) for (const id of run.callIds) waiting.add(id);
        continue;
      }
      const list = finished.get(groupId);
      if (list) list.push(run as Finished);
      else finished.set(groupId, [run as Finished]);
    }
    return { finished, waiting };
  }

  /** Each model tried on a prompt, with its latest run that sent it something: a string of nothing says nothing. */
  async function latestOf(group: GroupSummary, runs: Finished[], prices: string, overrides: Record<string, Price>) {
    // each model's runs on this prompt, latest first
    const byModel = new Map<string, Finished[]>();
    for (const run of runs) {
      for (const target of run.targets) {
        const list = byModel.get(target.id);
        if (list) list.push(run);
        else byModel.set(target.id, [run]);
      }
    }
    const mode = group.compare ?? null;
    const latest: Array<{ targetId: string; run: Finished; figure: Figures[number] }> = [];
    for (const [targetId, list] of byModel) {
      for (const run of list.sort(latestFirst)) {
        const figure = (await figures(run, [run.groupId, group.id], prices, overrides, mode)).find((t) => t.target.id === targetId);
        if (figure && figure.same + figure.differs + figure.flagged + figure.failed + figure.notMeasured > 0) {
          latest.push({ targetId, run, figure });
          break;
        }
      }
    }
    return latest;
  }

  return {
    async rows() {
      held.begin();
      const overrides = await pricesNow();
      const prices = JSON.stringify(overrides);
      const { finished, waiting } = await finishedRuns();

      const rows: BoardRow[] = [];
      for (const [i, group] of deps.grouper.groups().entries()) {
        // the board is worked out on the proxy's thread: let the app's calls through now and then
        if (i > 0 && i % YIELD_EVERY === 0) await new Promise((resolve) => setImmediate(resolve));
        if (group.calls === 0) continue;
        const starter = starterOf(deps.grouper.callsIn(group.id), overrides);
        const latest = await latestOf(group, finished.get(group.id) ?? [], prices, overrides);
        // its calls were replayed, in a run that comes back to this machine's prompt once they are trusted
        const replayedBeforeTrust = latest.length === 0 && group.fromRepository === true && deps.grouper.callsIn(group.id).some((call) => waiting.has(call.id));
        rows.push({
          groupId: group.id,
          name: group.name,
          calls: group.calls,
          kept: group.kept,
          lastSeen: group.lastSeen,
          starter,
          strings: latest.map(({ run, figure }) => stringOf(run, figure, starter)).sort(boardOrder),
          ...(replayedBeforeTrust && { replayedBeforeTrust: true as const }),
        });
      }
      return rows;
    },

    async compare(groupId) {
      held.begin();
      const group = deps.grouper.groups().find((g) => g.id === groupId);
      if (!group || group.calls === 0) return undefined;
      const overrides = await pricesNow();
      const prices = JSON.stringify(overrides);
      const chosen = group.compare ?? null;
      const latest = await latestOf(group, (await finishedRuns()).finished.get(group.id) ?? [], prices, overrides);
      const newest = deps.grouper.callsIn(group.id).slice(0, USUAL_FROM);
      const key = createHash('sha256')
        .update(JSON.stringify([chosen, prices, latest.map(({ targetId, run }) => [targetId, run]), newest.map((call) => call.id)]))
        .digest('hex');
      const kept = compared.get(groupId);
      if (kept?.key === key) return kept.info;

      // what the usual rule compares, named after the newest recorded answers
      const recorded: Answer[] = [];
      for (const call of newest) {
        const rec = deps.readCall ? await deps.readCall(call.id).catch(() => null) : null;
        const answer = rec && attempt(() => answerOf(rec.kind, rec.response.body));
        if (answer) recorded.push(answer);
      }
      const available = modesFor(recorded);
      const choices = COMPARE_MODES.map((mode) => ({ mode, available: available[mode], same: 0, total: 0 }));
      // each model's own answers from its latest run: the run view, for that model alone, counts each choice
      const read = new Map<string, { calls: Recording[]; results: Awaited<ReturnType<RunStore['readResults']>> }>();
      for (const { targetId, run } of latest) {
        if (!read.has(run.id)) read.set(run.id, { calls: await recordingsOf(run), results: await deps.runs.readResults(run.id) });
        const { calls, results } = read.get(run.id)!;
        const alone = { ...run, targets: run.targets.filter((t) => t.id === targetId) };
        buildRunView(alone, results, calls, overrides, chosen).compare.choices.forEach((choice, i) => {
          choices[i].same += choice.same;
          choices[i].total += choice.total;
          choices[i].available ||= choice.available;
        });
      }
      const info: CompareInfo = { chosen, mode: chosen ?? usualMode(recorded), choices };
      compared.delete(groupId);
      compared.set(groupId, { key, info });
      if (compared.size > MAX_COMPARED) compared.delete(compared.keys().next().value!);
      return info;
    },

    forgetGroup(groupId) {
      held.forgetGroup(groupId);
      compared.delete(groupId);
    },

    forgetRun(runId) {
      held.forgetRun(runId);
      compared.clear();
    },
  };
}
