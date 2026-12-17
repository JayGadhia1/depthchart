import type { ReactNode } from 'react';
import { CopyButton } from './CodeBlock';

/** Where a list will be once there is something in it: a title, one line, and what to do. */
export function Blank({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="blank">
      <h2>{title}</h2>
      {children}
    </div>
  );
}

/** A line to copy, with its Copy button. */
export function CopyLine({ text, label }: { text: string; label: string }) {
  return (
    <div className="line">
      <pre>{text}</pre>
      <CopyButton text={text} label={label} bordered />
    </div>
  );
}

/** "Listening on …", with a dot that blinks while nothing has arrived. */
export function Waiting({ children }: { children: ReactNode }) {
  return (
    <div className="wait">
      <span className="dot ok" aria-hidden="true" />
      {children}
    </div>
  );
}
