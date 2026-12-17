import type { ReactNode } from 'react';

/**
 * A list as rows, with a header that stays put while the pane scrolls. Pass `<thead>`
 * and `<tbody>` as children and mark cells with classes: `r` (right-aligned, for a
 * number), `num` (figures of one width), `wide` (the cell that takes the room left and
 * cuts its text short), `t2` and `t3` (quieter text). `label` names the table for a
 * screen reader.
 */
export function Table({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <table className={className} aria-label={label}>
      {children}
    </table>
  );
}
