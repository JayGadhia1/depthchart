import type { ReactNode } from 'react';
import { Button } from './Button';
import { Icon } from './Icon';

/**
 * Something that happened, as one quiet line: an error, a restart, a refused cancel.
 * With `onDismiss` it gets a Dismiss button. On its own it announces itself to a screen
 * reader; inside a list that is already a live region, pass `announce={false}`.
 */
export function Notice({
  level,
  onDismiss,
  announce = true,
  children,
}: {
  level: 'error' | 'info';
  onDismiss?: () => void;
  announce?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`notice ${level}`} role={announce ? (level === 'error' ? 'alert' : 'status') : undefined}>
      <Icon name={level === 'error' ? 'x' : 'pulse'} />
      <div className="text">{children}</div>
      {onDismiss && (
        <Button variant="quiet" onClick={onDismiss}>
          Dismiss
        </Button>
      )}
    </div>
  );
}
