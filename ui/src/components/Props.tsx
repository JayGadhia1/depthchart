import type { ReactNode } from 'react';

/** Facts as a two-column list: a quiet name, then its value. Children are `Prop`s. */
export function Props({ children }: { children: ReactNode }) {
  return <dl className="props">{children}</dl>;
}

/** One fact. `className` goes on the value: `mono` for a model id, `num` for figures. */
export function Prop({ label, className, children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <>
      <dt>{label}</dt>
      <dd className={className}>{children}</dd>
    </>
  );
}
