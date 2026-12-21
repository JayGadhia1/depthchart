import { Fragment } from 'react';
import type { RunEvent, RunFile } from '../../../src/shared/types';
import { Notice } from '../components/Notice';
import { Table } from '../components/Table';
import { TopBar } from '../components/TopBar';
import { formatCount, formatTime, plural, providerLabel, runHref, runStateOf, sharedIds, timeAgo } from '../format';
import { progressOf } from '../run';

/**
 * Every run, newest first. `events` is the latest event of each run, for progress while
 * one goes; `error` is why the list could not be read, if it could not.
 */
export function Runs({ runs, error, events, now }: { runs: RunFile[] | null; error: string; events: ReadonlyMap<string, RunEvent>; now: Date }) {
  return (
    <>
      <TopBar title="Runs" actions={runs && <span className="t3">{plural(runs.length, 'run')}</span>} />
      <div className="body">
        <div className="pane">
          <RunsTable runs={runs} error={error} events={events} now={now} withPrompt />
        </div>
      </div>
    </>
  );
}

/**
 * Runs as rows, each opening its run. All runs names each run's prompt; a prompt's own
 * Runs tab leaves it out and leads with when the run started. `error` is said as a quiet
 * line above, in place of "Loading…" when there is no list yet.
 */
export function RunsTable({
  runs,
  error = '',
  events,
  now,
  withPrompt,
}: {
  runs: readonly RunFile[] | null;
  error?: string;
  events?: ReadonlyMap<string, RunEvent>;
  now: Date;
  withPrompt: boolean;
}) {
  const columns = withPrompt ? 5 : 4;
  return (
    <>
    {error && <Notice level="error">{error}</Notice>}
    <Table label="Runs">
      <thead>
        {withPrompt ? (
          <tr>
            <th>Prompt</th>
            <th>Models</th>
            <th className="r">Answers</th>
            <th>State</th>
            <th className="r">Started</th>
          </tr>
        ) : (
          <tr>
            <th>When</th>
            <th>Models</th>
            <th className="r">Answers</th>
            <th>State</th>
          </tr>
        )}
      </thead>
      <tbody>
        {runs === null && !error && (
          <tr>
            <td colSpan={columns} className="none">
              Loading…
            </td>
          </tr>
        )}
        {runs?.length === 0 && (
          <tr>
            <td colSpan={columns} className="none">
              No runs yet. Replay a prompt on another model to start one.
            </td>
          </tr>
        )}
        {runs?.map((run) => {
          const progress = progressOf(run, events?.get(run.id));
          const state = runStateOf(progress.status);
          const href = runHref(run.id);
          const when = timeAgo(run.createdAt, now);
          // two of a run's models with one id each name their provider
          const named = sharedIds(null, run.targets);
          const models = run.targets.map((t, i) => (
            <Fragment key={t.id}>
              {`${i > 0 ? ', ' : ''}${t.model}`}
              {named[i] && <span className="t3 prov">{providerLabel(t.provider)}</span>}
            </Fragment>
          ));
          return (
            <tr key={run.id} className="go" onClick={() => (window.location.hash = href)}>
              {withPrompt ? (
                <td className="wide">
                  <a href={runHref(run.id)}>{run.groupName}</a>
                </td>
              ) : (
                <td title={formatTime(run.createdAt)}>
                  <a href={runHref(run.id)}>{when}</a>
                </td>
              )}
              <td className={withPrompt ? 'mono' : 'wide mono'}>{models}</td>
              <td className="r num">
                {formatCount(progress.done)} of {formatCount(progress.total)}
                {run.counts.error > 0 && <span className="t3">, {formatCount(run.counts.error)} failed</span>}
                {/* the requests sent so far, while it goes: they move as the server counts them */}
                {progress.status === 'running' && run.counts.sent !== undefined && <span className="t3"> · {formatCount(run.counts.sent)} sent</span>}
              </td>
              <td>
                <span className="v none">
                  <span className={`dot ${state.dot}`} aria-hidden="true" />
                  {state.word}
                </span>
              </td>
              {withPrompt && (
                <td className="r t3" title={formatTime(run.createdAt)}>
                  {when}
                </td>
              )}
            </tr>
          );
        })}
      </tbody>
    </Table>
    </>
  );
}
