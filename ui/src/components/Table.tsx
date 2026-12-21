import { useEffect, useRef, type ReactNode, type RefObject } from 'react';

/**
 * A list as rows, with a header that stays put while the pane scrolls. Pass `<thead>`
 * and `<tbody>` as children and mark cells with classes: `r` (right-aligned, for a
 * number), `num` (figures of one width), `wide` (the cell that takes the room left and
 * cuts its text short), `t2` and `t3` (quieter text). `label` names the table for a
 * screen reader. When the table is wider than its pane, the pane scrolls sideways and its
 * cut edge fades (useCutEdges), so it shows there is more.
 */
export function Table({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  const table = useRef<HTMLTableElement>(null);
  useCutEdges(table);
  return (
    <table ref={table} className={className} aria-label={label}>
      {children}
    </table>
  );
}

/**
 * Marks the pane that holds a table `cut-r` while more of it lies past the pane's right edge,
 * and `cut-l` while some is scrolled past its left one; components.css fades that edge. Classes
 * only: the page may set no style from the code.
 */
function useCutEdges(table: RefObject<HTMLTableElement | null>) {
  useEffect(() => {
    const pane = table.current?.closest<HTMLElement>('.pane');
    if (!pane) return;
    const update = () => {
      const more = pane.scrollWidth - pane.clientWidth;
      pane.classList.toggle('cut-r', more > 1 && pane.scrollLeft < more - 1);
      pane.classList.toggle('cut-l', more > 1 && pane.scrollLeft > 1);
    };
    update();
    pane.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(pane);
    if (table.current) observer?.observe(table.current);
    return () => {
      pane.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      observer?.disconnect();
      pane.classList.remove('cut-r', 'cut-l');
    };
  }, [table]);
}
