import { createRunStore } from '../replay/runs.js';
import { upgradeNotice } from '../store/legacy.js';
import { fromRepositoryNotice, sealerFor } from '../store/seal.js';
import { pricesFileNotice } from '../store/store.js';
import { trustRefusal } from '../store/tracked.js';
import type { StatusInfo } from '../shared/types.js';
import { VERSION } from '../version.js';
import { parseFolderArgs, requireFolder } from './args.js';
import { runningServer } from '../server/instance.js';
import { nothingRecorded, readFolder } from './folder.js';
import { helpFor } from './help.js';
import { plural, safeJson, shown, size, table, type CliIo } from './io.js';

/** What `status --json` prints. `storage` counts as the API's status does. */
export interface StatusReport {
  version: string;
  dir: string;
  running: boolean;
  url: string | null;
  /** The server running is `depthchart demo`'s, whose models are fake. */
  demo: boolean;
  storage: StatusInfo['storage'];
  /** Files in the folder that could not be read. */
  skipped: number;
  /** Why the recording key is for this session only (its seals will not outlast the command), or null when it is the user's own. */
  keyProblem: string | null;
}

export async function statusCommand(argv: string[], io: CliIo, cwd: string): Promise<number> {
  const opts = parseFolderArgs(argv, cwd);
  if (opts.help) {
    io.out(helpFor('status'));
    return 0;
  }
  requireFolder(opts.dir);
  const server = await runningServer(opts.dir);
  const url = server?.url ?? null;
  const folder = await readFolder(opts.dir);
  // on stderr, so that --json keeps stdout to the report; a refused prices file is said even
  // before anything is recorded, as it is committed with the project
  const problems = folder ? folder.problems : [await pricesFileNotice(opts.dir)].filter((line): line is string => line !== null);
  for (const problem of problems) io.err(shown(problem));
  const report: StatusReport = {
    version: VERSION,
    dir: opts.dir,
    running: url !== null,
    url,
    demo: server?.demo === true,
    storage: { recordings: 0, kept: 0, fromRepository: 0, groups: 0, runs: 0, bytes: 0 },
    skipped: 0,
    keyProblem: sealerFor(opts.dir).problem(),
  };
  if (folder) {
    const groups = folder.grouper.groups();
    const runs = createRunStore(opts.dir);
    report.storage = {
      recordings: groups.reduce((total, group) => total + group.calls, 0),
      kept: groups.reduce((total, group) => total + group.kept, 0),
      fromRepository: folder.grouper.fromRepository().length,
      groups: groups.length,
      runs: (await runs.listRuns()).length,
      bytes: (await folder.store.sizeBytes()) + (await runs.sizeBytes()),
    };
    report.skipped = folder.skipped.length;
  }
  if (opts.json) {
    io.out(safeJson(report));
    return 0;
  }

  const { recordings, kept, fromRepository, groups, runs, bytes } = report.storage;
  const rows = [
    ['Folder:', shown(opts.dir)],
    ['Server:', url ? `running at ${url}${server?.demo ? ', the demo with fake models' : ''}` : 'not running'],
  ];
  if (folder) {
    rows.push(
      ['Recordings:', `${plural(recordings, 'call')}, ${kept === 1 ? '1 kept as a test case' : `${kept} kept as test cases`}, in ${plural(groups, 'group')}`],
      ...(fromRepository > 0 ? [['Not recorded here:', `${plural(fromRepository, 'call')} the folder came with`]] : []),
      ['Runs:', String(runs)],
      ['Size:', size(bytes)],
    );
    if (report.skipped > 0) rows.push(['Skipped:', `${plural(report.skipped, 'file')} that could not be read`]);
    if (report.keyProblem) rows.push(['Key:', 'for this session only (see below)']);
  }
  io.out(`Depth Chart ${VERSION}`);
  for (const line of table(rows, ['left', 'left'])) io.out(`  ${line}`);
  if (!folder) io.out(nothingRecorded(opts.dir));
  if (report.keyProblem) io.out(shown(report.keyProblem));
  const planted = fromRepositoryNotice(fromRepository, fromRepository > 0 ? await trustRefusal(opts.dir) : null);
  if (planted) io.out(planted);
  const upgrade = await upgradeNotice(opts.dir);
  if (upgrade) io.out(shown(upgrade));
  return 0;
}
