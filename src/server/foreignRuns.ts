// A replay from the command line is carried out by its own process, which writes its run into
// .depthchart/runs as it goes. The server looks there on a timer, so that an open page hears of
// such a run, and of its end, as it does of the server's own.
import fs from 'node:fs/promises';
import { join } from 'node:path';
import { RUNS_DIR, type RunStore } from '../replay/runs.js';
import type { RunFile } from '../replay/types.js';
import type { ServerEvent } from '../shared/types.js';
import { isValidId } from '../store/paths.js';
import type { EventHub } from './events.js';

/** How often the runs folder is looked at. */
export const RUN_WATCH_MS = 2000;

export interface RunWatch {
  stop(): void;
}

type RunEvent = Extract<ServerEvent, { type: 'run' }>;

async function mtimeOf(path: string): Promise<number | null> {
  try {
    const info = await fs.lstat(path);
    return info.isDirectory() ? info.mtimeMs : null;
  } catch {
    return null;
  }
}

/** The answers written so far: one file each beside run.json. */
async function answersIn(folder: string): Promise<number> {
  try {
    return (await fs.readdir(folder)).filter((name) => name !== 'run.json' && name.endsWith('.json')).length;
  } catch {
    return 0;
  }
}

/**
 * Watches for runs this server did not start. A folder is read again only when its modification
 * time moved (every file written into it moves it), and the runs folder only when a run was
 * added; so a look costs a stat or two while nothing happens.
 */
export function watchForeignRuns(deps: { dir: string; runs: RunStore; events: EventHub; everyMs?: number }): RunWatch {
  const runsDir = join(deps.dir, RUNS_DIR);
  /** Runs this server's own engine announced: they are its business. */
  const own = new Set<string>();
  /** Each run folder's modification time when last read. */
  const folders = new Map<string, number>();
  /** What was last said of each run, so nothing is said twice. */
  const said = new Map<string, string>();
  /** Runs of other processes still going, or not yet readable: looked at every time. */
  const watching = new Set<string>();
  let runsDirMtime: number | null = null;
  let reporting = false;
  let ready = false;

  const unsubscribe = deps.events.subscribe((event) => {
    if (event.type === 'run' && !reporting) own.add(event.runId);
  });

  const announce = (event: RunEvent) => {
    reporting = true;
    try {
      deps.events.emit(event);
    } finally {
      reporting = false;
    }
  };

  /** Reads one run's folder if it changed, and says what changed. `quiet`: note it, say nothing (the first look). */
  async function look(id: string, quiet: boolean): Promise<void> {
    if (own.has(id)) return void watching.delete(id);
    const folder = join(runsDir, id);
    const mtime = await mtimeOf(folder);
    if (mtime === null) {
      watching.delete(id);
      folders.delete(id);
      return;
    }
    if (folders.get(id) === mtime) return;
    const run: RunFile | null = await deps.runs.readRun(id);
    // run.json not written yet: looked at again next time
    if (!run) return void watching.add(id);
    folders.set(id, mtime);
    const { counts } = run;
    const done = run.status === 'running' ? await answersIn(folder) : counts.ok + counts.error + counts.cannotReplay;
    const event: RunEvent = { type: 'run', runId: id, done, total: counts.total, status: run.status };
    const key = `${event.status}:${event.done}:${event.total}`;
    if (run.status === 'running') watching.add(id);
    else watching.delete(id);
    if (said.get(id) === key) return;
    said.set(id, key);
    if (!quiet && !own.has(id)) announce(event);
  }

  async function poll(): Promise<void> {
    const mtime = await mtimeOf(runsDir);
    const check = new Set(watching);
    if (mtime !== null && mtime !== runsDirMtime) {
      runsDirMtime = mtime;
      let entries: string[] = [];
      try {
        entries = (await fs.readdir(runsDir, { withFileTypes: true })).filter((e) => e.isDirectory() && isValidId(e.name)).map((e) => e.name);
      } catch {
        // gone meanwhile
      }
      for (const id of entries) if (!folders.has(id)) check.add(id);
    }
    // the first look only notes what is there: runs that ended before the server started are old news
    for (const id of check) await look(id, !ready);
    ready = true;
  }

  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    poll()
      .catch(() => {
        // a folder that cannot be read now is looked at again next time
      })
      .finally(() => {
        busy = false;
      });
  };
  tick();
  const timer = setInterval(tick, deps.everyMs ?? RUN_WATCH_MS);
  timer.unref();

  return {
    stop() {
      clearInterval(timer);
      unsubscribe();
    },
  };
}
