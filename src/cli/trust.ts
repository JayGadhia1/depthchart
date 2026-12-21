import { createStore } from '../store/store.js';
import { sealerFor, sessionKeyRefusal } from '../store/seal.js';
import { spellingRefusal, trustRefusal } from '../store/tracked.js';
import { parseTrustArgs, requireFolder } from './args.js';
import { nothingRecorded, readFolder, runningAt } from './folder.js';
import { helpFor } from './help.js';
import { plural, shown, type CliIo } from './io.js';

/**
 * `depthchart trust`: seals the folder's recordings that this machine did not seal, because the
 * user says this machine recorded them (an earlier version wrote no seal). Nothing on disk can tell
 * those from recordings a repository or an archive brought, so the user is told what it means and
 * asked, with the count; and recordings git tracks are refused, as they came with the repository.
 */
export async function trustCommand(argv: string[], io: CliIo, cwd: string): Promise<number> {
  const opts = parseTrustArgs(argv, cwd);
  if (opts.help) {
    io.out(helpFor('trust'));
    return 0;
  }
  requireFolder(opts.dir);
  // the server holds the folder, and would go on grouping and costing them as it read them
  const running = await runningAt(opts.dir);
  if (running) {
    io.err(`Depth Chart is running for this folder at ${running}. Stop it first, then run depthchart trust again.`);
    return 1;
  }
  const folder = await readFolder(opts.dir);
  if (!folder) {
    io.out(nothingRecorded(opts.dir));
    return 0;
  }
  for (const problem of folder.problems) io.err(shown(problem));
  const ids = folder.grouper.fromRepository();
  // a name Depth Chart never writes is said even when nothing there can be read: it is no recording of this machine's
  const misnamed = spellingRefusal(opts.dir);
  if (misnamed) {
    io.err(misnamed);
    return 1;
  }
  if (ids.length === 0) {
    io.out('Every recording in .depthchart/recordings is sealed as this machine’s own: there is nothing to trust.');
    return 0;
  }
  // a seal made with a key for this session only would not outlast it
  const keyProblem = sealerFor(opts.dir).problem();
  if (keyProblem) {
    io.err(sessionKeyRefusal(keyProblem));
    return 1;
  }
  // the version control program is found and run as Depth Chart itself is, whatever the command's own environment
  const refused = await trustRefusal(opts.dir);
  if (refused) {
    io.err(refused);
    return 1;
  }
  const one = ids.length === 1;
  io.out(`${plural(ids.length, 'recording')} in .depthchart/recordings ${one ? 'is' : 'are'} not sealed as this machine’s own.`);
  io.out(
    `Trusting ${one ? 'it' : 'them'} seals ${one ? 'it' : 'them'} as recorded here: the estimate then believes ${one ? 'its' : 'their'} token counts, ` +
      `and replays include ${one ? 'it' : 'them'}. Do this only if this machine recorded ${one ? 'it' : 'them'} (with Depth Chart 0.2 or earlier), ` +
      'never for recordings that came with a repository or an archive.',
  );
  if (!opts.yes) {
    const asked = await io.ask(`Seal ${one ? 'it' : 'them'} as recorded on this machine? [y/N] `);
    if (asked === null) {
      // no answer at all, as when nothing is there to type one: not a "no" a script could take for done
      io.err('');
      io.err('Nothing was sealed: nobody answered the question. To seal without being asked, pass --yes.');
      return 1;
    }
    const answer = asked.trim().toLowerCase();
    if (answer !== 'y' && answer !== 'yes') {
      io.out('Nothing was sealed.');
      return 0;
    }
  }
  // only those counted: one that appeared since is not trusted on this answer
  const sealed = await createStore(opts.dir).trust(ids);
  io.out(`Sealed ${plural(sealed, 'recording')} as recorded on this machine.`);
  return 0;
}
