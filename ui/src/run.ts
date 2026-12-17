import type { Answer, RunEvent, RunFile, RunView } from '../../src/shared/types.js';
import { flagLabel, formatCount, formatSeconds, formatUsd, plural, priceNote, providerLabel, sharedIds } from './format.js';

export type RunRow = RunView['rows'][number];
export type RowResult = RunRow['results'][number];
export type RunStatus = RunFile['status'];

/** How a verdict is drawn: each of these has its own glyph and colour (components/Verdict.tsx). */
export type Tone = 'neutral' | 'same' | 'differs' | 'flagged' | 'failed';

/** How one replayed answer compares with the recorded one, in words. */
export interface Verdict {
  tone: Tone;
  label: string;
  /** Each flag in plain words. */
  flags: string[];
  /** Why it failed, was not replayed, or was not measured. */
  reason?: string;
}

// A cancelled run's missing answer may have been sent and not kept, so it is not called "not sent".
const MISSING: Record<RunStatus, string> = { running: 'waiting', cancelled: 'cancelled', failed: 'not saved', done: 'no answer' };

const MISSING_TEXT: Record<RunStatus, string> = {
  running: 'Waiting for this answer.',
  cancelled: 'Cancelled before this answer came back.',
  failed: 'Not saved: the run stopped first.',
  done: 'No answer was saved for this call.',
};

/** Said in place of an answer the run has not written. */
export const missingAnswerText = (status: RunStatus) => MISSING_TEXT[status];

/**
 * `result` is undefined when the run has written no answer for this call and model.
 * The label is the bucket the run view counts the answer in (failed, not measured,
 * flagged, same, differs), so a cell always agrees with its column's counts.
 */
export function verdictOf(result: RowResult | undefined, status: RunStatus): Verdict {
  if (!result) return { tone: 'neutral', label: MISSING[status], flags: [] };
  const why = result.reason === undefined ? {} : { reason: result.reason };
  if (result.status === 'error') return { tone: 'failed', label: 'failed', flags: [], ...why };
  if (result.status === 'cannot-replay') return { tone: 'neutral', label: 'not replayed', flags: [], ...why };
  if (result.change === null) return { tone: 'neutral', label: 'not measured', flags: [], ...why };
  const flags = result.change.flags.map(flagLabel);
  if (flags.length > 0) return { tone: 'flagged', label: 'flagged', flags };
  return result.change.score === 0 ? { tone: 'same', label: 'same', flags } : { tone: 'differs', label: 'differs', flags };
}

// ---- the grid: calls down, models across

/**
 * One column of the grid: the recorded model (the starter) or a model replayed on. Its
 * summary row reads `lead`, then the p95 time drawn quieter, then how many the same.
 */
export interface Column {
  starter: boolean;
  model: string;
  /** The provider in words; null for the starter, which is whatever the app called. */
  provider: string | null;
  /** The provider is shown beside the model: its id is the starter's or another column's too. */
  named: boolean;
  /** Cost per 1,000 calls (~ when it rests on estimated tokens), then the median time when there is one. */
  lead: string[];
  p95: string | null;
  /**
   * How many answers were the same. For the starter, whose answers are the ones compared
   * with, how many of its recorded calls succeeded when some did not: its figures are theirs.
   */
  same: string | null;
  /** Where the price came from. */
  price: string | null;
  /** The cost is shown with a ~. */
  estimated: boolean;
}

const seconds = (ms: number | null) => (ms === null ? [] : [formatSeconds(ms)]);

export function columnsOf(view: RunView): Column[] {
  const { baseline } = view;
  const starter: Column = {
    starter: true,
    model: baseline.model ?? 'Recorded model',
    provider: null,
    named: false,
    lead: [baseline.costPer1000 === null ? 'no price' : `${formatUsd(baseline.costPer1000, baseline.estimated)} per 1k`, ...seconds(baseline.medianMs)],
    p95: baseline.p95Ms === null ? null : formatSeconds(baseline.p95Ms),
    same: baseline.ok < baseline.calls ? `${formatCount(baseline.ok)} of ${plural(baseline.calls, 'call')} succeeded` : null,
    price: priceNote(baseline.price),
    estimated: baseline.estimated && baseline.costPer1000 !== null,
  };
  const named = sharedIds(baseline.model, view.targets.map((t) => t.target));
  const others = view.targets.map(
    (t, i): Column => ({
      starter: false,
      model: t.target.model,
      provider: providerLabel(t.target.provider),
      named: named[i],
      lead: [t.costPer1000 === null ? 'no price' : formatUsd(t.costPer1000, t.estimated), ...seconds(t.medianMs)],
      p95: t.p95Ms === null ? null : formatSeconds(t.p95Ms),
      same: `${formatCount(t.same)} same`,
      price: priceNote(t.price),
      estimated: t.estimated && t.costPer1000 !== null,
    }),
  );
  return [starter, ...others];
}

/**
 * A column's summary as parts, each kept whole, with a comma after all but the last: the
 * cost, the median time, the p95 time (drawn quieter) and how many the same. A narrow column
 * wraps between parts, never inside one, so the call beside them keeps its room.
 */
export function summaryParts(column: Column): Array<{ text: string; quiet: boolean }> {
  const parts = [
    ...column.lead.map((text) => ({ text, quiet: false })),
    ...(column.p95 === null ? [] : [{ text: `p95 ${column.p95}`, quiet: true }]),
    ...(column.same === null ? [] : [{ text: column.same, quiet: false }]),
  ];
  return parts.map((part, i) => (i < parts.length - 1 ? { ...part, text: `${part.text},` } : part));
}

/** What to say when recordings were deleted after the run; null when every one is still stored. */
export function deletedNote(view: RunView): string | null {
  const all = view.run.callIds.length;
  const stored = view.baseline.calls;
  if (stored >= all) return null;
  if (stored === 0) return 'The recordings were deleted after this run, so the recorded answers are not shown.';
  const gone = all - stored;
  return gone === 1
    ? `1 of ${plural(all, 'recording')} was deleted after this run, so its recorded answer is not shown.`
    : `${formatCount(gone)} of ${plural(all, 'recording')} were deleted after this run, so their recorded answers are not shown.`;
}

/**
 * What to say when the recorded times come from calls in fast mode, which a replay never asks
 * for (it drops `speed`, as each answer's notes say); null when none ran in it.
 */
export function fastModeNote(view: RunView): string | null {
  const { fastMode, ok, costPer1000 } = view.baseline;
  if (fastMode === 0) return null;
  // a cost not known (no fast-mode price for the model, say) is not called a fast-mode price
  const priced = costPer1000 !== null;
  const then = `ran in fast mode${priced ? ', at fast-mode prices,' : ''} and a replay runs at standard speed, so`;
  if (fastMode < ok) return `${formatCount(fastMode)} of ${plural(ok, 'recorded call')} ${then} ${priced ? 'the recorded times and costs do not' : 'the recorded times do not'} compare like for like.`;
  if (ok === 1) return `The recorded call ${then} ${priced ? 'its time and cost do not' : 'its time does not'} compare like for like.`;
  return `The recorded calls ${then} ${priced ? 'their times and costs do not' : 'their times do not'} compare like for like.`;
}

/**
 * An answer's notes, split: what Depth Chart could not carry to the model, and what it set
 * itself, which the server words "…: sent as …" ("n: sent as 1", "max_tokens: none was
 * recorded; sent as 16000, …"). test/ui-render.test.ts checks the server still says so.
 */
export function carriedNotes(notes: readonly string[]): { dropped: string[]; set: string[] } {
  const ownSetting = (note: string) => /\bsent as\b/.test(note);
  return { dropped: notes.filter((note) => !ownSetting(note)), set: notes.filter(ownSetting) };
}

/** A cell in words: the verdict, then the flags, or for a failure why. The full reason is in the pane below. */
export function cellText(verdict: Verdict): string {
  const extra = verdict.tone === 'failed' && verdict.reason ? [verdict.reason] : verdict.flags;
  return [verdict.label, ...extra].join(', ');
}

/** A cell's title: its words, and the reason too where the words do not already give it. */
export function cellTitle(verdict: Verdict): string {
  const text = cellText(verdict);
  return verdict.reason && verdict.tone !== 'failed' ? `${text}: ${verdict.reason}` : text;
}

/** The tabs over the grid. */
export type RowFilter = 'all' | 'differs' | 'flagged' | 'failed' | 'notMeasured';

/** Whether any of a row's cells is of the kind the filter shows. */
export function rowMatches(row: ChartRow, filter: RowFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'notMeasured') return row.cells.some((cell) => cell.label === 'not measured');
  return row.cells.some((cell) => cell.tone === filter);
}

export function filterCounts(rows: ChartRow[]): Record<RowFilter, number> {
  const count = (filter: RowFilter) => rows.filter((row) => rowMatches(row, filter)).length;
  return { all: rows.length, differs: count('differs'), flagged: count('flagged'), failed: count('failed'), notMeasured: count('notMeasured') };
}

/** The cell an arrow key (or Home and End, along the row) moves to; null for any other key. It never leaves the grid. */
export function moveCell(cell: { row: number; col: number }, key: string, size: { rows: number; cols: number }): { row: number; col: number } | null {
  const clamp = (n: number, max: number) => Math.max(0, Math.min(max - 1, n));
  switch (key) {
    case 'ArrowUp':
      return { row: clamp(cell.row - 1, size.rows), col: cell.col };
    case 'ArrowDown':
      return { row: clamp(cell.row + 1, size.rows), col: cell.col };
    case 'ArrowLeft':
      return { row: cell.row, col: clamp(cell.col - 1, size.cols) };
    case 'ArrowRight':
      return { row: cell.row, col: clamp(cell.col + 1, size.cols) };
    case 'Home':
      return { row: cell.row, col: 0 };
    case 'End':
      return { row: cell.row, col: size.cols - 1 };
    default:
      return null;
  }
}

const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length;

/** The recorded answer in a few words, for the starter's cell. */
function describeAnswer(answer: Answer | null, deleted: boolean): string {
  if (!answer) return deleted ? 'deleted' : 'not readable';
  if (answer.toolCalls.length > 0) return `calls ${answer.toolCalls.map((c) => c.name).join(', ')}`;
  return plural(wordCount(answer.text), 'word');
}

/** One row of the chart: a call, what was recorded, and a verdict per model in chart order. */
export interface ChartRow {
  callId: string;
  label: string;
  recordedAt: string;
  /** The recording was deleted after the run. */
  deleted: boolean;
  recorded: string;
  cells: Verdict[];
}

/** `status` is the run's status as the page knows it, which may be newer than the view. */
export function rowsOf(view: RunView, status: RunStatus): ChartRow[] {
  return view.rows.map((row) => {
    const deleted = row.recordedAt === '';
    const byTarget = new Map(row.results.map((r) => [r.targetId, r]));
    return {
      callId: row.callId,
      label: row.preview || (deleted ? 'Recording deleted after the run' : '(no user message)'),
      recordedAt: row.recordedAt,
      deleted,
      recorded: describeAnswer(row.baseline, deleted),
      cells: view.targets.map((t) => verdictOf(byTarget.get(t.target.id), status)),
    };
  });
}

// ---- progress

export interface RunProgress {
  status: RunStatus;
  done: number;
  total: number;
  /**
   * A stopped run only: of the answers not finished, how many had been sent and were
   * waiting when it stopped. Missing for a run written before this was counted.
   */
  inFlight?: number;
}

/**
 * How far a run has got. A finished run's own counts are final. A running run's file
 * is only written at the start and the end, so its progress comes from the latest
 * event, or from `answered`, the answers already fetched, when no event came (a
 * replay from the command line sends none to this page).
 */
export function progressOf(run: RunFile, event: RunEvent | undefined, answered = 0): RunProgress {
  const { counts } = run;
  const written = counts.ok + counts.error + counts.cannotReplay;
  if (run.status !== 'running') {
    return { status: run.status, done: written, total: counts.total, ...(counts.inFlight !== undefined && { inFlight: counts.inFlight }) };
  }
  return {
    status: event?.status ?? 'running',
    done: Math.max(event?.done ?? 0, answered, written),
    total: event?.total ?? counts.total,
  };
}

/** Requests that were sent when a run stopped, whose answers it did not keep. */
const inFlightText = (n: number) =>
  n === 1
    ? '1 request had been sent and may be billed, but its answer was not kept'
    : `${formatCount(n)} requests had been sent and may be billed, but their answers were not kept`;

/** What to say about a run that did not finish normally; null when there is nothing to say. */
export function endNote(p: RunProgress): { level: 'info' | 'error'; text: string } | null {
  const inFlight = p.inFlight ?? 0;
  if (p.status === 'cancelled') {
    const rest = p.total - p.done - inFlight;
    // a run written before requests on their way were counted: whether the rest were sent is not known
    const others = rest <= 0 ? null : p.inFlight === undefined ? `the other ${rest} were not` : `the other ${rest} were never sent`;
    const parts = [...(inFlight > 0 ? [inFlightText(inFlight)] : []), ...(others ? [others] : [])];
    const after = parts.length > 0 ? `; ${parts.join('; ')}` : '';
    return { level: 'info', text: `This run was cancelled. ${p.done} of ${plural(p.total, 'answer')} were finished${after}.` };
  }
  if (p.status === 'failed') {
    return {
      level: 'error',
      text:
        `This run stopped before it finished: Depth Chart was stopped, or could not save its answers. The ${p.done} of ${plural(p.total, 'answer')} it saved are shown below.` +
        (inFlight > 0 ? ` ${inFlightText(inFlight)}.` : ''),
    };
  }
  return null;
}

/** Runs remembered at once; the oldest are forgotten first. */
const MAX_RUN_EVENTS = 50;

/** The latest event of each run, with `event` added. A new map, for React state. */
export function withRunEvent(events: ReadonlyMap<string, RunEvent>, event: RunEvent): Map<string, RunEvent> {
  const next = new Map(events);
  // re-inserted, so the map's order is the order runs were last heard from
  next.delete(event.runId);
  next.set(event.runId, event);
  while (next.size > MAX_RUN_EVENTS) next.delete(next.keys().next().value!);
  return next;
}

// ---- refetching the run view while it goes

export interface Refetcher {
  /** The page's first fetch: as soon as no fetch is in flight. Every fetch goes through here, so two are never out at once. */
  load(): void;
  /** An event arrived: fetch again, at most once per second. */
  poke(): void;
  /** The run ended: fetch once more, as soon as no fetch is in flight. */
  final(): void;
  /** While `running`, fetch every 5 seconds in which no event arrived. */
  watch(running: boolean): void;
  stop(): void;
}

/**
 * Reading a run view loads every call of the run, so it is not done on every event:
 * at most once a second while events come, every 5 seconds while none do, never two
 * at once, and once more when the run ends.
 */
export function createRefetcher(load: () => Promise<unknown>, gapMs = 1000, quietMs = 5000): Refetcher {
  let stopped = false;
  let inFlight = false;
  /** A fetch was asked for while one was in flight, or too soon after the last. */
  let wanted = false;
  /** A fetch was asked for that does not wait for the gap: the first, or the last. */
  let soon = false;
  let lastStart = -Infinity;
  let lastHeard = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;

  const start = () => {
    clearTimeout(timer);
    timer = undefined;
    wanted = false;
    soon = false;
    inFlight = true;
    lastStart = Date.now();
    void load()
      .catch(() => {
        // the page shows its last view; the next event or poll tries again
      })
      .finally(() => {
        inFlight = false;
        if (!stopped) next();
      });
  };

  const next = () => {
    if (stopped || inFlight) return;
    if (soon) return start();
    if (!wanted || timer !== undefined) return;
    const wait = lastStart + gapMs - Date.now();
    if (wait <= 0) start();
    else timer = setTimeout(start, wait);
  };

  const listen = () => {
    clearTimeout(quietTimer);
    quietTimer = setTimeout(() => {
      quietTimer = undefined;
      if (stopped) return;
      if (Date.now() - lastHeard >= quietMs) {
        lastHeard = Date.now();
        wanted = true;
        next();
      }
      listen();
    }, Math.max(0, lastHeard + quietMs - Date.now()));
  };

  const soonest = () => {
    soon = true;
    next();
  };

  return {
    load: soonest,
    poke() {
      lastHeard = Date.now();
      wanted = true;
      next();
    },
    final: soonest,
    watch(running) {
      clearTimeout(quietTimer);
      quietTimer = undefined;
      if (running && !stopped) {
        lastHeard = Date.now();
        listen();
      }
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(quietTimer);
    },
  };
}
