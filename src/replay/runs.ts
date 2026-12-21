import fs from 'node:fs/promises';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { ownProcessAlive } from '../server/instance.js';
import { DEPTHCHART_DIR, InvalidIdError, isValidId } from '../store/paths.js';
import { DATA_FILE_BYTES, safeRead } from '../store/safeRead.js';
import { isSymlink, refuseSymlink, writeAtomic } from '../store/store.js';
import type { ReplayResult, RunFile } from './types.js';

export const RUNS_DIR = join(DEPTHCHART_DIR, 'runs');

/** makeTarget only makes lowercase letters, digits, dots and dashes, so a target id is never a path separator. */
const TARGET_ID = /^[a-z0-9.-]{1,240}$/;
const PROVIDERS = new Set(['openai', 'anthropic', 'google']);
const RUN_STATUSES = new Set(['running', 'done', 'cancelled', 'failed']);
const RESULT_STATUSES = new Set(['ok', 'error', 'cannot-replay']);
const COUNTS = ['total', 'ok', 'error', 'cannotReplay', 'cancelled'];
/** Counts that runs written before they were added leave out. */
const OPTIONAL_COUNTS = ['sent', 'inFlight'];

const isObject = (x: unknown): x is Record<string, any> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** .depthchart/runs/<run id> */
export function runPath(projectDir: string, runId: string): string {
  if (!isValidId(runId)) throw new InvalidIdError();
  return join(projectDir, RUNS_DIR, runId);
}

/** .depthchart/runs/<run id>/<call id>.<target id>.json */
export function resultPath(projectDir: string, runId: string, callId: string, targetId: string): string {
  if (!isValidId(callId) || !TARGET_ID.test(targetId)) throw new InvalidIdError();
  return join(runPath(projectDir, runId), `${callId}.${targetId}.json`);
}

const isTarget = (x: unknown) =>
  isObject(x) && typeof x.id === 'string' && TARGET_ID.test(x.id) && PROVIDERS.has(x.provider) && typeof x.model === 'string';

/** A model a run stopped sending to, as run.json lists it. */
const isStop = (x: unknown) =>
  isObject(x) && typeof x.targetId === 'string' && TARGET_ID.test(x.targetId) && Number.isSafeInteger(x.httpStatus) && typeof x.reason === 'string';

const isAnswer = (x: unknown) => isObject(x) && typeof x.text === 'string' && Array.isArray(x.toolCalls) && typeof x.finish === 'string';

/** A cost is worked out from these: a usage of the wrong shape would cost $0 instead of "unknown". */
const isUsage = (x: unknown) =>
  isObject(x) && Number.isFinite(x.inputTokens) && Number.isFinite(x.outputTokens) && typeof x.estimated === 'boolean';

/** Files under .depthchart can be edited by hand, so every field the rest of the code reads is checked. */
function isRunFile(x: unknown): x is RunFile {
  return (
    isObject(x) &&
    x.version === 1 &&
    typeof x.id === 'string' &&
    isValidId(x.id) &&
    typeof x.createdAt === 'string' &&
    (x.finishedAt === undefined || typeof x.finishedAt === 'string') &&
    typeof x.groupId === 'string' &&
    typeof x.groupName === 'string' &&
    Array.isArray(x.callIds) &&
    x.callIds.every((id: unknown) => typeof id === 'string' && isValidId(id)) &&
    Array.isArray(x.targets) &&
    x.targets.every(isTarget) &&
    RUN_STATUSES.has(x.status) &&
    (x.pid === undefined || (Number.isSafeInteger(x.pid) && x.pid > 0)) &&
    isObject(x.counts) &&
    COUNTS.every((name) => typeof x.counts[name] === 'number') &&
    OPTIONAL_COUNTS.every((name) => x.counts[name] === undefined || typeof x.counts[name] === 'number') &&
    (x.stopped === undefined || (Array.isArray(x.stopped) && x.stopped.every(isStop)))
  );
}

function isReplayResult(x: unknown): x is ReplayResult {
  return (
    isObject(x) &&
    x.version === 1 &&
    typeof x.runId === 'string' &&
    typeof x.callId === 'string' &&
    isValidId(x.callId) &&
    isTarget(x.target) &&
    (x.path === 'same-format' || x.path === 'converted') &&
    RESULT_STATUSES.has(x.status) &&
    (x.reason === undefined || typeof x.reason === 'string') &&
    (x.answer === null || isAnswer(x.answer)) &&
    (x.usage === null || isUsage(x.usage)) &&
    Array.isArray(x.notCarriedOver) &&
    x.notCarriedOver.every((note: unknown) => typeof note === 'string') &&
    (x.libraryWarnings === undefined || (Array.isArray(x.libraryWarnings) && x.libraryWarnings.every((note: unknown) => typeof note === 'string'))) &&
    (x.attempts === undefined || (Number.isSafeInteger(x.attempts) && x.attempts >= 0)) &&
    isObject(x.timing) &&
    typeof x.timing.totalMs === 'number' &&
    (x.costUsd === null || typeof x.costUsd === 'number') &&
    (x.change === null || (isObject(x.change) && typeof x.change.score === 'number' && Array.isArray(x.change.flags)))
  );
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await safeRead(file, DATA_FILE_BYTES));
  } catch {
    return undefined;
  }
}

export interface RunStore {
  writeRun(run: RunFile): Promise<void>;
  writeResult(result: ReplayResult): Promise<void>;
  /** Null when the run does not exist or its file cannot be used. */
  readRun(id: string): Promise<RunFile | null>;
  /** Newest first. */
  listRuns(): Promise<RunFile[]>;
  /** Result files that cannot be used are skipped. */
  readResults(runId: string): Promise<ReplayResult[]>;
  /**
   * The bytes of every file in every run folder. A link is not followed, and not counted.
   * A folder is read again only when it changed since: the state asks on every change.
   */
  sizeBytes(): Promise<number>;
  /**
   * Takes deleted calls out of the runs, for their answers quote the prompt: each answer file
   * of theirs goes, a run left with no answers goes, and a run that keeps others names only
   * those, counted again. `refile` may file such a run under another prompt, when the one it
   * names is gone. A run still going keeps its run.json, which its process writes at the end.
   * Resolves with the runs changed or removed, and how many runs could not be.
   */
  removeCalls(callIds: string[], refile?: (run: RunFile) => Pick<RunFile, 'groupId' | 'groupName'> | null): Promise<{ changed: string[]; failed: number }>;
}

/** When the machine last started, in ms. */
const bootTime = () => Date.now() - uptime() * 1000;

/**
 * Whether a `running` run that this process is not carrying out is still being carried out
 * by another: a replay from the command line. Not when it names this process, and not when it
 * began before the machine last booted: process ids start again after a reboot, so its pid
 * may now belong to anything.
 */
export function stillGoing(run: RunFile, bootedAt = bootTime()): boolean {
  return run.pid !== undefined && run.pid !== process.pid && Date.parse(run.createdAt) >= bootedAt && ownProcessAlive(run.pid);
}

/** Marks a run that will never finish as failed, counted from the result files it did write. Resolves with the run as written. */
export async function failRun(store: RunStore, run: RunFile): Promise<RunFile> {
  const counts = { total: run.counts.total, ok: 0, error: 0, cannotReplay: 0, cancelled: 0 };
  for (const result of await store.readResults(run.id)) counts[result.status === 'cannot-replay' ? 'cannotReplay' : result.status] += 1;
  counts.cancelled = Math.max(0, counts.total - counts.ok - counts.error - counts.cannotReplay);
  const failed: RunFile = { ...run, status: 'failed', counts };
  await store.writeRun(failed);
  return failed;
}

/**
 * run.json says `running` from the start of a run until its end, with its counts so far
 * rewritten as it goes, so a run cut off by a crash says `running` for ever. Marks each such
 * run failed; one still going in another process is left alone. Call it before the server
 * listens, so that none of the server's own runs can be in progress. `bootedAt`: when the
 * machine started, in ms.
 */
export async function failInterruptedRuns(store: RunStore, bootedAt = bootTime()): Promise<void> {
  for (const run of await store.listRuns()) {
    if (run.status !== 'running' || stillGoing(run, bootedAt)) continue;
    try {
      await failRun(store, run);
    } catch {
      // one run folder that cannot be written must not stop Depth Chart from starting
    }
  }
}

/** How a run store keeps keys out of what it writes. */
export interface Redaction {
  /** Applied to each run and result before it is written: keys, and pieces of keys, taken out of every string. */
  value?<T>(value: T): T;
  /** Applied last, to the text written: whole keys only, as a JSON text can hold them. */
  text?(text: string): string;
}

/** What refileRuns reads of the prompts: which prompt holds a group's calls, and a call's. */
export interface PromptsNow {
  heldBy(groupId: string): string | undefined;
  call(id: string): { groupId: string } | undefined;
  groups(): Array<{ id: string; name: string }>;
  /** A prompt kept with no calls until the calls it would hold are trusted: its runs stay where they are. */
  awaitingTrust?(groupId: string): boolean;
}

/** Runs a notice names, at most. */
const NAMED_RUNS = 5;

/**
 * A start that groups calls differently from the version that wrote groups.json (an upgrade)
 * can drop a prompt, and a run filed under it would show with no prompt and on no board.
 * Files each such finished run under the one prompt that holds its calls now, as deleting
 * calls does. A run whose calls are now in more than one prompt is left as it was, and the
 * notice returned names it, once: the run records that it was said. Null when there is
 * nothing to say. A run still going, or one filed as a deleted prompt's, is left alone.
 */
export async function refileRuns(store: RunStore, prompts: PromptsNow): Promise<string | null> {
  const names = new Map(prompts.groups().map((group) => [group.id, group.name]));
  const scattered: Array<{ run: RunFile; prompts: number }> = [];
  for (const run of await store.listRuns()) {
    if (run.status === 'running' || run.groupId === '' || prompts.heldBy(run.groupId) !== undefined || prompts.awaitingTrust?.(run.groupId)) continue;
    const holders = new Set(run.callIds.flatMap((id) => prompts.call(id)?.groupId ?? []));
    const { spreadNoticed, ...rest } = run;
    try {
      if (holders.size > 1) {
        if (spreadNoticed) continue;
        await store.writeRun({ ...run, spreadNoticed: true });
        scattered.push({ run, prompts: holders.size });
        continue;
      }
      const [holder] = holders;
      const name = holder === undefined ? undefined : names.get(holder);
      if (name === undefined) continue;
      await store.writeRun({ ...rest, groupId: holder!, groupName: name });
    } catch {
      // one run folder that cannot be written must not stop Depth Chart from starting
    }
  }
  if (scattered.length === 0) return null;
  const named = scattered.slice(0, NAMED_RUNS).map(({ run }) => `"${run.groupName}" (${run.id})`);
  const more = scattered.length > NAMED_RUNS ? ` and ${scattered.length - NAMED_RUNS} more` : '';
  if (scattered.length === 1) {
    return (
      `The run of ${named[0]} replayed calls that this version groups into ${scattered[0].prompts} prompts, so no prompt shows it. ` +
      'Open it with "Go to prompt or run".'
    );
  }
  return (
    `${scattered.length} runs replayed calls that this version groups into more than one prompt each, so no prompt shows them: ` +
    `${named.join(', ')}${more}. Open them with "Go to prompt or run".`
  );
}

/**
 * Run and result files. Every value written passes through `redact.value`, and its text through
 * `redact.text` last, so nothing a provider sent back can put a key on disk.
 */
export function createRunStore(projectDir: string, redact: Redaction = {}): RunStore {
  const depthchartDir = join(projectDir, DEPTHCHART_DIR);
  const runsDir = join(projectDir, RUNS_DIR);

  /** The runs folder and each run's folder must be real folders, or a write could land wherever a link points. */
  async function refuseLinks(runId: string): Promise<void> {
    await refuseSymlink(depthchartDir, '.depthchart');
    await refuseSymlink(runsDir, '.depthchart/runs');
    await refuseSymlink(runPath(projectDir, runId), 'a run folder');
  }

  const linked = async (runId?: string) =>
    (await isSymlink(depthchartDir)) || (await isSymlink(runsDir)) || (runId !== undefined && (await isSymlink(runPath(projectDir, runId))));

  const write = (file: string, value: unknown) => {
    const text = JSON.stringify(redact.value ? redact.value(value) : value, null, 2);
    return writeAtomic(file, redact.text ? redact.text(text) : text);
  };
  /**
   * Each run folder's bytes, kept with the folder's modification time. Every write here, and a
   * replay's in another process, renames a file into the folder, which moves that time on.
   */
  const sizes = new Map<string, { mtimeMs: number; bytes: number }>();

  const store: RunStore = {
    async writeRun(run) {
      await refuseLinks(run.id);
      await write(join(runPath(projectDir, run.id), 'run.json'), run);
    },

    async writeResult(result) {
      await refuseLinks(result.runId);
      await write(resultPath(projectDir, result.runId, result.callId, result.target.id), result);
    },

    async readRun(id) {
      if (!isValidId(id) || (await linked(id))) return null;
      const parsed = await readJson(join(runPath(projectDir, id), 'run.json'));
      return isRunFile(parsed) && parsed.id === id ? parsed : null;
    },

    async listRuns() {
      if (await linked()) return [];
      let entries;
      try {
        entries = await fs.readdir(runsDir, { withFileTypes: true });
      } catch {
        return [];
      }
      const ids = entries.filter((entry) => entry.isDirectory() && isValidId(entry.name)).map((entry) => entry.name);
      // one at a time: each file may be as large as the reader allows, and there may be many
      const runs: RunFile[] = [];
      for (const id of ids) {
        const run = await store.readRun(id);
        if (run) runs.push(run);
      }
      // ids sort by time
      return runs.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    },

    async readResults(runId) {
      if (!isValidId(runId) || (await linked(runId))) return [];
      const folder = runPath(projectDir, runId);
      let names: string[];
      try {
        names = await fs.readdir(folder);
      } catch {
        return [];
      }
      const results: ReplayResult[] = [];
      for (const name of names) {
        if (name === 'run.json' || !name.endsWith('.json')) continue;
        const parsed = await readJson(join(folder, name));
        if (isReplayResult(parsed) && parsed.runId === runId && name === `${parsed.callId}.${parsed.target.id}.json`) results.push(parsed);
      }
      return results;
    },

    async sizeBytes() {
      if (await linked()) return 0;
      let total = 0;
      let runs;
      try {
        runs = await fs.readdir(runsDir, { withFileTypes: true });
      } catch {
        return 0;
      }
      // a Dirent is a directory or a file only when it is not a link
      const folders = runs.filter((entry) => entry.isDirectory() && isValidId(entry.name)).map((entry) => entry.name);
      for (const name of sizes.keys()) if (!folders.includes(name)) sizes.delete(name);
      for (const name of folders) {
        const folder = join(runsDir, name);
        let mtimeMs: number;
        try {
          mtimeMs = (await fs.stat(folder)).mtimeMs;
        } catch {
          continue;
        }
        const known = sizes.get(name);
        if (known?.mtimeMs === mtimeMs) {
          total += known.bytes;
          continue;
        }
        let files;
        try {
          files = await fs.readdir(folder, { withFileTypes: true });
        } catch {
          continue;
        }
        let bytes = 0;
        for (const file of files.filter((entry) => entry.isFile())) {
          try {
            bytes += (await fs.stat(join(folder, file.name))).size;
          } catch {
            // gone since it was listed
          }
        }
        sizes.set(name, { mtimeMs, bytes });
        total += bytes;
      }
      return total;
    },

    async removeCalls(callIds, refile) {
      const gone = new Set(callIds);
      const changed: string[] = [];
      let failed = 0;
      if (gone.size === 0 || (await linked())) return { changed, failed };
      for (const run of await store.listRuns()) {
        if (!run.callIds.some((id) => gone.has(id))) continue;
        try {
          await refuseLinks(run.id);
          const folder = runPath(projectDir, run.id);
          // <call id>.<target id>.json, and a copy still being written has more after that
          for (const name of await fs.readdir(folder)) {
            if (gone.has(name.split('.')[0])) await fs.rm(join(folder, name), { force: true });
          }
          changed.push(run.id);
          if (run.status === 'running') continue;
          const left = run.callIds.filter((id) => !gone.has(id));
          const keeps = new Set(left);
          const results = (await store.readResults(run.id)).filter((result) => keeps.has(result.callId));
          if (results.length === 0) {
            await fs.rm(folder, { recursive: true, force: true });
            continue;
          }
          const counts: RunFile['counts'] = { total: left.length * run.targets.length, ok: 0, error: 0, cannotReplay: 0, cancelled: 0 };
          for (const result of results) counts[result.status === 'cannot-replay' ? 'cannotReplay' : result.status] += 1;
          counts.cancelled = Math.max(0, counts.total - counts.ok - counts.error - counts.cannotReplay);
          // Requests in flight at a stop cannot be told apart by call, so they stay counted.
          // `sent` is recounted from the answers kept, when each says how many it took.
          const inFlight = run.counts.inFlight;
          if (inFlight !== undefined) counts.inFlight = inFlight;
          const attempts = results.map((result) => (result.status === 'cannot-replay' ? 0 : result.attempts));
          if (run.counts.sent !== undefined && attempts.every((n) => n !== undefined)) {
            counts.sent = attempts.reduce((sum: number, n) => sum + n!, 0) + (inFlight ?? 0);
          }
          const kept: RunFile = { ...run, callIds: left, counts };
          await store.writeRun({ ...kept, ...refile?.(kept) });
        } catch {
          // one run that cannot be changed must not keep the others as they were
          failed += 1;
        }
      }
      return { changed, failed };
    },
  };
  return store;
}
