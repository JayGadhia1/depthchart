import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from './cx';
import { Icon } from './Icon';

export interface MenuItem {
  label: string;
  onSelect: () => void;
  /** A choice of one: the item is a radio, ticked when true. */
  checked?: boolean;
  /** A few quiet words at the item's right end: what the choice would give. */
  aside?: string;
  /** Shown, but not a choice now; its aside says why. */
  disabled?: boolean;
}

/**
 * A button and the short menu it opens, placed from the button's box (components.css): the
 * "more" button at the right of a top bar by default, or, with `trigger`, a quiet button that
 * shows the choice in force (the Compare choice in a tab row, `className="cmp"`, which anchors
 * its own menu). Arrow keys move through the items, Escape closes it and gives the focus back
 * to the button, and a click anywhere else, a scroll or a change of the window's size closes it.
 */
export function Menu({
  label,
  items,
  trigger,
  triggerLabel,
  className,
}: {
  label: string;
  items: readonly MenuItem[];
  /** The button's own content; without it, the "more" icon. */
  trigger?: ReactNode;
  /** What a screen reader calls a button with `trigger`: the menu's name and the choice in force. */
  triggerLabel?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const radio = items.some((item) => item.checked !== undefined);

  const entries = () => [...(list.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)') ?? [])];

  useEffect(() => {
    if (!open) return;
    const all = entries();
    (all.find((entry) => entry.getAttribute('aria-checked') === 'true') ?? all[0])?.focus({ preventScroll: true });
    const away = (event: MouseEvent) => {
      if (!list.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) setOpen(false);
    };
    // the menu is placed where its button was: once anything scrolls or the window changes, it closes
    const shut = () => setOpen(false);
    document.addEventListener('mousedown', away);
    window.addEventListener('scroll', shut, true);
    window.addEventListener('resize', shut);
    return () => {
      document.removeEventListener('mousedown', away);
      window.removeEventListener('scroll', shut, true);
      window.removeEventListener('resize', shut);
    };
  }, [open]);

  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const all = entries();
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      all[(at + step + all.length) % all.length]?.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    } else if (event.key === 'Tab') {
      setOpen(false);
    }
  };

  return (
    <div className={cx('menu', className)}>
      <button
        ref={button}
        type="button"
        className={trigger ? 'btn quiet' : 'btn icon quiet'}
        aria-label={trigger ? triggerLabel : label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
      >
        {trigger ?? <Icon name="more" />}
      </button>
      {open && (
        <ul ref={list} className="menu-pop" role="menu" aria-label={label} onKeyDown={onKeyDown}>
          {items.map((item) => (
            <li key={item.label} role="none">
              <button
                type="button"
                role={radio ? 'menuitemradio' : 'menuitem'}
                aria-checked={radio ? Boolean(item.checked) : undefined}
                disabled={item.disabled}
                tabIndex={-1}
                onClick={() => {
                  setOpen(false);
                  // the item is about to go: give the focus back to the button first, so a dialog the item opens returns it there
                  button.current?.focus();
                  item.onSelect();
                }}
              >
                {radio && <span className="ck">{item.checked && <Icon name="check" />}</span>}
                {item.label}
                {item.aside !== undefined && <span className="aside">{item.aside}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
