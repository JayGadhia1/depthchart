import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { Answer, CompareMode, RunEvent, RunView } from '../../../src/shared/types';
import { api, isNotFound } from '../api';
import { Blank } from '../components/Blank';
import { Button } from '../components/Button';
import { CompareMenu } from '../components/CompareMenu';
import { cx } from '../components/cx';
import { DiffText } from '../components/DiffText';
import { Notice } from '../components/Notice';
import { Side, SideBySide, SplitPane } from '../components/SplitPane';
import { Table } from '../components/Table';
import { Tabs } from '../components/Tabs';
import { TopBar } from '../components/TopBar';
import { Verdict } from '../components/Verdict';
import { changedOf } from '../compare';
import type { Delta } from '../comparison';
import { argumentsText } from '../conversation';
import { callHref, errorText, formatSeconds, formatTime, formatUsd, groupHref, percentText, plural, providerLabel, runHref, TILDE_NOTE, timeAgo } from '../format';
import {
  answersText,
  carriedNotes,
  cellText,
  cellTitle,
  columnsOf,
  createRefetcher,
  deletedNote,
  endNote,
  fastModeNote,
  filterCounts,
  missingAnswerText,
  moveCell,
  progressOf,
  rowMatches,
  rowsOf,
  summaryRows,
  verdictOf,
  type ChartRow,
  type Column,
  type Refetcher,
  type RowFilter,
  type RowResult,
  type RunStatus,
} from '../run';

/** Rows drawn at first, and added per "Show more": a run can have thousands. */
const ROWS_STEP = 100;

const answeredIn = (view: RunView) => view.rows.reduce((n, row) => n + row.results.length, 0);

/**
 * A run: calls down, models across, the starter first. Selecting a cell shows the
 * starter's answer and that model's answer side by side below. With `callId`, that
 * call's row is selected. `event` is the latest live event for this run.
 */
export function Run({ id, callId, event, now }: { id: string; callId?: string; event?: RunEvent; now: Date }) {
  // undefined while loading; null when there is no such run
  const [view, setView] = useState<RunView | null | undefined>(undefined);
  const [error, setError] = useState('');
  const [cancel, setCancel] = useState({ busy: false, message: '' });
  const refetcher = useRef<Refetcher | null>(null);

  useEffect(() => {
    let current = true;
    setView(undefined);
    setError('');
    setCancel({ busy: false, message: '' });
    const load = () =>
      api.run(id).then(
        (next) => {
          if (current) (setView(next), setError(''));
        },
        (err) => {
          if (!current) return;
          if (isNotFound(err)) setView(null);
          else setError(errorText(err));
        },
      );
    const refetch = createRefetcher(load);
    refetcher.current = refetch;
    // through the refetcher, so an event arriving now waits for this fetch instead of racing it
    refetch.load();
    return () => {
      current = false;
      refetch.stop();
    };
  }, [id]);

  // Progress comes from the events; the view itself is fetched again at most once a second, and once at the end.
  useEffect(() => {
    if (!event) return;
    if (event.status === 'running') refetcher.current?.poke();
    else refetcher.current?.final();
  }, [event]);

  const progress = view ? progressOf(view.run, event, answeredIn(view)) : null;
  const running = progress?.status === 'running';
  useEffect(() => {
    refetcher.current?.watch(running);
  }, [running, id]);

  if (view === undefined || view === null || !progress) {
    return (
      <>
        <TopBar crumbs={[<a href="#/runs">Runs</a>]} title="Run" />
        {error && <Notice level="error">{error}</Notice>}
        <div className="body">
          {view === null ? (
            <Blank title="This run is not here any more">
              <p>
                Its folder in .depthchart/runs was removed or cannot be read. <a href="#/runs">All runs</a>
              </p>
            </Blank>
          ) : (
            !error && <p className="blank t3">Loading…</p>
          )}
        </div>
      </>
    );
  }

  const stop = async () => {
    setCancel({ busy: true, message: '' });
    try {
      await api.cancelRun(id);
      // stays "Cancelling…" until the run's last event arrives
    } catch (err) {
      setCancel({ busy: false, message: errorText(err) });
    }
  };

  const { run } = view;
  const note = endNote(progress);
  // the prompt's choice: set for the prompt that holds the run's calls, then the view again, from stored answers
  const chooseCompare = async (mode: CompareMode) => {
    try {
      await api.setCompare(run.groupId, mode);
      refetcher.current?.final();
    } catch (err) {
      setError(errorText(err));
    }
  };
  const deleted = deletedNote(view);
  const fast = fastModeNote(view);
  return (
    <>
      <TopBar
        crumbs={[<a href="#/runs">Runs</a>]}
        title={run.groupName}
        meta={<span title={formatTime(run.createdAt)}>{timeAgo(run.createdAt, now)}</span>}
        progress={running ? { value: progress.done, max: progress.total, label: 'Answers so far' } : undefined}
        actions={
          <RunActions
            running={running}
            answers={answersText(run, progress)}
            groupId={run.groupId}
            cancelling={cancel.busy}
            onCancel={() => void stop()}
          />
        }
      />
      {cancel.message && <Notice level="info">{cancel.message}</Notice>}
      {error && <Notice level="error">{error}</Notice>}
      {note && <Notice level={note.level}>{note.text}</Notice>}
      {deleted && <Notice level="info">{deleted}</Notice>}
      {fast && <Notice level="info">{fast}</Notice>}
      <RunGrid key={run.id} view={view} status={progress.status} callId={callId} onCompare={run.groupId === '' ? undefined : chooseCompare} />
    </>
  );
}

/**
 * The run's actions in the top bar: how far it has got (`answers`, from answersText: the answers,
 * the failures and, while it goes, the requests sent), its prompt, and Cancel while it goes (with
 * a quiet word that the tab is not what keeps it going), or Replay again. A run whose prompt was
 * deleted has an empty group id and no prompt to open or replay.
 */
export function RunActions({
  running,
  answers,
  groupId,
  cancelling,
  onCancel,
}: {
  running: boolean;
  answers: string;
  groupId: string;
  cancelling: boolean;
  onCancel: () => void;
}) {
  return (
    <>
      <span className="t3 num">{answers}</span>
      {groupId === '' ? (
        <span className="t3">Its prompt was deleted.</span>
      ) : (
        <a className="btn quiet" href={groupHref(groupId)}>
          Open prompt
        </a>
      )}
      {running ? (
        <>
          <span className="t3">Closing this tab does not stop the run.</span>
          <Button onClick={onCancel} disabled={cancelling}>
            {cancelling ? 'Cancelling…' : 'Cancel'}
          </Button>
        </>
      ) : (
        groupId !== '' && (
          <a className="btn" href={groupHref(groupId, 'replay')}>
            Replay again
          </a>
        )
      )}
    </>
  );
}

const FILTERS: Array<{ id: RowFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'differs', label: 'Differ' },
  { id: 'flagged', label: 'Flagged' },
  { id: 'failed', label: 'Failed' },
  { id: 'notMeasured', label: 'Not measured' },
];

/** The tabs, the grid and the pane below. Memoised, so that progress events alone do not redraw thousands of rows. */
export const RunGrid = memo(function RunGrid({
  view,
  status,
  callId,
  onCompare,
}: {
  view: RunView;
  status: RunStatus;
  callId?: string;
  /** Sets what the prompt compares; absent for a run whose prompt was deleted. */
  onCompare?: (mode: CompareMode) => void;
}) {
  const [filter, setFilter] = useState<RowFilter>('all');
  const [shown, setShown] = useState(ROWS_STEP);
  const [col, setCol] = useState(0);
  const body = useRef<HTMLTableSectionElement>(null);
  const columns = useMemo(() => columnsOf(view), [view]);
  const summary = useMemo(() => summaryRows(view), [view]);
  const mode = view.compare.mode;
  const rows = useMemo(() => rowsOf(view, status), [view, status]);
  const counts = useMemo(() => filterCounts(rows), [rows]);
  const visible = useMemo(() => rows.filter((row) => rowMatches(row, filter)), [rows, filter]);
  const targets = view.targets;
  const rowIndex = callId === undefined ? -1 : visible.findIndex((row) => row.callId === callId);
  const selected = rowIndex === -1 || targets.length === 0 ? null : { row: rowIndex, col: Math.min(col, targets.length - 1) };

  // a call chosen by its address may be past the rows drawn so far
  useEffect(() => {
    if (rowIndex >= shown) setShown(Math.ceil((rowIndex + 1) / ROWS_STEP) * ROWS_STEP);
  }, [rowIndex, shown]);

  const select = (row: number, column: number, focus: boolean) => {
    const target = visible[row];
    if (!target) return;
    setCol(column);
    if (row >= shown) setShown(Math.ceil((row + 1) / ROWS_STEP) * ROWS_STEP);
    // replaced, not pushed: moving through the grid is not a trail to go back along
    window.location.replace(runHref(view.run.id, target.callId));
    if (focus) requestAnimationFrame(() => body.current?.querySelector<HTMLButtonElement>(`[data-cell="${row}-${column}"]`)?.focus());
  };

  // arrow keys move from the cell that has the focus, which is the selected one once there is one
  const onKeyDown = (event: KeyboardEvent<HTMLTableSectionElement>) => {
    const at = (event.target as HTMLElement).dataset.cell?.split('-').map(Number);
    if (!at || at.length !== 2) return;
    const next = moveCell({ row: at[0], col: at[1] }, event.key, { rows: Math.min(visible.length, shown), cols: targets.length });
    if (!next) return;
    event.preventDefault();
    select(next.row, next.col, true);
  };

  const tabs = FILTERS.filter((f) => f.id !== 'notMeasured' || counts.notMeasured > 0).map((f) => ({ id: f.id, label: f.label, count: counts[f.id] }));
  const selectedRow = selected ? visible[selected.row] : undefined;
  const unknownCall = callId !== undefined && !rows.some((row) => row.callId === callId);

  return (
    <>
      {unknownCall && <Notice level="info">That call is not part of this run.</Notice>}
      <Tabs label="Show" items={tabs} current={filter} onSelect={(id) => setFilter(id as RowFilter)}>
        {onCompare && <CompareMenu info={view.compare} onChoose={onCompare} />}
      </Tabs>
      <SplitPane
        below={
          selectedRow &&
          selected && <Answers view={view} row={selectedRow} column={columns[selected.col + 1]} status={status} />
        }
      >
        {/* fixed widths: each model's column the same, the call taking the rest; past the pane's width it scrolls */}
        <Table label="Answers per call" className={`grid n${columns.length}`}>
          <colgroup>
            <col />
            {columns.map((_, index) => (
              <col key={index} className="mc" />
            ))}
          </colgroup>
          <thead>
            <tr>
              <th>Call</th>
              {columns.map((column, index) => (
                <th key={index} className={column.starter ? 'm st' : 'm'} title={column.title}>
                  {column.model}
                  {column.again ? <span className="again">again</span> : column.named && <span className="t3 prov">{column.provider}</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody ref={body} onKeyDown={onKeyDown}>
            {summary.map((line, r) => (
              <tr key={line.label} className={cx('sum', r === 0 && 'first', r === summary.length - 1 && 'last')}>
                <td title={line.title}>{line.label}</td>
                {line.cells.map((cell, index) => (
                  <td key={index} className={cell.quiet ? 't3' : undefined} title={cell.title}>
                    {cell.text}
                    <DeltaText delta={cell.delta} />
                  </td>
                ))}
              </tr>
            ))}
            {visible.length === 0 && (
              <tr>
                <td colSpan={columns.length + 1} className="none">
                  {rows.length === 0 ? 'No answers yet.' : 'No calls of this kind.'}
                </td>
              </tr>
            )}
            {visible.slice(0, shown).map((row, r) => (
              <GridRow
                key={row.callId}
                row={row}
                index={r}
                mode={mode}
                selectedCol={selected?.row === r ? selected.col : null}
                tabbable={selected ? selected.row === r : r === 0}
                onSelect={select}
              />
            ))}
            {visible.length > shown && (
              <tr className="add-row">
                <td colSpan={columns.length + 1}>
                  <button type="button" className="v" onClick={() => setShown((n) => n + ROWS_STEP)}>
                    Show {Math.min(ROWS_STEP, visible.length - shown)} more of {plural(visible.length, 'call')}
                  </button>
                </td>
              </tr>
            )}
          </tbody>
        </Table>
        {columns.some((column) => column.estimated) && <p className="fine">{TILDE_NOTE}</p>}
      </SplitPane>
    </>
  );
});

/** A figure's difference from the starter's, after it: `good` cheaper or faster, `bad` dearer or slower. */
function DeltaText({ delta }: { delta: Delta | null }) {
  return (
    delta && (
      <span className={`delta ${delta.tone}`} title={delta.estimated ? 'Rests on token counts Depth Chart estimated' : undefined}>
        {delta.text}
      </span>
    )
  );
}

/** One call's row: what was recorded, then a cell per model, each a button that selects it. */
function GridRow({
  row,
  index,
  mode,
  selectedCol,
  tabbable,
  onSelect,
}: {
  row: ChartRow;
  index: number;
  /** What the prompt compares, for each cell's title. */
  mode: CompareMode;
  selectedCol: number | null;
  /** The row whose cell takes the Tab key: the selected one, or the first. */
  tabbable: boolean;
  onSelect: (row: number, col: number, focus: boolean) => void;
}) {
  return (
    <tr className={selectedCol !== null ? 'on' : undefined}>
      {/* the call keeps at least 240 px; past that the grid scrolls sideways in its pane */}
      <td className="call" title={row.label}>
        {row.label}
      </td>
      <td className="t3">{row.deleted ? 'deleted' : row.recorded === 'not readable' ? 'not readable' : 'recorded'}</td>
      {row.cells.map((cell, c) => {
        const text = cellText(cell);
        return (
          <td key={c} className={selectedCol === c ? 'cell cur' : 'cell'}>
            <button
              type="button"
              className="cellbtn"
              data-cell={`${index}-${c}`}
              tabIndex={tabbable && (selectedCol ?? 0) === c ? 0 : -1}
              aria-pressed={selectedCol === c}
              title={cellTitle(cell, mode)}
              onClick={() => onSelect(index, c, false)}
            >
              <Verdict tone={cell.tone}>{text}</Verdict>
            </button>
          </td>
        );
      })}
    </tr>
  );
}

/**
 * The starter's answer and the selected model's, side by side, with the words that changed
 * marked. The starter replayed on itself is headed "again". Compared on the first line, only
 * that line is marked; the rest of each answer is set quieter and left unmarked.
 */
function Answers({ view, row, column, status }: { view: RunView; row: ChartRow; column: Column | undefined; status: RunStatus }) {
  const recorded = view.rows.find((r) => r.callId === row.callId);
  const target = column?.target == null ? undefined : view.targets[column.target];
  if (!recorded || !target || !column) return null;
  const result = recorded.results.find((r) => r.targetId === target.target.id);
  const baseline = recorded.baseline;
  const starterModel = view.baseline.model ?? 'Recorded model';
  const firstLine = view.compare.mode === 'first-line';
  return (
    <SideBySide label="Answers side by side">
      <Side
        head={
          <>
            <span className="mono">{starterModel}</span>recorded
          </>
        }
        aside={row.deleted ? undefined : <a href={callHref(row.callId)}>Open the call</a>}
      >
        {baseline ? (
          <AnswerBody answer={baseline} other={result?.answer ?? null} side="from" firstLine={firstLine} />
        ) : (
          <p className="answer t3">
            {row.deleted ? 'The recording was deleted after the run, so the answer beside it is not marked.' : 'The recorded answer could not be read, so the answer beside it is not marked.'}
          </p>
        )}
      </Side>
      <Side
        head={
          column.again ? (
            <>
              <span className="mono">{target.target.model}</span>
              <span className="again">again</span>
            </>
          ) : (
            <>
              <span className="mono">{target.target.model}</span>
              {column.named && <span className="t3 prov">{providerLabel(target.target.provider)}</span>}
              replayed
            </>
          )
        }
        aside={
          result && result.status !== 'cannot-replay'
            ? `${formatSeconds(result.totalMs)}${result.status === 'ok' && result.costUsd !== null ? `, ${formatUsd(result.costUsd, result.estimated)}` : ''}`
            : undefined
        }
      >
        <TargetAnswer result={result} baseline={baseline} status={status} mode={view.compare.mode} />
      </Side>
    </SideBySide>
  );
}

/**
 * A text cut after its first line that is not blank: that line (with whatever blank lines come
 * before it), and the rest. The rest is empty when the text has one line.
 */
function splitFirstLine(text: string): { head: string; rest: string } {
  const match = text.match(/^(\s*[^\r\n]*)([\s\S]*)$/);
  return match ? { head: match[1], rest: match[2] } : { head: text, rest: '' };
}

/**
 * An answer as text and tool calls. `other` is the answer it is compared with: on the
 * starter's side the words the other left out are marked, on the replayed side the
 * words it added. With `firstLine`, only the first line is compared and marked; the rest
 * is set quieter.
 */
function AnswerBody({ answer, other, side, firstLine = false }: { answer: Answer; other: Answer | null; side: 'from' | 'to'; firstLine?: boolean }) {
  const empty = answer.text === '' && answer.toolCalls.length === 0;
  const text = () => {
    if (!other) return <p className="answer">{answer.text}</p>;
    if (!firstLine) return <DiffText side={side} {...pair(answer.text, other.text, side)} />;
    const mine = splitFirstLine(answer.text);
    const theirs = splitFirstLine(other.text);
    return (
      <p className="answer">
        <DiffText inline side={side} {...pair(mine.head, theirs.head, side)} />
        {mine.rest !== '' && <span className="rest">{mine.rest}</span>}
      </p>
    );
  };
  return (
    <>
      {empty && <p className="answer t3">(empty answer)</p>}
      {answer.text !== '' && text()}
      {answer.toolCalls.length > 0 && (
        <div className="lines">
          {answer.toolCalls.map((call, i) => {
            const otherCall = other?.toolCalls[i];
            const args = argumentsText(call.arguments);
            return (
              <div key={i}>
                <p>
                  <span className="t3">Calls</span>
                  <span className="mono">{call.name}</span>
                </p>
                {other ? <DiffText code side={side} {...pair(args, otherCall ? argumentsText(otherCall.arguments) : '', side)} /> : <pre>{args}</pre>}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

/** The two texts in the order DiffText wants them: from the starter's, to the replayed. */
const pair = (shown: string, other: string, side: 'from' | 'to') => (side === 'from' ? { from: shown, to: other } : { from: other, to: shown });

/** The selected model's answer, or why there is none, then its flags, reasons and notes as plain lines. */
function TargetAnswer({ result, baseline, status, mode }: { result: RowResult | undefined; baseline: Answer | null; status: RunStatus; mode: CompareMode }) {
  if (!result) return <p className="answer t3">{missingAnswerText(status)}</p>;
  const verdict = verdictOf(result, status);
  const { dropped, set } = carriedNotes(result.notCarriedOver);
  const firstLine = mode === 'first-line' && (verdict.tone === 'same' || verdict.tone === 'differs');
  return (
    <>
      {result.answer && <AnswerBody answer={result.answer} other={baseline} side="to" firstLine={mode === 'first-line'} />}
      <div className="lines">
        <p>
          <Verdict tone={verdict.tone}>{verdict.label}</Verdict>
          {verdict.flags.length > 0 && <span className="t2">: {verdict.flags.join(', ')}</span>}
          {verdict.share !== undefined && (
            <span className="t2">
              , {percentText(verdict.share)} {changedOf(mode)}
            </span>
          )}
          {firstLine && <span className="t2">{verdict.share === undefined ? ' on the first line' : ''}; the rest is not compared</span>}
        </p>
        {result.status === 'cannot-replay' && <p>Not replayed: {result.reason ?? 'no reason was given'}.</p>}
        {result.status === 'error' && <p className="bad">Failed: {result.reason ?? 'no reason was given'}.</p>}
        {result.status === 'ok' && result.reason && <p>{result.reason}</p>}
        {dropped.length > 0 && (
          <p>
            <span className="t3">Not carried over to this model:</span>
            {dropped.join('; ')}
          </p>
        )}
        {set.length > 0 && (
          <p>
            <span className="t3">Depth Chart set:</span>
            {set.join('; ')}
          </p>
        )}
        {/* what the library that sends to this provider then changed, an output cap among them */}
        {result.libraryWarnings.length > 0 && (
          <p>
            <span className="t3">The target’s library changed this request:</span>
            {result.libraryWarnings.join('; ')}
          </p>
        )}
      </div>
    </>
  );
}
