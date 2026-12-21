import { useEffect, useMemo, useRef, useState } from 'react';
import type { AppState, BoardRow, BoardString, CallSummary, CompareInfo, CompareMode, GroupSummary, ListedRun, PricedModel } from '../../../src/shared/types';
import { api, isNotFound, type CallDetail } from '../api';
import { Blank } from '../components/Blank';
import { Button } from '../components/Button';
import { CodeBlock } from '../components/CodeBlock';
import { CompareMenu } from '../components/CompareMenu';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Icon } from '../components/Icon';
import { InlineName } from '../components/InlineName';
import { Inspector } from '../components/Inspector';
import { Menu } from '../components/Menu';
import { Meter } from '../components/Meter';
import { Notice } from '../components/Notice';
import { Prop, Props } from '../components/Props';
import { ReplayDialog } from '../components/ReplayDialog';
import { Table } from '../components/Table';
import { Tabs } from '../components/Tabs';
import { TopBar } from '../components/TopBar';
import { Verdict } from '../components/Verdict';
import { changeColumn, changeRangeText, firstLineSuggestion } from '../compare';
import { costDelta, timeDelta, type Delta } from '../comparison';
import { answerTextOf } from '../conversation';
import {
  endpointLabel,
  errorText,
  formatCount,
  formatSeconds,
  formatTime,
  formatTokenPair,
  formatTokens,
  formatUsd,
  groupCallHref,
  groupHref,
  percentText,
  plural,
  providerLabel,
  runHref,
  sharedIds,
  timeAgo,
  TILDE_NOTE,
  type StarterModel,
} from '../format';
import { meterParts } from '../meter';
import { listCatchUp, missingPrompt, promptLabel, runsOfPrompt } from '../prompt';
import { cheaperModel, promptTokens, type PromptTokens, type Suggestion, type TargetDraft } from '../replay';
import { useBoard } from '../useBoard';
import { RunsTable } from './Runs';

export type GroupTab = 'models' | 'calls' | 'runs';

const KEEP_WARNING =
  'This call may contain user data, and any secrets your app put in the request body. Keeping it moves it to depthchart/cases/, which is meant to be committed.';
const DELETE_WARNING = "This prompt's recordings and their replayed answers are deleted. Kept cases stay.";

/** How long a prompt the server has may stay out of the page's list before the page takes it for deleted. */
const LIST_CATCH_UP_MS = 5000;

/** #/call/<id>: finds the call's prompt, then shows it in that prompt's Calls tab. */
export function CallRoute({ id }: { id: string }) {
  const [error, setError] = useState('');
  const [gone, setGone] = useState(false);
  useEffect(() => {
    let current = true;
    api.call(id).then(
      (detail) => current && window.location.replace(groupCallHref(detail.groupId, id)),
      (err) => {
        if (!current) return;
        if (isNotFound(err)) setGone(true);
        else setError(errorText(err));
      },
    );
    return () => {
      current = false;
    };
  }, [id]);
  return (
    <>
      <TopBar crumbs={[<a href="#/">Prompts</a>]} title="Call" />
      {error && <Notice level="error">{error}</Notice>}
      <div className="body">
        {gone ? (
          <Blank title="This call is not here any more">
            <p>
              Its recording was deleted. <a href="#/">All prompts</a>
            </p>
          </Blank>
        ) : (
          !error && <p className="blank t3">Loading…</p>
        )}
      </div>
    </>
  );
}

/** One prompt: the models it was tried on (the depth chart), its calls, and its runs. */
export function Group({
  id,
  tab,
  replay,
  callId,
  state,
  groups,
  groupsError = '',
  runs,
  runsError = '',
  tick,
  boardKey,
  now,
}: {
  id: string;
  tab: GroupTab;
  /** Open the replay dialog over the page (#/group/<id>/replay). */
  replay: boolean;
  /** The call selected in the Calls tab. */
  callId?: string;
  state: AppState | null;
  groups: GroupSummary[] | null;
  /** Why the prompts could not be read, if they could not. */
  groupsError?: string;
  runs: ListedRun[] | null;
  /** Why the runs could not be read, if they could not. */
  runsError?: string;
  tick: number;
  boardKey: string;
  now: Date;
}) {
  const group = groups?.find((g) => g.id === id);
  const [calls, setCalls] = useState<CallSummary[] | null>(null);
  const [error, setError] = useState('');
  const [replaying, setReplaying] = useState(replay);
  /** The models the dialog opens with: the next step's, or none. */
  const [replayWith, setReplayWith] = useState<TargetDraft[] | undefined>(undefined);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [compare, setCompare] = useState<CompareInfo | null>(null);
  const [models, setModels] = useState<PricedModel[] | null>(null);
  /** The server knows nothing of this prompt: its calls were deleted. */
  const [gone, setGone] = useState(false);
  const { rows, error: boardError } = useBoard(boardKey);
  const row = rows?.find((r) => r.groupId === id);
  const promptRuns = runsOfPrompt(runs, id);
  const missing = groups !== null && !group;

  useEffect(() => {
    if (replay) setReplaying(true);
  }, [replay]);

  // Each refresh of the list, for an address the server has and the list has yet to show.
  const refreshed = useRef<(() => void) | null>(null);
  useEffect(() => {
    refreshed.current?.();
  }, [groups]);

  // An address of a prompt that is not in the list: one merged into another opens that one, at the same place.
  useEffect(() => {
    setGone(false);
    if (!missing) return;
    let current = true;
    // the list may bring it yet; if it does, `missing` goes false and this answer is dropped
    const wait = listCatchUp(LIST_CATCH_UP_MS);
    refreshed.current = wait.refreshed;
    const read = (groupId: string) => api.group(groupId).catch((err) => (isNotFound(err) ? null : Promise.reject(err)));
    missingPrompt(id, { tab, replay, ...(callId !== undefined && { callId }) }, read, wait.settled).then(
      (where) => {
        if (!current) return;
        if ('href' in where) window.location.replace(where.href);
        else setGone(true);
      },
      (err) => current && setError(errorText(err)),
    );
    return () => {
      current = false;
      wait.stop();
      refreshed.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, missing]);

  useEffect(() => {
    let current = true;
    api.calls(id).then(
      (list) => current && (setCalls(list), setError('')),
      (err) => current && setError(errorText(err)),
    );
    return () => {
      current = false;
    };
  }, [id, tick]);

  // what the prompt compares, and what each choice would give: again when its runs or calls change
  useEffect(() => {
    let current = true;
    api.compare(id).then(
      (info) => current && setCompare(info),
      () => current && setCompare(null),
    );
    return () => {
      current = false;
    };
  }, [id, boardKey]);

  // the priced models, for the next step
  useEffect(() => {
    api.models().then(
      (list) => setModels(list.models),
      () => setModels([]),
    );
  }, []);

  const starter: StarterModel | null = row?.starter ? { provider: row.starter.provider, model: row.starter.model } : null;
  const tokens = useMemo(() => promptTokens(calls ?? [], starter), [calls, starter?.provider, starter?.model]);
  const next = nextStepFor(starter, row, group, models, tokens);

  if (missing) {
    return (
      <>
        <TopBar crumbs={[<a href="#/">Prompts</a>]} title="Prompt" />
        {error && <Notice level="error">{error}</Notice>}
        <div className="body">
          {gone ? (
            <Blank title="This prompt has no calls any more">
              <p>
                Its recordings were deleted. <a href="#/">All prompts</a>
              </p>
            </Blank>
          ) : (
            !error && <p className="blank t3">Loading…</p>
          )}
        </div>
      </>
    );
  }

  const closeReplay = () => {
    setReplaying(false);
    // the dialog's own address would open it again on a reload
    if (replay) window.location.replace(groupHref(id));
  };

  const openReplay = (targets?: TargetDraft[]) => {
    setReplayWith(targets);
    setReplaying(true);
  };
  const chooseCompare = async (mode: CompareMode) => {
    try {
      setCompare(await api.setCompare(id, mode));
    } catch (err) {
      setError(errorText(err));
    }
  };

  // a prompt of calls the folder came with: its name, then a quiet "not recorded here" after it
  const { name, notHere } = group ? promptLabel(group) : { name: 'Prompt', notHere: false };
  const tabs = [
    { id: 'models', label: 'Models', count: row ? (row.starter ? 1 : 0) + row.strings.length : undefined, href: groupHref(id) },
    { id: 'calls', label: 'Calls', count: group?.calls, href: groupHref(id, 'calls') },
    { id: 'runs', label: 'Runs', count: promptRuns?.length, href: groupHref(id, 'runs') },
  ] as const;

  return (
    <>
      <TopBar
        crumbs={[<a href="#/">Prompts</a>]}
        title={group ? <InlineName groupId={id} name={name} editing={renaming} onEditing={setRenaming} /> : name}
        meta={notHere && !renaming ? 'not recorded here' : undefined}
        actions={
          <>
            {/* the next step, when there is one, is the screen's one main button */}
            <Button variant={next && tab === 'models' ? 'default' : 'primary'} disabled={!group || calls === null || calls.length === 0} onClick={() => openReplay()}>
              <Icon name="play" />
              Replay
            </Button>
            <Menu
              label="More"
              items={[
                { label: 'Rename', onSelect: () => setRenaming(true) },
                { label: 'Delete recordings', onSelect: () => setDeleting(true) },
              ]}
            />
          </>
        }
      />
      {groupsError && groups === null && <Notice level="error">{groupsError}</Notice>}
      {error && <Notice level="error">{error}</Notice>}
      <Tabs label="Prompt" items={tabs} current={tab}>
        {compare && <CompareMenu info={compare} onChoose={(mode) => void chooseCompare(mode)} />}
      </Tabs>
      {tab === 'models' && (
        <ModelsTab
          row={row}
          rows={rows}
          error={boardError}
          group={group}
          now={now}
          compare={compare}
          next={next}
          onReplay={() => openReplay()}
          onReplayNext={next ? () => openReplay([{ provider: next.provider, model: next.model }]) : undefined}
          onCompare={(mode) => void chooseCompare(mode)}
        />
      )}
      {tab === 'calls' && <CallsTab groupId={id} calls={calls} callId={callId} tick={tick} now={now} />}
      {tab === 'runs' && <RunsTab runs={promptRuns} error={runsError} now={now} />}
      {replaying && group && calls && state && (
        <ReplayDialog groupId={id} kind={group.kind} calls={calls} upstreams={state.upstreams} starter={starter} initial={replayWith} demo={state.demo} onClose={closeReplay} />
      )}
      {deleting && (
        <ConfirmDialog title="Delete recordings" action="Delete" onConfirm={() => api.deleteGroupCalls(id).then(() => undefined)} onClose={() => setDeleting(false)}>
          <p>{DELETE_WARNING}</p>
        </ConfirmDialog>
      )}
    </>
  );
}

function DeltaText({ delta }: { delta: Delta | null }) {
  return (
    delta && (
      <span className={`delta ${delta.tone}`} title={delta.estimated ? 'Rests on token counts Depth Chart estimated' : undefined}>
        {delta.text}
      </span>
    )
  );
}

/** The last row of the Models tab: one more model to try. */
function AddRow({ onReplay, columns }: { onReplay: () => void; columns: number }) {
  return (
    <tr className="add-row">
      <td colSpan={columns}>
        <button type="button" className="v" onClick={onReplay}>
          <Icon name="plus" />
          Replay on another model
        </button>
      </td>
    </tr>
  );
}

/**
 * The depth chart for one prompt: the starter; under it, unranked, the starter replayed on
 * itself ("again"), the line the others are read against; then each model tried on it, closest
 * answers first. When some answers differ, a column gives the median share of words (or
 * fields) changed in them. On a prompt nothing has been replayed on, row 2 proposes the next
 * step (`next`): the cheapest priced model of the starter's provider, as the screen's main button.
 */
/**
 * The first thing to try on a prompt nothing has been replayed on: the cheapest priced model of
 * the starter's provider, priced on the prompt's own token counts. None for a prompt of calls the
 * folder came with, whose counts nothing vouches for.
 */
export function nextStepFor(
  starter: StarterModel | null,
  row: BoardRow | undefined,
  group: GroupSummary | undefined,
  models: readonly PricedModel[] | null,
  tokens: PromptTokens | null,
): Suggestion | null {
  if (!starter || !row || row.strings.length > 0 || !models || group?.fromRepository) return null;
  return cheaperModel(starter, models, tokens);
}

export function ModelsTab({
  row,
  rows,
  error,
  group,
  now,
  compare = null,
  next = null,
  onReplay,
  onReplayNext,
  onCompare,
}: {
  row: BoardRow | undefined;
  rows: BoardRow[] | null;
  error: string;
  group: GroupSummary | undefined;
  now: Date;
  compare?: CompareInfo | null;
  next?: Suggestion | null;
  onReplay: () => void;
  onReplayNext?: () => void;
  onCompare?: (mode: CompareMode) => void;
}) {
  const starter = row?.starter ?? null;
  const strings = row?.strings ?? [];
  // where the starter's calls came from: this app, or the folder, as a repository brought them
  const from = group?.fromRepository ? 'came with the folder' : 'recorded from your app';
  const named = sharedIds(starter?.model ?? group?.models[0], strings.map((s) => s.target));
  const showWords = strings.some((s) => s.medianChange !== null);
  const columns = showWords ? 6 : 5;
  const words = changeColumn(compare?.mode ?? 'whole');
  const suggestion = firstLineSuggestion(compare);
  // a cost, or a cost difference, built on estimated token counts carries a ~
  const tilde = Boolean(row && ((starter?.costEstimated && starter.costPer1k !== null) || strings.some((s) => s.costEstimated && s.costPer1k !== null)));
  let rank = 1;
  return (
    <>
      {error && <Notice level="error">{error}</Notice>}
      {suggestion && onCompare && (
        <Notice
          level="info"
          announce={false}
          action={
            <Button variant="quiet" onClick={() => onCompare('first-line')}>
              Compare first line
            </Button>
          }
        >
          {suggestion}
        </Notice>
      )}
      <div className="body">
        <div className="pane">
          <Table label="Models">
            <thead>
              <tr>
                <th>Model</th>
                <th>Answers against the starter's</th>
                {showWords && (
                  <th className="r" title={words.title}>
                    {words.label}
                  </th>
                )}
                <th className="r">Cost per 1,000 calls</th>
                <th className="r">Median time</th>
                <th className="r">Replayed</th>
              </tr>
            </thead>
            <tbody>
              {rows === null && !error ? (
                <tr>
                  <td colSpan={columns} className="none">
                    Loading…
                  </td>
                </tr>
              ) : !row ? (
                <>
                  <tr>
                    <td colSpan={columns} className="none">
                      Nothing measured for this prompt yet.
                    </td>
                  </tr>
                  <AddRow onReplay={onReplay} columns={columns} />
                </>
              ) : (
                row && (
                  <>
                    <tr>
                      <td>
                        <span className="rank">1</span>
                        <span className="mono">{starter?.model ?? group?.models[0] ?? 'no model'}</span>
                        <span className="starter">
                          <Icon name="star" />
                          starter
                        </span>
                      </td>
                      <td className="t3">
                        {starter
                          ? `${from}, ${plural(row.calls, 'call')}${starter.otherModels > 0 ? `, ${plural(starter.otherModels, 'other model')} too` : ''}`
                          : `${from}, ${plural(row.calls, 'call')}, none of them measurable`}
                      </td>
                      {showWords && <td />}
                      {starter?.costPer1k != null ? (
                        <td className="r num">{formatUsd(starter.costPer1k, starter.costEstimated)}</td>
                      ) : (
                        <td className="r t3">no price on file</td>
                      )}
                      <td className="r num">{formatSeconds(starter?.medianMs ?? null)}</td>
                      <td className="r t3" title={formatTime(row.lastSeen)}>
                        {timeAgo(row.lastSeen, now)}
                      </td>
                    </tr>
                    {strings.map((string, index) => (
                      <StringRow
                        key={string.runId + string.target.provider + string.target.model}
                        string={string}
                        rank={string.again ? null : ++rank}
                        named={named[index]}
                        showWords={showWords}
                        starter={starter}
                        now={now}
                      />
                    ))}
                    {next && strings.length === 0 && (
                      <tr className="next">
                        <td>
                          <span className="rank">2</span>
                          <span className="mono">{next.model}</span>
                        </td>
                        <td>
                          <Button variant="primary" onClick={onReplayNext}>
                            <Icon name="play" />
                            Replay on {next.model}
                          </Button>
                        </td>
                        {showWords && <td />}
                        <td className="r num" title={`At list price, with ${row.calls === 1 ? 'this call’s' : `these ${formatCount(row.calls)} calls’`} recorded token counts`}>
                          about {formatUsd(next.costPer1k)}
                          <DeltaText delta={next.delta} />
                        </td>
                        <td className="r t3">–</td>
                        <td className="r t3">not yet</td>
                      </tr>
                    )}
                    <AddRow onReplay={onReplay} columns={columns} />
                  </>
                )
              )}
            </tbody>
          </Table>
          {tilde && <p className="fine">{TILDE_NOTE}</p>}
        </div>
      </div>
    </>
  );
}

/** One model tried on the prompt: ranked, or, for the starter replayed on itself, "again" and unranked. */
function StringRow({
  string,
  rank,
  named,
  showWords,
  starter,
  now,
}: {
  string: BoardString;
  rank: number | null;
  named: boolean;
  showWords: boolean;
  starter: BoardRow['starter'];
  now: Date;
}) {
  const others = meterParts(string).filter((part) => part.kind !== 'same');
  const tried = { costPer1k: string.costPer1k, costEstimated: string.costEstimated, medianMs: string.medianMs };
  return (
    <tr className={string.again ? 'ref' : undefined}>
      <td>
        <span className="rank">{rank ?? ''}</span>
        <a className="mono" href={runHref(string.runId)} title={string.again ? `${string.target.model} replayed: the starter’s own variation` : providerLabel(string.target.provider)}>
          {string.target.model}
        </a>
        {string.again ? <span className="again">again</span> : named && <span className="t3 prov">{providerLabel(string.target.provider)}</span>}
      </td>
      <td>
        <Meter {...string} decorative />
        <span className="num">
          {formatCount(string.same)} of {formatCount(string.total)} same
        </span>
        {others.length > 0 && <span className="t3 num">, {others.map((p) => `${formatCount(p.count)} ${p.label}`).join(', ')}</span>}
      </td>
      {showWords && (
        <td className="r num" title={changeRangeText(string.changeRange)}>
          {string.medianChange === null ? '' : percentText(string.medianChange)}
        </td>
      )}
      {string.costPer1k !== null ? (
        <td className="r num">
          {formatUsd(string.costPer1k, string.costEstimated)}
          <DeltaText delta={costDelta(tried, starter)} />
        </td>
      ) : (
        <td className="r t3">no price on file</td>
      )}
      <td className="r num">
        {formatSeconds(string.medianMs)}
        <DeltaText delta={timeDelta(tried, starter)} />
      </td>
      <td className="r t3" title={formatTime(string.finishedAt)}>
        {timeAgo(string.finishedAt, now)}
      </td>
    </tr>
  );
}

/** The prompt's recorded calls; the one selected is open in the inspector. */
export function CallsTab({ groupId, calls, callId, tick, now }: { groupId: string; calls: CallSummary[] | null; callId?: string; tick: number; now: Date }) {
  // a prompt's calls can span models: then each row says which it used
  const byModel = new Set(calls?.map((call) => call.model)).size > 1;
  const tilde = Boolean(calls?.some((call) => call.usage?.estimated));
  const columns = byModel ? 5 : 4;
  return (
    <div className="body">
      <div className="pane">
        <Table label="Calls">
          <thead>
            <tr>
              <th>First user message</th>
              {byModel && <th>Model</th>}
              <th className="r">In / out</th>
              <th className="r">Time</th>
              <th className="r">Recorded</th>
            </tr>
          </thead>
          <tbody>
            {calls === null && (
              <tr>
                <td colSpan={columns} className="none">
                  Loading…
                </td>
              </tr>
            )}
            {calls?.map((call) => {
              const href = groupCallHref(groupId, call.id);
              return (
                <tr key={call.id} className={call.id === callId ? 'go on' : 'go'} onClick={() => window.location.replace(href)}>
                  <td className="wide">
                    {call.status >= 400 && (
                      <>
                        <Verdict tone="failed">{call.status}</Verdict>{' '}
                      </>
                    )}
                    {call.kept && <span className="t3">kept </span>}
                    <a href={groupCallHref(groupId, call.id)} aria-current={call.id === callId ? 'true' : undefined}>
                      {call.preview || '(no user message)'}
                    </a>
                  </td>
                  {byModel && <td className="mono">{call.model ?? <span className="t3">none given</span>}</td>}
                  <td className="r num t2">{formatTokenPair(call.usage)}</td>
                  <td className="r num t2">{formatSeconds(call.totalMs)}</td>
                  <td className="r t3" title={formatTime(call.recordedAt)}>
                    {timeAgo(call.recordedAt, now)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </Table>
        {tilde && <p className="fine">{TILDE_NOTE}</p>}
      </div>
      {callId && <CallInspector key={callId} groupId={groupId} callId={callId} tick={tick} />}
    </div>
  );
}

const json = (value: unknown) => JSON.stringify(value, null, 2) ?? String(value);

/** One call: its facts, its answer, the request and the response as recorded, and Keep as test case. */
function CallInspector({ groupId, callId, tick }: { groupId: string; callId: string; tick: number }) {
  const [detail, setDetail] = useState<CallDetail | null>(null);
  const [error, setError] = useState('');
  const [keeping, setKeeping] = useState(false);

  const load = () =>
    api.call(callId).then(
      (d) => (setDetail(d), setError('')),
      (err) => setError(isNotFound(err) ? 'This call is not here any more: its recording was deleted.' : errorText(err)),
    );

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [callId, tick]);

  const keep = async () => {
    await api.keep(callId);
    await load();
  };

  const closeHref = groupHref(groupId, 'calls');
  if (!detail) {
    return (
      <Inspector title="Call" closeHref={closeHref}>
        {error ? <Notice level="error">{error}</Notice> : <p className="block t3">Loading…</p>}
      </Inspector>
    );
  }

  const { recording, kept } = detail;
  const answerText = answerTextOf(recording.kind, recording.response.body);
  return (
    <Inspector
      title="Call"
      closeHref={closeHref}
      actions={<KeepAction kept={kept} fromRepository={detail.fromRepository === true} onKeep={() => setKeeping(true)} />}
    >
      {error && <Notice level="error">{error}</Notice>}
      <Props>
        <Prop label="Model" className="mono">
          {recording.model ?? 'none given'}
        </Prop>
        <Prop label="Endpoint">{endpointLabel(recording.kind, recording.response.streamed)}</Prop>
        <Prop label="Status" className={recording.response.status >= 400 ? 'bad' : undefined}>
          {recording.response.status}
        </Prop>
        <Prop label="Tokens" className="num">
          {formatTokens(recording.usage)}
        </Prop>
        <Prop label="Time" className="num">
          {formatSeconds(recording.timing.totalMs)}
        </Prop>
        <Prop label="Recorded">{formatTime(recording.recordedAt)}</Prop>
        {kept && <Prop label="Kept">in depthchart/cases/</Prop>}
      </Props>
      {(recording.usage?.estimated || recording.note) && (
        <section className="block" aria-label="Notes">
          <h3>Notes</h3>
          {/* what ~ means is said once, under the Calls tab's table beside this */}
          {recording.usage?.estimated && <p>For exact token counts on streamed OpenAI chat calls, set stream_options.include_usage in your app.</p>}
          {recording.note && <p>{recording.note}</p>}
        </section>
      )}
      {answerText && <CodeBlock title="Answer" text={answerText} />}
      <CodeBlock title="Request" text={json(recording.request.body)} />
      {recording.response.body !== null && <CodeBlock title="Response" text={json(recording.response.body)} />}
      {recording.response.text !== undefined && <CodeBlock title="Response text" text={recording.response.text} />}
      {keeping && (
        <ConfirmDialog title="Keep as test case" action="Keep" onConfirm={keep} onClose={() => setKeeping(false)}>
          <p>{KEEP_WARNING}</p>
        </ConfirmDialog>
      )}
    </Inspector>
  );
}

/**
 * The call inspector's action: Keep as test case, or why there is none. A call the folder came
 * with says it is not recorded here, which is why it cannot be kept (the server refuses it).
 */
export function KeepAction({ kept, fromRepository, onKeep }: { kept: boolean; fromRepository: boolean; onKeep: () => void }) {
  if (kept) return <span className="t3">Kept as a test case</span>;
  if (fromRepository) return <span className="t3">Not recorded here</span>;
  return (
    <Button variant="quiet" onClick={onKeep}>
      <Icon name="pin" />
      Keep as test case
    </Button>
  );
}

/** The prompt's runs, newest first; each opens its run. */
function RunsTab({ runs, error, now }: { runs: ListedRun[] | null; error: string; now: Date }) {
  return (
    <div className="body">
      <div className="pane">
        <RunsTable runs={runs} error={error} now={now} withPrompt={false} />
      </div>
    </div>
  );
}
