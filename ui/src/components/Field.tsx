import type { ComponentProps, ReactNode } from 'react';
import { cx } from './cx';

/**
 * Controls that belong together in one frame: a provider and a model id, say, with a
 * Remove button at the end. Inside it the controls have no frame of their own. A control's
 * hint and error are tied to it with `fieldControl`.
 */
export function FieldBox({ invalid = false, className, children }: { invalid?: boolean; className?: string; children: ReactNode }) {
  return <div className={cx('field', invalid && 'invalid', className)}>{children}</div>;
}

/** A text field. It takes a `ref`, for giving the focus back to it. */
export function TextInput({ className, ...rest }: ComponentProps<'input'>) {
  return <input className={cx('input', className)} {...rest} />;
}

export function Select({ className, ...rest }: ComponentProps<'select'>) {
  return <select className={cx('input', className)} {...rest} />;
}
