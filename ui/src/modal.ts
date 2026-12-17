/**
 * The dialogs open at once, bottom to top. Only the top one is live: everything else on
 * the page (the app, and any dialog under it) is inert, so it takes no focus or clicks and
 * is hidden from a screen reader. A dialog closing takes `inert` off only what this stack
 * put on, and only when no dialog is left; an element that was inert before stays so.
 */
export function createModalStack<T extends { inert: boolean }>() {
  const open: T[] = [];
  /** What the stack made inert, to give back when the last dialog closes. */
  const changed = new Set<T>();

  const apply = (all: Iterable<T>) => {
    const top = open[open.length - 1];
    for (const element of all) {
      if (element === top) {
        if (changed.delete(element)) element.inert = false;
      } else if (!element.inert) {
        element.inert = true;
        changed.add(element);
      }
    }
  };

  return {
    /** Opens `dialog` on top of the others; `all` is everything on the page, the dialogs among it. Returns what closes it. */
    push(dialog: T, all: Iterable<T>): () => void {
      open.push(dialog);
      apply(all);
      return () => {
        const at = open.indexOf(dialog);
        if (at >= 0) open.splice(at, 1);
        if (open.length > 0) return apply(all);
        for (const element of changed) element.inert = false;
        changed.clear();
      };
    },
    /** Whether `dialog` is the one on top: the only one that hears Escape and keeps the focus. */
    isTop: (dialog: T) => open[open.length - 1] === dialog,
  };
}

/** An element of the page; every browser the app supports has `inert`, though the type library here does not name it. */
export type PageElement = HTMLElement & { inert: boolean };

/** The page's one stack of open dialogs. */
export const modals = createModalStack<PageElement>();

/**
 * Where the focus goes when the control that had it inside a dialog is gone or was
 * disabled: the control now at its place in `controls`, or failing that the nearest one
 * after it, then before it. A control `avoid` says no to (Cancel, which a second Enter
 * would press) never gets it; null when no control is left, and the dialog takes the focus.
 */
export function focusAfterLoss<T>(controls: readonly T[], lostAt: number, avoid: (control: T) => boolean = () => false): T | null {
  if (controls.length === 0) return null;
  const at = Math.max(0, Math.min(lostAt, controls.length - 1));
  for (let i = at; i < controls.length; i++) if (!avoid(controls[i])) return controls[i];
  for (let i = at - 1; i >= 0; i--) if (!avoid(controls[i])) return controls[i];
  return null;
}
