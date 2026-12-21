import { useMemo } from 'react';
import { diffWords } from '../diff';

/**
 * `to`, with the words that changed from `from` marked the way a code diff marks them:
 * words only `to` has in <ins>, words only `from` has in <del>. With `side="from"` it is
 * `from` that is shown, with only its removed words marked. Each side is shown exactly
 * as it was written, its own spaces and line breaks included. Both texts are recorded
 * content, so they are only ever children of elements, never markup. `code` sets it as
 * code (a tool call's arguments) rather than as an answer; `inline` gives the words alone, for
 * an answer that holds more than the part compared.
 */
export function DiffText({ from, to, side = 'to', code = false, inline = false }: { from: string; to: string; side?: 'from' | 'to'; code?: boolean; inline?: boolean }) {
  const parts = useMemo(() => diffWords(from, to), [from, to]);
  const shown = parts
    .filter((part) => (side === 'to' ? part.kind !== 'removed' : part.kind !== 'added'))
    .map((part) => (side === 'from' && part.from !== undefined ? { ...part, text: part.from } : part))
    .filter((part) => part.text !== '');
  const body = shown.map((part, index) =>
    part.kind === 'added' ? <ins key={index}>{part.text}</ins> : part.kind === 'removed' ? <del key={index}>{part.text}</del> : <span key={index}>{part.text}</span>,
  );
  // `inline`: the marked words alone, inside an answer that holds more (its first line, say)
  if (inline) return <>{body}</>;
  return code ? <pre>{body}</pre> : <p className="answer">{body}</p>;
}
