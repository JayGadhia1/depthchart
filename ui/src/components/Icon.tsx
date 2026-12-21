import type { ReactNode } from 'react';
import { cx } from './cx';

/**
 * The icon set: small line drawings on a 16-unit grid. Each is drawn inline, not referenced
 * from a sprite or set in an icon font, so the page loads nothing for them and the
 * stylesheet can colour them through `currentColor`.
 */
const DRAWINGS = {
  search: (
    <>
      <circle cx="7" cy="7" r="4.5" />
      <path d="m10.5 10.5 3 3" />
    </>
  ),
  chev: <path d="m4.5 6 3.5 3.5L11.5 6" />,
  chevr: <path d="m6 4.5 3.5 3.5L6 11.5" />,
  check: <path d="m3.5 8.5 3 3 6-7" />,
  doc: <path d="M4 2.5h5l3 3v8H4zM9 2.5v3h3" />,
  cols: (
    <>
      <rect x="2.5" y="3" width="11" height="10" rx="1.5" />
      <path d="M6.5 3v10M10 3v10" />
    </>
  ),
  pulse: <path d="M1.5 8h3l2-4.5 3 9 2-4.5h3" />,
  play: <path d="M5.5 3.5v9l7-4.5z" />,
  plus: <path d="M8 3.5v9M3.5 8h9" />,
  x: <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />,
  more: (
    <>
      <circle cx="3.5" cy="8" r=".6" />
      <circle cx="8" cy="8" r=".6" />
      <circle cx="12.5" cy="8" r=".6" />
    </>
  ),
  eq: <path d="M4 6h8M4 10h8" />,
  neq: <path d="M4 6h8M4 10h8M10.5 3.5l-5 9" />,
  flag: <path d="M4 14V2.5M4 3h7.5l-1.8 3 1.8 3H4" />,
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M3.5 10.5h-.5a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h6A1.5 1.5 0 0 1 10.5 3v.5" />
    </>
  ),
  star: <path d="m8 1.8 1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z" />,
  pin: <path d="M4 2.5h8v11l-4-2.5-4 2.5z" />,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof DRAWINGS;

/** One icon. It is decoration: whatever it stands for is said in text beside it or in its control's label. */
export function Icon({ name, className }: { name: IconName; className?: string }) {
  return (
    <svg
      className={cx('i', className)}
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {DRAWINGS[name]}
    </svg>
  );
}
