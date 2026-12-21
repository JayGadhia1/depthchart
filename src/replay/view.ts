import { previewOf } from '../group/parts.js';
import type { Provider, Recording, Usage } from '../shared/types.js';
import { answerOf } from './answer.js';
import { changeBetween, COMPARE_MODES, modesFor, usualMode, type CompareMode } from './change.js';
import { ASKED_NOTHING, askedOf, costOf, priceFor, type Asked, type Price } from './prices.js';
import { replayAsks } from './sameFormat.js';
import type { Answer, ReplayResult, RunFile, Target } from './types.js';

/** A run as people read it: what it cost and how long it took per model, and each call's answers side by side. */
export interface RunView {
  run: RunFile;
  /**
   * The recorded calls. `calls` counts those still stored; `ok` those among them that
   * succeeded (status below 400), which alone give the model, the cost and the times, as the
   * board's starter counts them: a failed call has no usage to price, and its quick failure
   * is not a time to compare. `estimated` when any cost rests on a token count Depth Chart
   * estimated. `price` says where the price of `model` came from, and is null when it is unknown.
   */
  baseline: {
    model: string | null;
    /** The recorded model's provider, so that a replay on the same model (the starter "again") can be told from another; null with no model. */
    provider: Provider | null;
    calls: number;
    ok: number;
    costUsd: number | null;
    costPer1000: number | null;
    medianMs: number | null;
    p95Ms: number | null;
    estimated: boolean;
    price: { source: 'bundled' | 'override'; asOf: string } | null;
    /** How many of the successful calls ran in fast mode, which a replay never asks for: their times are not like a replay's. */
    fastMode: number;
  };
  /**
   * Each answer that was sent is in exactly one of `failed` (the request failed),
   * `notMeasured` (an answer came back but its change could not be measured), `flagged`
   * (at least one flag), `same` and `differs` (changed, nothing flagged). `ok` counts the
   * answers that came back; `cannotReplay` the calls never sent. `price` says where the
   * target's price came from, and is null when it is unknown.
   */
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
    price: { source: 'bundled' | 'override'; asOf: string } | null;
    /**
     * Why answers failed on this model: the first failure in the run's order of calls that was
     * sent, with the provider's status (null when there was none, as for a dropped connection).
     * `stopped`: it answered 401 or 403, and the run sent nothing more to this model after it.
     * Null when no answer failed.
     */
    firstError: { reason: string; httpStatus: number | null; stopped: boolean } | null;
    /** Of the answers that differ (not flagged), the median change score, 0 to 1; null when none differs. */
    medianChange: number | null;
    /** The lowest and highest change score of those answers; null when none differs. */
    changeRange: { low: number; high: number } | null;
  }>;
  /** What the answers are compared on, and what each choice would give (CompareInfo in src/shared/types.ts). */
  compare: {
    chosen: CompareMode | null;
    mode: CompareMode;
    choices: Array<{ mode: CompareMode; available: boolean; same: number; total: number }>;
  };
  /** Rows with a flagged answer first, then the biggest change first. */
  rows: Array<{
    callId: string;
    /** Empty, like `recordedAt`, when the recorded call is no longer stored. */
    preview: string;
    recordedAt: string;
    baseline: Answer | null;
    results: Array<{
      targetId: string;
      status: ReplayResult['status'];
      reason?: string;
      answer: Answer | null;
      change: ReplayResult['change'];
      costUsd: number | null;
      /** The cost rests on token counts that were estimated, where the provider reported none. */
      estimated: boolean;
      totalMs: number;
      notCarriedOver: string[];
      /** What the target's library changed; empty for same-format answers and for older result files. */
      libraryWarnings: string[];
    }>;
  }>;
}

/** A hand-edited case could hold any number; a count is never negative. */
const tokens = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);

/** The cost of one call or answer, as the run view works it out; null when its usage or the price is unknown. */
export const cost = (usage: Usage | null, price: Price | null, asked?: Asked) =>
  usage ? costOf({ ...usage, inputTokens: tokens(usage.inputTokens), outputTokens: tokens(usage.outputTokens) }, price, asked) : null;

/** Null as soon as one part is unknown, and when there is nothing to add up. */
export function total(costs: Array<number | null>): number | null {
  if (costs.length === 0 || costs.some((c) => c === null)) return null;
  return (costs as number[]).reduce((sum, c) => sum + c, 0);
}

export const per1000 = (costUsd: number | null, answers: number) => (costUsd === null || answers === 0 ? null : (costUsd / answers) * 1000);

/** The middle value, or the mean of the middle two; and the 95th percentile by nearest rank. */
export function times(values: number[]): { medianMs: number | null; p95Ms: number | null } {
  if (values.length === 0) return { medianMs: null, p95Ms: null };
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return {
    medianMs: sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
    p95Ms: sorted[Math.ceil(0.95 * sorted.length) - 1],
  };
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/**
 * Whether a recorded call ran in fast mode: as the provider's usage says, or, where it does not
 * say, as the request asked (`speed: "fast"`). A replay drops `speed`, so it runs at standard speed.
 */
function ranInFastMode(rec: Recording): boolean {
  const reported = isObject(rec.usage?.raw) ? rec.usage.raw.speed : undefined;
  if (typeof reported === 'string') return reported === 'fast';
  return isObject(rec.request.body) && rec.request.body.speed === 'fast';
}

/** A view must open even for a recording it cannot read. */
function attempt<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

type Bucket = 'failed' | 'notMeasured' | 'flagged' | 'same' | 'differs';

/** The one bucket an answer that was sent is counted in, by its change; null for a call that was never sent. */
function bucketOf(r: ReplayResult, change: ReplayResult['change']): Bucket | null {
  if (r.status === 'cannot-replay') return null;
  if (r.status === 'error') return 'failed';
  if (change === null) return 'notMeasured';
  if (change.flags.length > 0) return 'flagged';
  return change.score === 0 ? 'same' : 'differs';
}

const hasTools = (answer: Answer | null) => (answer?.toolCalls.length ?? 0) > 0;

/**
 * Whether comparing on `mode` gives what the usual rule gave when the answer came back, so the
 * stored change stands and nothing is worked out again: tool calls where either side has some;
 * otherwise JSON fields, and the whole answer too where the recorded text is not JSON.
 */
function asUsual(mode: CompareMode, baseline: Answer, replayed: Answer | null): boolean {
  const tools = hasTools(baseline) || hasTools(replayed);
  if (mode === 'tools') return tools;
  if (mode === 'json') return !tools;
  if (mode === 'whole') return !tools && usualMode([baseline]) === 'whole';
  return false;
}

/** The middle value of sorted numbers, or the mean of the middle two. */
const middle = (sorted: number[]) => {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/**
 * `calls` are the run's recorded calls that are still stored; `overrides` the user's
 * own prices. Costs are worked out here, from usage and the prices in force now,
 * so each cost matches the price it is shown with. `compare` is what the prompt's answers
 * are compared on (null for the usual rule): each answer's change is worked out again from
 * its recorded and replayed answers under it, so a new choice sends nothing. An answer whose
 * recording is gone, or was not measured, keeps the change stored with it.
 */
export function buildRunView(
  run: RunFile,
  results: ReplayResult[],
  calls: Recording[],
  overrides: Record<string, Price>,
  compare: CompareMode | null = null,
): RunView {
  const recorded = new Map(calls.map((rec) => [rec.id, rec]));
  // each recorded answer read once: every mode below compares with it
  const baselines = new Map<string, Answer | null>();
  const baselineOf = (callId: string): Answer | null => {
    if (!baselines.has(callId)) {
      const rec = recorded.get(callId);
      baselines.set(callId, (rec && attempt(() => answerOf(rec.kind, rec.response.body))) ?? null);
    }
    return baselines.get(callId)!;
  };
  /** An answer's change when compared on `mode`; the stored one for the usual rule, and where it cannot be worked out again. */
  const changeUnder = (r: ReplayResult, mode: CompareMode | null): ReplayResult['change'] => {
    if (mode === null || r.status !== 'ok' || r.change === null) return r.change;
    const baseline = baselineOf(r.callId);
    if (baseline === null || asUsual(mode, baseline, r.answer)) return r.change;
    return changeBetween(baseline, r.answer, mode);
  };
  const changes = new Map<ReplayResult, ReplayResult['change']>();
  const changeOf = (r: ReplayResult) => {
    if (!changes.has(r)) changes.set(r, changeUnder(r, compare));
    return changes.get(r)!;
  };
  const flagged = (r: ReplayResult) => r.status === 'ok' && (changeOf(r)?.flags.length ?? 0) > 0;
  const stored = run.callIds.flatMap((id) => recorded.get(id) ?? []);
  const inRun = stored.filter((rec) => rec.response.status < 400);
  const targetIds = new Set(run.targets.map((t) => t.id));
  const byCall = new Map<string, Map<string, ReplayResult>>();
  for (const r of results) {
    if (!targetIds.has(r.target.id)) continue;
    const row = byCall.get(r.callId) ?? new Map<string, ReplayResult>();
    row.set(r.target.id, r);
    byCall.set(r.callId, row);
  }
  const prices = new Map(run.targets.map((t) => [t.id, priceFor(t.provider, t.model, overrides)]));
  // what the request sent asked for, as the recording shows; a recording no longer stored shows nothing
  const answerCost = (r: ReplayResult) => {
    if (r.status !== 'ok') return null;
    const rec = recorded.get(r.callId);
    return cost(r.usage, prices.get(r.target.id) ?? null, rec ? replayAsks(rec, r.target) : ASKED_NOTHING);
  };

  const models = new Map<string, number>();
  for (const rec of inRun) if (rec.model !== null) models.set(rec.model, (models.get(rec.model) ?? 0) + 1);
  let model: string | null = null;
  for (const [name, count] of models) if (model === null || count > models.get(model)!) model = name;
  const baselineCost = total(
    inRun.map((rec) => (rec.model === null ? null : cost(rec.usage, priceFor(rec.provider, rec.model, overrides), askedOf(rec, rec.request.body)))),
  );
  const modelPrice = model === null ? null : priceFor(inRun.find((rec) => rec.model === model)!.provider, model, overrides);

  const targets = run.targets.map((target) => {
    const mine = run.callIds.flatMap((id) => byCall.get(id)?.get(target.id) ?? []);
    const ok = mine.filter((r) => r.status === 'ok');
    const counts: Record<Bucket, number> = { same: 0, differs: 0, flagged: 0, notMeasured: 0, failed: 0 };
    const differing: number[] = [];
    for (const r of mine) {
      const change = changeOf(r);
      const bucket = bucketOf(r, change);
      if (bucket) counts[bucket] += 1;
      if (bucket === 'differs') differing.push(change!.score);
    }
    differing.sort((a, b) => a - b);
    const costUsd = total(ok.map(answerCost));
    const price = prices.get(target.id) ?? null;
    const stop = run.stopped?.find((s) => s.targetId === target.id);
    // an answer never sent says why it was not; the provider's own words are in the one that was
    const first = mine.find((r) => r.status === 'error' && r.attempts !== 0);
    const firstError = stop
      ? { reason: stop.reason, httpStatus: stop.httpStatus, stopped: true }
      : first
        ? { reason: first.reason ?? 'the request failed', httpStatus: first.httpStatus ?? null, stopped: false }
        : null;
    return {
      target,
      ok: ok.length,
      ...counts,
      cannotReplay: mine.filter((r) => r.status === 'cannot-replay').length,
      costUsd,
      costPer1000: per1000(costUsd, ok.length),
      ...times(ok.map((r) => r.timing.totalMs)),
      estimated: ok.some((r) => r.usage?.estimated === true),
      price: price ? { source: price.source, asOf: price.asOf } : null,
      firstError,
      medianChange: differing.length === 0 ? null : middle(differing),
      changeRange: differing.length === 0 ? null : { low: differing[0], high: differing[differing.length - 1] },
    };
  });

  // what each choice would give, over every answer the run kept for its own models
  const inRunIds = new Set(run.callIds);
  const kept = results.filter((r) => targetIds.has(r.target.id) && inRunIds.has(r.callId) && r.status !== 'cannot-replay');
  const seen = [...new Set(kept.map((r) => r.callId))].flatMap((id) => baselineOf(id) ?? []);
  const available = modesFor([...seen, ...kept.flatMap((r) => r.answer ?? [])]);
  const choices = COMPARE_MODES.map((mode) => ({
    mode,
    available: available[mode],
    same: kept.filter((r) => bucketOf(r, mode === compare ? changeOf(r) : changeUnder(r, mode)) === 'same').length,
    total: kept.length,
  }));

  const rows = run.callIds.map((callId) => {
    const rec = recorded.get(callId);
    const mine = run.targets.flatMap((t) => byCall.get(callId)?.get(t.id) ?? []);
    return {
      row: {
        callId,
        preview: (rec && attempt(() => previewOf(rec))) ?? '',
        recordedAt: rec?.recordedAt ?? '',
        baseline: baselineOf(callId),
        results: mine.map((r) => ({
          targetId: r.target.id,
          status: r.status,
          ...(r.reason !== undefined && { reason: r.reason }),
          answer: r.answer,
          change: changeOf(r),
          costUsd: answerCost(r),
          estimated: r.status === 'ok' && r.usage?.estimated === true,
          totalMs: r.timing.totalMs,
          notCarriedOver: r.notCarriedOver,
          libraryWarnings: r.libraryWarnings ?? [],
        })),
      },
      flagged: mine.some(flagged),
      score: Math.max(-1, ...mine.map((r) => changeOf(r)?.score ?? -1)),
    };
  });
  // a stable sort: equal rows keep the run's order
  rows.sort((a, b) => Number(b.flagged) - Number(a.flagged) || b.score - a.score);

  return {
    run,
    baseline: {
      model,
      provider: model === null ? null : inRun.find((rec) => rec.model === model)!.provider,
      calls: stored.length,
      ok: inRun.length,
      costUsd: baselineCost,
      costPer1000: per1000(baselineCost, inRun.length),
      ...times(inRun.map((rec) => rec.timing.totalMs)),
      estimated: inRun.some((rec) => rec.usage?.estimated === true),
      price: modelPrice ? { source: modelPrice.source, asOf: modelPrice.asOf } : null,
      fastMode: inRun.filter(ranInFastMode).length,
    },
    targets,
    compare: { chosen: compare, mode: compare ?? usualMode(seen), choices },
    rows: rows.map(({ row }) => row),
  };
}
