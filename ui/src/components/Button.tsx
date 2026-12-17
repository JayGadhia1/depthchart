import type { ButtonHTMLAttributes } from 'react';
import { cx } from './cx';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /**
   * `primary` is the text colour turned round, for the one main action of a screen (at
   * most one per screen); `quiet` has no frame, for actions beside a title or in a row.
   */
  variant?: 'default' | 'primary' | 'quiet';
  /** A square button holding only an icon. It needs an `aria-label`. */
  icon?: boolean;
}

export function Button({ variant = 'default', icon = false, type = 'button', className, ...rest }: ButtonProps) {
  return <button type={type} className={cx('btn', variant !== 'default' && variant, icon && 'icon', className)} {...rest} />;
}
