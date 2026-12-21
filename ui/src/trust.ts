// The words for trusting the recordings a folder came with, as `depthchart trust` says them
// (src/cli/trust.ts; test/ui-repository.test.ts runs the command and compares).
import { plural } from './format.js';

const forms = (count: number) => (count === 1 ? { was: 'was', it: 'it', its: 'its' } : { was: 'were', it: 'them', its: 'their' });

/** How many recordings this machine did not make, and what follows: the one line (notMadeHereLine in src/store/seal.ts). */
export const trustNotice = (count: number): string =>
  `${plural(count, 'recording')} ${forms(count).was} not made on this machine, so replays leave ${forms(count).it} out.`;

/** What trusting them does, and when not to, in two sentences: said before anything is sealed (trustMeaningText). */
export function trustMeaning(count: number): string {
  const { it, its } = forms(count);
  const a = count === 1 ? 'a recording' : 'recordings';
  return (
    `Trusting ${it} seals ${it} as made here, so the estimate believes ${its} token counts and replays include ${it}. ` +
    `Do this only if this machine made ${it} (with Depth Chart 0.2 or earlier), never for ${a} from a repository or an archive.`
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

/** How the server's start-up notice about the recordings the folder came with begins (fromRepositoryNotice in src/store/seal.ts). */
const FROM_REPOSITORY_NOTICE = /^\d+ recordings? (?:was|were) not made on this machine, so replays leave /;

/**
 * Whether a notice is the server's start-up notice about the recordings the folder came with. The
 * Status page says it in its own line, with Trust them; elsewhere the banner links to that page.
 */
export const isFromRepositoryNotice = (message: string): boolean => FROM_REPOSITORY_NOTICE.test(message);

/**
 * Whether a notice is the server's start-up notice about the calls the folder came with, now that
 * none is left (`fromRepository`, the app's state): once they are trusted it would say what is no
 * longer so, and is taken off the page. The Status page's list of notices keeps it, as history.
 */
export const outdatedNotice = (message: string, fromRepository: number): boolean => fromRepository === 0 && isFromRepositoryNotice(message);
