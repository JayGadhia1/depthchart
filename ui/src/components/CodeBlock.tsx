import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from './Button';
import { Icon } from './Icon';

/** An icon button that copies `text`. Its label says Copied for a moment after. */
export function CopyButton({ text, label = 'Copy', bordered = false }: { text: string; label?: string; bordered?: boolean }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      // the clipboard is not available: the text can still be selected
    }
  };
  const name = copied ? 'Copied' : label;
  return (
    <Button variant={bordered ? 'default' : 'quiet'} icon aria-label={name} title={name} onClick={() => void copy()}>
      <Icon name="copy" />
    </Button>
  );
}

/**
 * A titled block of text that is shown as it is: an answer, a request, a response. The
 * text is recorded content, so it is only ever a child of <pre>, never markup.
 */
export function CodeBlock({ title, text, actions, children }: { title: string; text?: string; actions?: ReactNode; children?: ReactNode }) {
  return (
    <section className="block" aria-label={title}>
      <h3>
        {title}
        <span className="sp" />
        {actions}
        {text !== undefined && <CopyButton text={text} label={`Copy the ${title.toLowerCase()}`} />}
      </h3>
      {text !== undefined && <pre>{text}</pre>}
      {children}
    </section>
  );
}
