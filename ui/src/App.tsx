import { useEffect, useRef, useState } from 'react';
import type { AppState, GroupSummary, ListedRun, RunEvent } from '../../src/shared/types';
import { api, subscribe } from './api';
import { cx } from './components/cx';
import { DemoBar } from './components/DemoBar';
import { GoTo } from './components/GoTo';
import { isGoToShortcut } from './goto';
import { NoticesContext, type NoticeItem } from './components/Notices';
import { Sidebar, type NavItem } from './components/Sidebar';
import { StatusBar } from './components/StatusBar';
import { Notice } from './components/Notice';
import { errorText, STOPPED } from './format';
import { CallRoute, Group, type GroupTab } from './pages/Group';
import { Home } from './pages/Home';
import { Run } from './pages/Run';
import { Runs } from './pages/Runs';
import { Status } from './pages/Status';
import { createRefetcher, withRunEvent, type Refetcher } from './run';
import { outdatedNotice } from './trust';

type Route =
  | { page: 'home' }
  | { page: 'group'; id: string; tab: GroupTab; replay: boolean; callId?: string }
  | { page: 'call'; id: string }
  | { page: 'runs' }
  | { page: 'run'; id: string; callId?: string }
  | { page: 'status' };

/** The sidebar's navigation. A new page adds one line here, and its route to `Route` and `parseHash`. */
const NAV: ReadonlyArray<NavItem<Route['page']>> = [
  { label: 'All prompts', path: '', pages: ['home'], icon: 'doc' },
  { label: 'All runs', path: 'runs', pages: ['runs'], icon: 'cols' },
  { label: 'Status', path: 'status', pages: ['status'], icon: 'pulse' },
];

export function parseHash(hash: string): Route {
  const [, page, rawId, rawRest, rawMore] = hash.replace(/^#/, '').split('/');
  let id = '';
  let rest = '';
  let more = '';
  try {
    id = decodeURIComponent(rawId ?? '');
    rest = decodeURIComponent(rawRest ?? '');
    more = decodeURIComponent(rawMore ?? '');
  } catch {
    // an unreadable id falls back to the home page
  }
  if (page === 'group' && id) {
    const tab: GroupTab = rest === 'calls' || rest === 'runs' ? rest : 'models';
    return { page: 'group', id, tab, replay: rest === 'replay', ...(tab === 'calls' && more && { callId: more }) };
  }
  if (page === 'call' && id) return { page: 'call', id };
  if (page === 'runs') return { page: 'runs' };
  if (page === 'run' && id) return rest ? { page: 'run', id, callId: rest } : { page: 'run', id };
  if (page === 'status') return { page: 'status' };
  return { page: 'home' };
}

const MAX_NOTICES = 20;

export function App() {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  const [state, setState] = useState<AppState | null>(null);
  /** Bumped whenever the server says calls or groups changed; lists refetch on it. */
  const [tick, setTick] = useState(0);
  const [notices, setNotices] = useState<NoticeItem[]>([]);
  /** Whether the server still answers: once it has stopped, the page says so, and nothing looks live. */
  const [connected, setConnected] = useState(true);
  /** The latest event of each replay run. Kept apart from `tick`: a run sends one per answer. */
  const [runEvents, setRunEvents] = useState<ReadonlyMap<string, RunEvent>>(() => new Map());
  const [groups, setGroups] = useState<GroupSummary[] | null>(null);
  const [runs, setRuns] = useState<ListedRun[] | null>(null);
  /** Why the prompts or the runs could not be read; a 401 says to reload the page. */
  const [groupsError, setGroupsError] = useState('');
  const [runsError, setRunsError] = useState('');
  const [finding, setFinding] = useState(false);
  /** For "2 min ago": moved on every half minute so such times stay true while the page is open. */
  const [now, setNow] = useState(() => new Date());
  const nextNoticeId = useRef(1);

  const addNotice = (level: NoticeItem['level'], message: string) => {
    const notice = { id: nextNoticeId.current++, level, message };
    setNotices((list) => [...list, notice].slice(-MAX_NOTICES));
  };
  const dismiss = (id: number) => setNotices((list) => list.filter((n) => n.id !== id));

  useEffect(() => {
    const onHash = () => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);

  // Cmd+K on a Mac, Ctrl+K elsewhere, opens "Go to prompt or run" (goto.ts says when)
  useEffect(() => {
    const mac = /Mac|iPhone|iPad/.test(navigator.platform);
    const onKey = (event: KeyboardEvent) => {
      const dialogOpen = document.querySelector('[role="dialog"][aria-modal="true"]') !== null;
      if (!isGoToShortcut(event, { mac, dialogOpen })) return;
      event.preventDefault();
      setFinding(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(
    () =>
      subscribe((event) => {
        if (event.type === 'state') setState(event.state);
        else if (event.type === 'notice') addNotice(event.level, event.message);
        else if (event.type === 'run') setRunEvents((events) => withRunEvent(events, event));
        else setTick((n) => n + 1);
      }, setConnected),
    [],
  );

  useEffect(() => {
    api.state().then(setState, () => {
      // the status bar stays on its last value; the next event retries
    });
  }, [tick]);

  // once every call the folder came with is trusted, the start-up notice about them is no longer so
  const fromRepository = state?.fromRepository;
  useEffect(() => {
    if (fromRepository === 0) setNotices((list) => (list.some((n) => outdatedNotice(n.message, 0)) ? list.filter((n) => !outdatedNotice(n.message, 0)) : list));
  }, [fromRepository, notices.length]);

  useEffect(() => {
    let current = true;
    api.groups().then(
      (list) => current && (setGroups(list), setGroupsError('')),
      // the sidebar keeps its last list; the next change retries
      (err) => current && setGroupsError(errorText(err)),
    );
    return () => {
      current = false;
    };
  }, [tick]);

  // The runs list: again at once when a run starts or ends; while one goes, at most once a second
  // as its answers arrive (its counts of answers, failures and requests sent move), and every 5
  // seconds while nothing arrives (a replay from the command line sends this page no events).
  const runStatuses = [...runEvents.values()].map((e) => `${e.runId}:${e.status}`).join(' ');
  const runsFetch = useRef<Refetcher | null>(null);
  useEffect(() => {
    let current = true;
    const refetch = createRefetcher(() =>
      api.runs().then(
        (list) => {
          if (current) (setRuns(list), setRunsError(''));
        },
        (err) => {
          if (current) setRunsError(errorText(err));
        },
      ),
    );
    runsFetch.current = refetch;
    refetch.load();
    return () => {
      current = false;
      refetch.stop();
    };
  }, []);
  const firstStatuses = useRef(true);
  useEffect(() => {
    // the first fetch is the one above
    if (firstStatuses.current) {
      firstStatuses.current = false;
      return;
    }
    runsFetch.current?.final();
  }, [runStatuses]);
  useEffect(() => {
    if ([...runEvents.values()].some((e) => e.status === 'running')) runsFetch.current?.poke();
  }, [runEvents]);
  // prompts regrouped (trusted, merged, renamed): the prompt that holds each run may be another now
  const firstTick = useRef(true);
  useEffect(() => {
    if (firstTick.current) {
      firstTick.current = false;
      return;
    }
    runsFetch.current?.poke();
  }, [tick]);
  const anyRunning = runs?.some((run) => run.status === 'running') ?? false;
  useEffect(() => {
    runsFetch.current?.watch(anyRunning);
  }, [anyRunning]);

  const toggleRecording = async () => {
    if (!state) return;
    try {
      setState(await api.setRecording(!state.recording));
    } catch (err) {
      addNotice('error', errorText(err));
    }
  };

  /** What the board's figures depend on: calls arriving, and runs starting or ending. */
  const boardKey = `${tick}|${runStatuses}`;

  return (
    <NoticesContext.Provider value={{ notices, dismiss }}>
      <div className={cx('app', state?.demo && 'demo')}>
        {state?.demo && <DemoBar />}
        <Sidebar
          dir={state?.dir ?? null}
          nav={NAV}
          page={route.page}
          counts={{ '': groups?.length, runs: runs?.length }}
          prompts={groups}
          currentPrompt={route.page === 'group' ? route.id : undefined}
          runs={runs}
          currentRun={route.page === 'run' ? route.id : undefined}
          now={now}
          onFind={() => setFinding(true)}
        />
        <main className="main">
          {!connected && (
            <Notice level="error" announce>
              {STOPPED}
            </Notice>
          )}
          {route.page === 'home' && <Home state={state} prompts={groups} boardKey={boardKey} now={now} />}
          {route.page === 'group' && (
            <Group
              key={route.id}
              id={route.id}
              tab={route.tab}
              replay={route.replay}
              callId={route.callId}
              state={state}
              groups={groups}
              groupsError={groupsError}
              runs={runs}
              runsError={runsError}
              tick={tick}
              boardKey={boardKey}
              now={now}
            />
          )}
          {route.page === 'call' && <CallRoute id={route.id} />}
          {route.page === 'runs' && <Runs runs={runs} error={runsError} events={runEvents} now={now} />}
          {route.page === 'run' && <Run id={route.id} callId={route.callId} event={runEvents.get(route.id)} now={now} />}
          {route.page === 'status' && (
            <Status state={state} changes={`${boardKey}|${notices.at(-1)?.id ?? 0}`} now={now} />
          )}
        </main>
        <StatusBar state={state} stopped={!connected} onToggleRecording={toggleRecording} />
      </div>
      {finding && <GoTo prompts={groups ?? []} runs={runs ?? []} onClose={() => setFinding(false)} />}
    </NoticesContext.Provider>
  );
}
