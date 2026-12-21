import type { AppState, BoardRow, GroupSummary } from '../../../src/shared/types';
import { Blank, CopyLine, Waiting } from '../components/Blank';
import { Notice } from '../components/Notice';
import { Table } from '../components/Table';
import { TopBar } from '../components/TopBar';
import { formatCount, formatTime, groupHref, plural, providerLabel, sharedIds, timeAgo } from '../format';
import { promptLabel } from '../prompt';
import { useBoard } from '../useBoard';

/** All prompts: one row each, with the model it uses and the closest model it was replayed on. */
export function Home({ state, prompts, boardKey, now }: { state: AppState | null; prompts: readonly GroupSummary[] | null; boardKey: string; now: Date }) {
  const { rows, error } = useBoard(boardKey);

  if (state && state.calls === 0) return <Empty state={state} />;

  return (
    <>
      <TopBar title="Prompts" actions={state && <span className="t3">{plural(state.calls, 'call')}</span>} />
      {error && <Notice level="error">{error}</Notice>}
      <div className="body">
        <div className="pane">
          <PromptsTable rows={rows} error={error} now={now} prompts={prompts} />
        </div>
      </div>
    </>
  );
}

/**
 * The prompts as rows, each opening its prompt. `prompts` (the sidebar's list) says which hold
 * calls the folder came with: their names are followed by a quiet "not recorded here".
 */
export function PromptsTable({
  rows,
  error,
  now,
  prompts = null,
}: {
  rows: BoardRow[] | null;
  error: string;
  now: Date;
  prompts?: readonly GroupSummary[] | null;
}) {
  const theirs = new Set(prompts?.filter((prompt) => prompt.fromRepository).map((prompt) => prompt.id));
  return (
    <Table label="Prompts">
      <thead>
        <tr>
          <th>Prompt</th>
          <th>Starter</th>
          <th>Closest other model</th>
          <th className="r">Calls</th>
          <th className="r">Kept</th>
          <th className="r">Last call</th>
        </tr>
      </thead>
      <tbody>
        {rows === null && !error && (
          <tr>
            <td colSpan={6} className="none">
              Loading…
            </td>
          </tr>
        )}
        {rows?.map((row) => {
          // the closest other model: the starter replayed on itself ("again") is not another model
          const at = row.strings.findIndex((s) => !s.again);
          const closest = at === -1 ? undefined : row.strings[at];
          // its provider is named where the starter, or another model tried, has its id
          const named = sharedIds(row.starter?.model, row.strings.map((s) => s.target))[at];
          const href = groupHref(row.groupId);
          const label = promptLabel({ name: row.name, ...(theirs.has(row.groupId) && { fromRepository: true as const }) });
          return (
            <tr key={row.groupId} className="go" onClick={() => (window.location.hash = href)}>
              <td className="wide prompt">
                {label.notHere ? (
                  // in a narrow window the name is cut short, not the words after it
                  <span className="named">
                    <a href={groupHref(row.groupId)}>{label.name}</a>
                    <span className="not-here">not recorded here</span>
                  </span>
                ) : (
                  <a href={groupHref(row.groupId)}>{label.name}</a>
                )}
              </td>
              <td className="mono">{row.starter?.model ?? <span className="t3">none measured</span>}</td>
              {closest ? (
                <td>
                  <span className="mono">{closest.target.model}</span>
                  {named && <span className="t3 prov">{providerLabel(closest.target.provider)}</span>}
                  <span className="t3 num">
                    {'  '}
                    {formatCount(closest.same)} of {formatCount(closest.total)} same
                  </span>
                </td>
              ) : (
                <td className="t3">{row.replayedBeforeTrust ? 'replayed, recordings not trusted yet' : 'not replayed yet'}</td>
              )}
              <td className="r num">{formatCount(row.calls)}</td>
              <td className="r num t2">{formatCount(row.kept)}</td>
              <td className="r t3" title={formatTime(row.lastSeen)}>
                {timeAgo(row.lastSeen, now)}
              </td>
            </tr>
          );
        })}
      </tbody>
    </Table>
  );
}

/** Nothing recorded yet: the lines to point an app here, and that Depth Chart is listening. */
function Empty({ state }: { state: AppState }) {
  const address = `127.0.0.1:${state.port}`;
  return (
    <>
      <TopBar title="Prompts" />
      <div className="body">
        <Blank title="No calls recorded yet">
          <p>Point your app at Depth Chart and use it as usual. Your API key stays in your app.</p>
          <CopyLine text={`OPENAI_BASE_URL=${state.baseUrls.openai}`} label="Copy the OpenAI line" />
          <CopyLine text={`ANTHROPIC_BASE_URL=${state.baseUrls.anthropic}`} label="Copy the Anthropic line" />
          <CopyLine text="depthchart run -- npm start" label="Copy the command" />
          <p className="t3 tip">
            Calls are grouped by prompt. To name a prompt yourself, send the <code>x-depthchart-prompt</code> header with its calls.
          </p>
          <Waiting>Listening on {address}</Waiting>
        </Blank>
      </div>
    </>
  );
}
