import { useEffect, useId, useRef, useState } from 'react';
import { api } from '../api';
import { errorText } from '../format';
import { renameReady } from '../prompt';

/** A prompt name has at most this many characters (src/group/grouper.ts). */
const MAX_NAME = 80;

/**
 * The prompt's name, in the top bar, renamed where it is: a click (or Rename in the ⋯ menu, with
 * `editing`) turns it into a field; Enter saves, Escape cancels, and leaving the field saves.
 * A default name cut short ends in "…", which the field leaves off. Only a changed name is sent
 * (renameReady), to the same API call as before.
 */
export function InlineName({
  groupId,
  name,
  editing,
  onEditing,
}: {
  groupId: string;
  name: string;
  editing: boolean;
  onEditing: (editing: boolean) => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const start = name.replace(/…$/, '');
  const [value, setValue] = useState(start);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  /** The name just saved, shown until the list brings it. */
  const [saved, setSaved] = useState<string | null>(null);
  /** Set once the field is closing: its blur, as it goes, neither saves nor cancels again. */
  const closing = useRef(false);

  useEffect(() => setSaved(null), [name]);
  useEffect(() => {
    if (!editing) return;
    closing.current = false;
    setValue(start);
    setError('');
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.select();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  const done = () => {
    closing.current = true;
    setError('');
    onEditing(false);
  };
  const save = async () => {
    // nothing typed, or the same name: nothing to send
    if (value.trim() === start.trim() || !renameReady(value, name, saving)) return done();
    setSaving(true);
    try {
      const summary = await api.rename(groupId, value);
      setSaved(summary.name);
      done();
    } catch (err) {
      setError(errorText(err));
      input.current?.focus();
    } finally {
      setSaving(false);
    }
  };

  if (!editing) {
    return (
      <button type="button" className="name" title="Rename" onClick={() => onEditing(true)}>
        {saved ?? name}
      </button>
    );
  }
  return (
    <>
      <input
        ref={input}
        id={id}
        className="rename"
        aria-label="Prompt name"
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? `${id}-error` : `${id}-hint`}
        value={value}
        maxLength={MAX_NAME}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => (setValue(e.target.value), setError(''))}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            void save();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            done();
          }
        }}
        onBlur={() => {
          // a failed save keeps the field, with its reason, until Escape
          if (!closing.current && !error && !saving) void save();
        }}
      />
      {error ? (
        <span className="hint err" id={`${id}-error`} role="alert">
          {error}
        </span>
      ) : (
        <span className="hint" id={`${id}-hint`}>
          <kbd>↵</kbd> save <kbd>esc</kbd> cancel
        </span>
      )}
    </>
  );
}
