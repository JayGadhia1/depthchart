import type { ReactNode } from 'react';
import type { Tone } from '../run';
import { Icon, type IconName } from './Icon';

const LOOK: Record<Tone, { className: string; icon: IconName | null }> = {
  same: { className: 'same', icon: 'eq' },
  differs: { className: 'differs', icon: 'neq' },
  flagged: { className: 'flag', icon: 'flag' },
  failed: { className: 'fail', icon: 'x' },
  // not replayed, not measured, waiting: said in grey, with no glyph
  neutral: { className: 'none', icon: null },
};

/**
 * How an answer compares, as its word with a small glyph of its own in its colour:
 * same (grey, =), differs (blue, ≠), flagged (orange, a flag), failed (red, ×). The glyph
 * means nothing reads by colour alone. `children` is the word, and anything after it.
 */
export function Verdict({ tone, title, children }: { tone: Tone; title?: string; children: ReactNode }) {
  const { className, icon } = LOOK[tone];
  return (
    <span className={`v ${className}`} title={title}>
      {icon && <Icon name={icon} />}
      {children}
    </span>
  );
}
