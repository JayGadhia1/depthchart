import type { ReactNode } from 'react';
import type { HashHref } from '../format';
import { Icon } from './Icon';

/**
 * The pane on the right that shows one thing picked from the list beside it. `actions`
 * sit in its head before Close; `closeHref` is where Close goes (the list on its own).
 */
export function Inspector({ title, actions, closeHref, children }: { title: string; actions?: ReactNode; closeHref: HashHref; children: ReactNode }) {
  return (
    <aside className="insp" aria-label={title}>
      <div className="insp-head">
        {title}
        <span className="sp" />
        {actions}
        <a className="btn icon quiet" href={closeHref} aria-label="Close">
          <Icon name="x" />
        </a>
      </div>
      {children}
    </aside>
  );
}
