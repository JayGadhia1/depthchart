import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { focusAfterLoss, modals, type PageElement } from '../modal';
import { cx } from './cx';

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const isDisabled = (element: Element | null) => element instanceof HTMLElement && element.matches(':disabled');

/**
 * A dialog over the app, drawn at the end of the page's body. While it is the top dialog
 * everything else is inert (modal.ts keeps the stack), so neither Tab nor a click can
 * reach what is behind it; Tab wraps from its last control to its first; Escape closes it
 * wherever the focus is; and when the control that had the focus goes away or is
 * disabled, the control now in its place takes the focus, never one marked
 * `data-avoid-focus` (Cancel, which a second Enter would press). A control that is only
 * busy should be `aria-disabled` rather than disabled, so that it keeps the focus. On
 * closing, the focus goes back to whatever opened it. The control marked `data-autofocus`
 * gets the focus first, else the first control. Give it a `title` (shown) or a `label`
 * (read out only).
 */
export function Dialog({
  title,
  label,
  sub,
  className,
  closeOnScrim = false,
  onClose,
  children,
}: {
  title?: ReactNode;
  label?: string;
  sub?: ReactNode;
  className?: string;
  /** Close on a click outside it. Off for a dialog whose choices a stray click would lose. */
  closeOnScrim?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const scrim = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  /** Where in the dialog's controls the focus last was, to put it back near there. */
  const lastAt = useRef(0);
  const titleId = useId();
  const close = useRef(onClose);
  close.current = onClose;

  const controls = () => [...(ref.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
  const isTop = () => scrim.current !== null && modals.isTop(scrim.current as PageElement);
  const recover = () => {
    const target = focusAfterLoss(controls(), lastAt.current, (control) => control.hasAttribute('data-avoid-focus')) ?? ref.current;
    target?.focus();
  };

  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const self = scrim.current as PageElement | null;
    const pop = self ? modals.push(self, document.body.children as unknown as Iterable<PageElement>) : () => undefined;
    const first = ref.current?.querySelector<HTMLElement>('[data-autofocus]') ?? controls()[0] ?? ref.current;
    first?.focus();

    // only the top dialog hears Escape: one under it stays open
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !self || !modals.isTop(self)) return;
      event.preventDefault();
      close.current();
    };
    // focus that lands outside the top dialog (on the body, after a click on the scrim) comes back
    const onFocusIn = (event: FocusEvent) => {
      if (!isTop()) return;
      const target = event.target as Node | null;
      if (ref.current && target && ref.current.contains(target)) {
        const at = controls().indexOf(target as HTMLElement);
        if (at >= 0) lastAt.current = at;
      } else recover();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('focusin', onFocusIn);
      pop();
      before?.focus();
    };
  }, []);

  // after each change: the control that had the focus may have been removed or disabled
  useEffect(() => {
    const active = document.activeElement;
    if (!ref.current || !isTop()) return;
    if (!active || active === document.body || !ref.current.contains(active) || isDisabled(active)) recover();
  });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // a held Enter does not press whatever takes the focus next (Run, after Estimate)
    if (event.key === 'Enter' && event.repeat) return event.preventDefault();
    if (event.key !== 'Tab') return;
    const all = controls();
    if (all.length === 0) return event.preventDefault();
    const first = all[0];
    const last = all[all.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return createPortal(
    <div
      ref={scrim}
      className="scrim"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return;
        // a click on the scrim does not take the focus out of the dialog
        event.preventDefault();
        if (closeOnScrim) close.current();
      }}
    >
      <div
        ref={ref}
        className={cx('dialog', className)}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        aria-label={title ? undefined : label}
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        {title && <h2 id={titleId}>{title}</h2>}
        {sub && <p className="sub">{sub}</p>}
        {children}
      </div>
    </div>,
    document.body,
  );
}
