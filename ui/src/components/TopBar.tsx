import { Fragment, type ReactNode } from 'react';
import { Notices } from './Notices';

/**
 * The top of a screen: where you are on the left, as a breadcrumb ending in the screen's
 * title, and the screen's few actions on the right. Under it go the notices, each a quiet
 * line, and while something runs, a thin progress line. `crumbs` are the links back up,
 * outermost first; each is an `<a>` the screen builds, because links are checked where
 * they are written. `meta` is a few words after the title ("12 minutes ago").
 */
export function TopBar({
  crumbs = [],
  title,
  meta,
  actions,
  progress,
  hideNotice,
}: {
  crumbs?: ReactNode[];
  title: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  progress?: { value: number; max: number; label: string };
  /** Notices this screen says itself, left out of the ones under the bar. */
  hideNotice?: (message: string) => boolean;
}) {
  return (
    <>
      <header className="top">
        <nav className="crumb" aria-label="Breadcrumb">
          {crumbs.map((crumb, index) => (
            <Fragment key={index}>
              {crumb}
              <span className="sep" aria-hidden="true">
                /
              </span>
            </Fragment>
          ))}
          <strong aria-current="page">{title}</strong>
          {meta !== undefined && <span className="t3">{meta}</span>}
        </nav>
        <span className="sp" />
        {actions}
      </header>
      {progress && <progress className="progress" value={progress.value} max={progress.max} aria-label={progress.label} />}
      <Notices hide={hideNotice} />
    </>
  );
}
