import { useState, type ReactNode } from 'react';
import { errorText } from '../format';
import { Button } from './Button';
import { Dialog } from './Dialog';

/**
 * A question asked in the app's own dialog, not the browser's `confirm()`: what will happen,
 * and the one button that does it. The action's button waits while it runs (aria-disabled, so
 * it keeps the focus) and the dialog closes when it is done; if it fails, the reason is said in
 * the dialog. Cancel, Escape and a click outside leave everything as it was.
 */
export function ConfirmDialog({
  title,
  children,
  action,
  onConfirm,
  onClose,
  disabled = false,
}: {
  title: string;
  children: ReactNode;
  /** The button's word: "Keep", "Delete". */
  action: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
  /** Nothing more to do here (the reason is in `children`, or in the error the last try gave): the button is off. */
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const confirm = async () => {
    if (busy || disabled) return;
    setBusy(true);
    try {
      await onConfirm();
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <Dialog title={title} className="confirm" closeOnScrim onClose={onClose}>
      <div className="rows">{children}</div>
      {error && (
        <p className="line err" role="alert">
          {error}
        </p>
      )}
      <div className="foot">
        <span className="note" />
        <Button variant="quiet" data-avoid-focus onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" data-autofocus aria-disabled={busy || disabled} onClick={() => void confirm()}>
          {busy ? `${action}…` : action}
        </Button>
      </div>
    </Dialog>
  );
}
