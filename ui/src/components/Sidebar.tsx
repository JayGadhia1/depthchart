import { Fragment } from 'react';
import type { GroupSummary, RunFile } from '../../../src/shared/types';
import { folderName, formatCount, groupHref, runHref, runStateOf, shortAgo, type HashHref } from '../format';
import { promptLabel } from '../prompt';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';
import { Logo } from './Logo';

/**
 * One row of the sidebar's navigation. `path` is the hash route after `#/` ('' is all
 * prompts) and `pages` are the routes on which the row shows as current. `icon` is drawn
 * before the label.
 */
export interface NavItem<Page extends string = string> {
  label: string;
  path: string;
  pages: readonly Page[];
  icon?: IconName;
}

/** Runs listed under "Recent runs". */
const RECENT_RUNS = 5;

/** The key that opens "Go to prompt or run", as this machine writes it. */
const findKey = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K';

/**
 * The sidebar: the project, "Go to prompt or run", the navigation, every prompt with its
 * call count (the prompts of calls the folder came with under "Not recorded here"), and the
 * last few runs with their state. `counts` gives the number shown on
 * a navigation row, by its path. `prompts` and `runs` are null until they have loaded.
 */
export function Sidebar({
  dir,
  nav,
  page,
  counts,
  prompts,
  currentPrompt,
  runs,
  currentRun,
  now,
  onFind,
}: {
  dir: string | null;
  nav: readonly NavItem[];
  page: string;
  counts: Readonly<Record<string, number | undefined>>;
  prompts: readonly GroupSummary[] | null;
  currentPrompt?: string;
  runs: readonly RunFile[] | null;
  currentRun?: string;
  now: Date;
  onFind: () => void;
}) {
  return (
    <aside className="side" aria-label="Sidebar">
      <a className="vault" href="#/" title={dir ?? undefined}>
        <Logo />
        <span className="n">{dir ? folderName(dir) : 'Depth Chart'}</span>
      </a>
      <button type="button" className="find" onClick={onFind} aria-keyshortcuts="Meta+K Control+K">
        <Icon name="search" />
        Go to prompt or run
        <kbd aria-hidden="true">{findKey}</kbd>
      </button>
      <nav className="side-nav" aria-label="Main">
        {nav.map((item) => {
          const href: HashHref = `#/${item.path}`;
          const on = item.pages.includes(page);
          const count = counts[item.path];
          return (
            <a key={item.path} className={cx('row', on && 'on')} href={href} aria-current={on ? 'page' : undefined}>
              {item.icon && <Icon name={item.icon} />}
              <span className="n">{item.label}</span>
              {count !== undefined && <span className="c">{formatCount(count)}</span>}
            </a>
          );
        })}
      </nav>
      {/* this machine's prompts, then those of calls the folder came with, under their own heading: said once, not on each */}
      {[
        { heading: 'Prompts', list: prompts?.filter((prompt) => !prompt.fromRepository) ?? [] },
        { heading: 'Not recorded here', list: prompts?.filter((prompt) => prompt.fromRepository) ?? [] },
      ].map(
        ({ heading, list }) =>
          list.length > 0 && (
            <Fragment key={heading}>
              <h2 className="sec">{heading}</h2>
              {list.map((prompt) => {
                const on = prompt.id === currentPrompt;
                return (
                  <a key={prompt.id} className={cx('row', 'prompt-row', on && 'on')} href={groupHref(prompt.id)} aria-current={on ? 'page' : undefined}>
                    <span className="n">{promptLabel(prompt).name}</span>
                    <span className="c">{formatCount(prompt.calls)}</span>
                  </a>
                );
              })}
            </Fragment>
          ),
      )}
      {runs && runs.length > 0 && (
        <>
          <h2 className="sec">Recent runs</h2>
          {runs.slice(0, RECENT_RUNS).map((run) => {
            const on = run.id === currentRun;
            const state = runStateOf(run.status);
            return (
              <a key={run.id} className={cx('row', 'run-row', on && 'on')} href={runHref(run.id)} aria-current={on ? 'page' : undefined}>
                <span className={cx('dot', state.dot)} title={state.word} aria-hidden="true" />
                <span className="visually-hidden">{state.word}:</span>
                <span className="n">{run.groupName}</span>
                <span className="c" title={new Date(run.createdAt).toLocaleString()}>
                  {shortAgo(run.createdAt, now)}
                </span>
              </a>
            );
          })}
        </>
      )}
    </aside>
  );
}
