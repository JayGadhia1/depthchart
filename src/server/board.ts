import { createHash } from 'node:crypto';
import type { Grouper } from '../group/grouper.js';
import { askedOf, loadPriceOverrides, priceFor, type Price } from '../replay/prices.js';
import type { RunStore } from '../replay/runs.js';
import type { RunFile } from '../replay/types.js';
import { buildRunView, cost, per1000, times, total, type RunView } from '../replay/view.js';
import type { BoardRow, BoardStarter, BoardString, CallSummary, EndpointKind, Provider } from '../shared/types.js';

/** Runs whose figures are held at once. An entry is a few numbers per model, so this is far from a memory concern. */
export const MAX_CACHED_RUNS = 5000;
/** Prompts worked out between two turns of the event loop. */
const YIELD_EVERY = 500;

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

/** Closest first: the most answers the same, then the fewest flagged or failed, then by model id. */
export const byClosest = (a: BoardString, b: BoardString): number =>
  b.same - a.same ||
  a.flagged + a.failed - (b.flagged + b.failed) ||
  compare(a.target.model, b.target.model) ||
  compare(a.target.provider, b.target.provider);

/** A run on the board: finished, with an end time that reads as a date. */
type Finished = RunFile & { finishedAt: string };

function stringOf(run: Finished, t: Figures[number]): BoardString {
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
  };
}

/** Latest end first; runs ending at the same moment, the later id first. */
const latestFirst = (a: Finished, b: Finished) => timeOf(b.finishedAt) - timeOf(a.finishedAt) || compare(b.id, a.id);

export interface Board {
  /** One row per prompt, in the order of the groups list. */
  rows(): Promise<BoardRow[]>;
  /** Drops what is held about a prompt's runs: its calls were deleted, merged or moved. */
  forgetGroup(groupId: string): void;
  /** Drops what is held about a run: calls were taken out of it, or it was removed. */
  forgetRun(runId: string): void;
}

export function createBoard(deps: {
  /** The project folder, for depthchart/prices.json. */
  dir: string;
  grouper: Pick<Grouper, 'groups' | 'callsIn'>;
  runs: Pick<RunStore, 'listRuns' | 'readResults'>;
  maxRuns?: number;
}): Board {
  const held = new RunSummaries(deps.maxRuns);

  /** A run's per-model figures, as the run view works them out. */
  async function figures(run: Finished, groups: string[], prices: string, overrides: Record<string, Price>): Promise<Figures> {
    // the run file as listed, not only its id: a hand edit to a finished run.json changes the figures
    const key = createHash('sha256').update(JSON.stringify(run)).update('\n').update(prices).digest('hex');
    const kept = held.get(run.id, key);
    if (kept) return kept;
    // The per-model figures come from the run's own files and the prices alone, never from
    // the recordings, so none is read: the run view's baseline and rows are not used here.
    const { targets } = buildRunView(run, await deps.runs.readResults(run.id), [], overrides);
    held.set(run.id, { key, groups, targets });
    return targets;
  }

  return {
    async rows() {
      held.begin();
      const overrides = await loadPriceOverrides(deps.dir);
      const prices = JSON.stringify(overrides);

      // A run is filed under the group that holds its prompt now, so runs made on a group
      // since merged into another show on the surviving row. callsIn follows merges.
      const holder = new Map<string, string | undefined>();
      const holderOf = (groupId: string) => {
        if (!holder.has(groupId)) holder.set(groupId, deps.grouper.callsIn(groupId)[0]?.groupId);
        return holder.get(groupId);
      };
      // running, cancelled and failed runs are not on the board, nor is a run whose end is not a date
      const finished = new Map<string, Finished[]>();
      for (const run of await deps.runs.listRuns()) {
        if (run.status !== 'done' || Number.isNaN(timeOf(run.finishedAt))) continue;
        const groupId = holderOf(run.groupId);
        if (groupId === undefined) continue;
        const list = finished.get(groupId);
        if (list) list.push(run as Finished);
        else finished.set(groupId, [run as Finished]);
      }

      const rows: BoardRow[] = [];
      for (const [i, group] of deps.grouper.groups().entries()) {
        // the board is worked out on the proxy's thread: let the app's calls through now and then
        if (i > 0 && i % YIELD_EVERY === 0) await new Promise((resolve) => setImmediate(resolve));
        if (group.calls === 0) continue;
        // each model's runs on this prompt, latest first
        const byModel = new Map<string, Finished[]>();
        for (const run of finished.get(group.id) ?? []) {
          for (const target of run.targets) {
            const list = byModel.get(target.id);
            if (list) list.push(run);
            else byModel.set(target.id, [run]);
          }
        }
        const strings: BoardString[] = [];
        for (const [targetId, runs] of byModel) {
          // the latest run that sent this model something: a string of nothing says nothing
          for (const run of runs.sort(latestFirst)) {
            const figure = (await figures(run, [run.groupId, group.id], prices, overrides)).find((t) => t.target.id === targetId);
            const string = figure && stringOf(run, figure);
            if (string && string.total > 0) {
              strings.push(string);
              break;
            }
          }
        }
        rows.push({
          groupId: group.id,
          name: group.name,
          calls: group.calls,
          kept: group.kept,
          lastSeen: group.lastSeen,
          starter: starterOf(deps.grouper.callsIn(group.id), overrides),
          strings: strings.sort(byClosest),
        });
      }
      return rows;
    },

    forgetGroup(groupId) {
      held.forgetGroup(groupId);
    },

    forgetRun(runId) {
      held.forgetRun(runId);
    },
  };
}
