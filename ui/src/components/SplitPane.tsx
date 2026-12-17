import type { ReactNode } from 'react';

/** A scrolling pane with a second pane below it: a grid above, and what is picked in it below. */
export function SplitPane({ children, below }: { children: ReactNode; below?: ReactNode }) {
  return (
    <div className="body col">
      <div className="pane">{children}</div>
      {below}
    </div>
  );
}

/** Two columns side by side under a split, each scrolling on its own. */
export function SideBySide({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="diff" aria-label={label}>
      {children}
    </section>
  );
}

/** One column of a side by side: a head (a model id and a few words, then figures at its right end) and what it holds. */
export function Side({ head, aside, children }: { head: ReactNode; aside?: ReactNode; children: ReactNode }) {
  return (
    <div>
      <div className="diff-head">
        {head}
        {aside !== undefined && (
          <>
            <span className="sp" />
            {aside}
          </>
        )}
      </div>
      {children}
    </div>
  );
}
