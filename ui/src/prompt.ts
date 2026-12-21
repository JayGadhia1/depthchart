import type { GroupSummary, ListedRun } from '../../src/shared/types.js';
import { groupCallHref, groupHref, type HashHref } from './format.js';

/**
 * Whether a rename may be sent: there is a name, it is not the one the prompt has, and
 * no rename is on its way. Enter and the Save button both ask this, so neither can send
 * an empty name or the same one twice.
 */
export function renameReady(name: string, current: string, saving: boolean): boolean {
  const next = name.trim();
  return !saving && next !== '' && next !== current.trim();
}

/** A prompt's runs: those whose calls it holds now, which after a merge includes the runs of the prompt merged into it. */
export const runsOfPrompt = <T extends ListedRun>(runs: readonly T[] | null, id: string): T[] | null => runs?.filter((run) => run.heldBy === id) ?? null;

/** Where on a prompt's page an address points. */
export interface PromptPlace {
  tab: 'models' | 'calls' | 'runs';
  replay: boolean;
  callId?: string;
}

/** The same place on the prompt that `into` names: an old address of a merged prompt opens it there. */
export function followMerge(into: string, at: PromptPlace): HashHref {
  if (at.replay) return groupHref(into, 'replay');
  if (at.tab === 'calls' && at.callId !== undefined) return groupCallHref(into, at.callId);
  return at.tab === 'models' ? groupHref(into) : groupHref(into, at.tab);
}

/**
 * When to stop waiting for the page's list to show a prompt the server has: once the list
 * has refreshed twice since the prompt was seen missing, or after `waitMs`, whichever comes
 * first. Not the first refresh: it may answer a request made before then, from before the
 * prompt existed. `refreshed` is called on each refresh; `stop` when the page leaves or the
 * prompt appears.
 */
export function listCatchUp(waitMs: number): { settled: Promise<void>; refreshed: () => void; stop: () => void } {
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => (settle = resolve));
  let refreshes = 0;
  const timer = setTimeout(settle, waitMs);
  return {
    settled,
    refreshed() {
      refreshes += 1;
      if (refreshes >= 2) settle();
    },
    stop() {
      clearTimeout(timer);
    },
  };
}

/**
 * What an address of a prompt the list does not hold leads to: the prompt it was merged
 * into, or nothing, as its calls were deleted. When the server knows it not at all (`read`
 * gives null), at once. When the server has it, the list may have yet to catch up: it is
 * given until `settled` (see listCatchUp), and is then taken for gone, so a page never says
 * "Loading…" for ever. If the list catches up, sooner or later, the page shows the prompt
 * and drops this answer. `read` is GET /api/groups/<id>; any other failure is thrown.
 */
export async function missingPrompt(
  id: string,
  at: PromptPlace,
  read: (id: string) => Promise<GroupSummary | null>,
  settled: Promise<void>,
): Promise<{ href: HashHref } | { gone: true }> {
  const found = await read(id);
  if (found !== null && found.mergedInto !== undefined && found.mergedInto !== id) return { href: followMerge(found.mergedInto, at) };
  if (found !== null) await settled;
  return { gone: true };
}

/**
 * What Depth Chart puts after the name of a prompt of calls the folder came with, and not this
 * machine (NOT_RECORDED_HERE in src/group/grouper.ts, which test/ui-repository.test.ts compares).
 */
export const NOT_RECORDED_HERE = ' (not recorded here)';

/**
 * A prompt's name as the page shows it. A prompt of calls the folder came with reads its name
 * and then a quiet "not recorded here" (`notHere`): the mark the server put in the name is taken
 * out, keeping the number that makes names unique, so the words read once.
 */
export function promptLabel(prompt: { name: string; fromRepository?: true }): { name: string; notHere: boolean } {
  if (prompt.fromRepository !== true) return { name: prompt.name, notHere: false };
  const at = prompt.name.lastIndexOf(NOT_RECORDED_HERE);
  const rest = at < 0 ? '' : prompt.name.slice(at + NOT_RECORDED_HERE.length);
  // a person's name for it may hold the words elsewhere, or not at all: then it is shown as it is
  if (at < 0 || (rest !== '' && !/^ \d+$/.test(rest))) return { name: prompt.name, notHere: true };
  return { name: `${prompt.name.slice(0, at)}${rest}`, notHere: true };
}
