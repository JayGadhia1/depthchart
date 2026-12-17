import type { ReactNode } from 'react';
import type { HashHref } from '../format';
import { cx } from './cx';

/**
 * One tab. With `href` it is a link to another view (a prompt's Models, Calls, Runs);
 * without, a button that shows a part of the same view (a run's rows by kind).
 */
export interface TabItem {
  id: string;
  label: string;
  count?: number;
  href?: HashHref;
}

/** The row of small pill tabs under the top bar. `children` sit at its right end. */
export function Tabs({
  label,
  items,
  current,
  onSelect,
  children,
}: {
  label: string;
  items: readonly TabItem[];
  current: string;
  onSelect?: (id: string) => void;
  children?: ReactNode;
}) {
  return (
    <nav className="tabs" aria-label={label}>
      {items.map((item) => {
        const on = item.id === current;
        const inner = (
          <>
            {item.label}
            {item.count !== undefined && <span className="c">{item.count}</span>}
          </>
        );
        return item.href ? (
          <a key={item.id} className={cx('tab', on && 'on')} href={item.href} aria-current={on ? 'page' : undefined}>
            {inner}
          </a>
        ) : (
          <button key={item.id} type="button" className={cx('tab', on && 'on')} aria-pressed={on} onClick={() => onSelect?.(item.id)}>
            {inner}
          </button>
        );
      })}
      {children && (
        <>
          <span className="sp" />
          {children}
        </>
      )}
    </nav>
  );
}
