// The words for trusting the recordings a folder came with, as `depthchart trust` says them
// (src/cli/trust.ts; test/ui-repository.test.ts runs the command and compares).
import { plural } from './format.js';

const forms = (count: number) => (count === 1 ? { is: 'is', it: 'it', its: 'its' } : { is: 'are', it: 'them', its: 'their' });

/** How many recordings this machine did not seal: the notice's count. */
export const trustNotice = (count: number): string =>
  `${plural(count, 'recording')} in .depthchart/recordings ${forms(count).is} not sealed as this machine’s own.`;

/** What trusting them does, and when not to: said before anything is sealed. */
export function trustMeaning(count: number): string {
  const { it, its } = forms(count);
  return (
    `Trusting ${it} seals ${it} as recorded here: the estimate then believes ${its} token counts, and replays include ${it}. ` +
    `Do this only if this machine recorded ${it} (with Depth Chart 0.2 or earlier), never for recordings that came with a repository or an archive.`
  );
}

/** Said once they are sealed. */
export const sealedText = (count: number): string => `Sealed ${plural(count, 'recording')} as recorded on this machine.`;

/** The Status page's line when the key that seals recordings is for this session only. */
export const keyLine = (problem: string): string => `Recording key: for this session only. ${problem}`;

/**
 * Why trusting is refused. A refusal for a key for this session only ends in the key's reason,
 * which the page already gives in its key line (keyLine): it ends before it instead.
 */
export function trustRefusalText(refused: string, keyProblem: string | null): string {
  if (keyProblem === null || !refused.endsWith(`: ${keyProblem}`)) return refused;
  return `${refused.slice(0, -(keyProblem.length + 2))}.`;
}

/** How the server's start-up notice about the calls the folder came with begins (fromRepositoryNotice in src/store/seal.ts). */
const FROM_REPOSITORY_NOTICE = /^\d+ calls? in \.depthchart\/recordings (?:was|were) not recorded on this machine: /;

/**
 * Whether a notice is the server's start-up notice about the calls the folder came with, now that
 * none is left (`fromRepository`, the app's state): once they are trusted it would say what is no
 * longer so, and is taken off the page. The Status page's list of notices keeps it, as history.
 */
export const outdatedNotice = (message: string, fromRepository: number): boolean => fromRepository === 0 && FROM_REPOSITORY_NOTICE.test(message);
