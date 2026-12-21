import { formatCount, groupHref, runHref, shortAgo, type HashHref } from './format.js';
import { promptLabel } from './prompt.js';

/** One place "Go to prompt or run" can take you. */
export interface GoToItem {
  kind: 'prompt' | 'run';
  id: string;
  name: string;
  href: HashHref;
  /** A prompt's call count, or how long ago a run started. */
  meta: string;
  /** A prompt of calls the folder came with: its name is followed by a quiet "not recorded here". */
  notHere?: true;
}

/**
 * Whether a key press opens "Go to prompt or run": K with Cmd on a Mac and with Ctrl
 * elsewhere, and nothing else held. So Ctrl+K stays "delete to the end of the line" in a
 * Mac's text fields, and a shortcut with Shift or Alt stays the browser's. Never while a
 * dialog is open: Go to does not open over another dialog.
 */
export function isGoToShortcut(
  event: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean },
  context: { mac: boolean; dialogOpen: boolean },
): boolean {
  if (context.dialogOpen || event.key.toLowerCase() !== 'k' || event.shiftKey || event.altKey) return false;
  return context.mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/** At most this many results: past it, typing more is quicker than scrolling. */
const LIMIT = 50;

/** 0 when the name starts with the text, 1 when one of its words does, 2 when it is anywhere in it, -1 when it is not. */
function rank(name: string, needle: string): number {
  const text = name.toLocaleLowerCase();
  if (text.startsWith(needle)) return 0;
  if (text.split(/[^\p{L}\p{N}]+/u).some((word) => word.startsWith(needle))) return 1;
  return text.includes(needle) ? 2 : -1;
}

/**
 * The prompts and runs whose names hold `query`, best matches first: a name that starts
 * with it, then one with a word that does, then the rest. Within each, prompts come
 * before runs and each keeps the order it was given in (prompts as the API lists them,
 * runs newest first). With nothing typed, every prompt then every run.
 */
export function goToResults(
  prompts: ReadonlyArray<{ id: string; name: string; calls: number; fromRepository?: true }>,
  runs: ReadonlyArray<{ id: string; groupName: string; createdAt: string }>,
  query: string,
  now: Date,
): GoToItem[] {
  const items: GoToItem[] = [
    ...prompts.map((p): GoToItem => {
      const { name, notHere } = promptLabel(p);
      return { kind: 'prompt', id: p.id, name, href: groupHref(p.id), meta: `${formatCount(p.calls)} ${p.calls === 1 ? 'call' : 'calls'}`, ...(notHere && { notHere: true as const }) };
    }),
    ...runs.map((r): GoToItem => ({ kind: 'run', id: r.id, name: r.groupName, href: runHref(r.id), meta: shortAgo(r.createdAt, now) })),
  ];
  const needle = query.trim().toLocaleLowerCase();
  if (needle === '') return items.slice(0, LIMIT);
  return items
    .map((item, order) => ({ item, order, rank: rank(item.name, needle) }))
    .filter((entry) => entry.rank >= 0)
    // prompts are listed before runs, so `order` already puts a prompt ahead of a run within a rank
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .slice(0, LIMIT)
    .map((entry) => entry.item);
}
