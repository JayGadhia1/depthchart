import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Grouper } from '../group/grouper.js';
import type { Recorder } from '../record/recorder.js';
import { InvalidRunRequestError, RunRefusedError, type Engine } from '../replay/engine.js';
import type { Keys } from '../replay/keys.js';
import { isCompareMode } from '../replay/change.js';
import { pricedModels, type Price } from '../replay/prices.js';
import { failRun, refileRuns, stillGoing, type RunStore } from '../replay/runs.js';
import type { RunFile, Target, TargetProvider } from '../replay/types.js';
import { buildRunView } from '../replay/view.js';
import type { AppState, ListedRun, Recording, ServerEvent } from '../shared/types.js';
import { isValidId } from '../store/paths.js';
import { FromRepositoryError, type Store } from '../store/store.js';
import { sessionKeyRefusal } from '../store/seal.js';
import { trustRefusal } from '../store/tracked.js';
import type { Board } from './board.js';
import type { EventHub } from './events.js';
import type { Status } from './status.js';

const MAX_BODY_BYTES = 1024 * 1024;
const PING_MS = 20_000;
const KEY_PROVIDERS: TargetProvider[] = ['openai', 'anthropic', 'google'];
const MIN_KEY_LENGTH = 16;
const MAX_KEY_LENGTH = 500;

export interface ApiContext {
  /** The project folder. */
  dir: string;
  store: Store;
  grouper: Grouper;
  recorder: Recorder;
  events: EventHub;
  engine: Engine;
  keys: Keys;
  runs: RunStore;
  status: Status;
  board: Board;
  state(): Promise<AppState>;
  /** Notices raised before anyone was listening; handed to the first subscriber. */
  takePendingNotices(): ServerEvent[];
  /** Open /api/events responses, so the server can end them on close. */
  streams: Set<ServerResponse>;
  /** Why the recording key is for this session only, or null when it is the user's own. */
  keyProblem(): string | null;
  /** The prices in force: the project's depthchart/prices.json, or in the demo the demo's own. */
  prices(): Promise<Record<string, Price>>;
  /** The demo: the model picker offers the demo's own models alone. */
  demo: boolean;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const notFound = () => new HttpError(404, 'not found');

/** A run's prompt name, once the prompt was deleted and no other holds the calls the run kept. */
const DELETED_PROMPT = 'Deleted prompt';

/** What to say when deleting recordings stopped at one that could not be deleted. */
function partlyDeleted(done: number, total: number): string {
  if (done === 0) return total === 1 ? 'The recording could not be deleted.' : `None of the ${total} recordings could be deleted.`;
  const left = total - done;
  return (
    `Only ${done} of the ${total} recordings could be deleted. ${done === 1 ? 'Its' : 'Their'} replayed answers were removed too; ` +
    `${left === 1 ? 'the other is' : `the other ${left} are`} still there.`
  );
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.length),
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

/** The request body as JSON. Reads to the end even when too large, so the client can read the answer. */
function readJson(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (size > MAX_BODY_BYTES) return reject(new HttpError(413, 'body is too large'));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'body is not valid JSON'));
      }
    });
  });
}

function segmentsOf(pathname: string): string[] {
  try {
    return pathname.split('/').slice(2).map(decodeURIComponent);
  } catch {
    throw notFound();
  }
}

/** Grouper errors: an unknown group is a 404, anything else is a bad request. */
function fromGrouper(err: unknown): HttpError {
  const message = err instanceof Error ? err.message : String(err);
  return new HttpError(message === 'group not found' ? 404 : 400, message);
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Every message here is fixed text: nothing about the key that was sent is ever said back. */
function checkedKey(body: unknown): { provider: TargetProvider; key: string } {
  const provider = isObject(body) ? body.provider : undefined;
  if (!KEY_PROVIDERS.includes(provider as TargetProvider)) throw new HttpError(400, '"provider" must be openai, anthropic or google');
  const key = (body as Record<string, unknown>).key;
  if (typeof key !== 'string' || key === '' || key.length > MAX_KEY_LENGTH || /[\s\x00-\x1f\x7f]/.test(key)) {
    throw new HttpError(400, `"key" must be an API key: up to ${MAX_KEY_LENGTH} characters, with no spaces or control characters`);
  }
  if (key.length < MIN_KEY_LENGTH) throw new HttpError(400, `that is too short to be an API key; a key has at least ${MIN_KEY_LENGTH} characters`);
  return { provider: provider as TargetProvider, key };
}

function openEventStream(req: IncomingMessage, res: ServerResponse, ctx: ApiContext): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.flushHeaders();
  // Closing ends the stream before the recordings still being written are done, and each says so
  // when it is: written after the end, it would be an 'error' nothing handles, ending the process.
  const write = (text: string) => void (res.writableEnded || res.destroyed || res.write(text));
  const send = (event: ServerEvent) => write(`data: ${JSON.stringify(event)}\n\n`);
  for (const event of ctx.takePendingNotices()) send(event);
  const unsubscribe = ctx.events.subscribe(send);
  const ping = setInterval(() => write(': ping\n\n'), PING_MS);
  ctx.streams.add(res);
  req.on('close', () => {
    clearInterval(ping);
    unsubscribe();
    ctx.streams.delete(res);
  });
}

async function route(req: IncomingMessage, res: ServerResponse, pathname: string, ctx: ApiContext): Promise<void> {
  const { store, grouper, recorder, events, engine, keys, runs } = ctx;
  const method = req.method ?? 'GET';
  const [a, b, c, ...extra] = segmentsOf(pathname);
  if (extra.length > 0) throw notFound();
  // a dynamic segment is passed as itself, so every part is compared
  const is = (m: string, ...parts: Array<string | undefined>) =>
    method === m && parts[0] === a && (parts[1] === undefined ? b === undefined : parts[1] === b) && (parts[2] === undefined ? c === undefined : parts[2] === c);

  const groupSummary = (id: string) => grouper.groups().find((group) => group.id === id);
  /** The board drops what it holds about the runs of prompts whose calls were deleted or moved. */
  const forgetGroupsOf = (ids: string[]) => {
    for (const groupId of new Set(ids.flatMap((id) => grouper.call(id)?.groupId ?? []))) ctx.board.forgetGroup(groupId);
  };
  /**
   * A run whose prompt is gone is filed under the prompt that holds the calls it keeps. When
   * no prompt holds them (their recordings were deleted by hand), the deleted prompt's name
   * must not stay in it either.
   */
  const refile = (run: RunFile) => {
    if (grouper.heldBy(run.groupId) !== undefined) return null;
    for (const id of run.callIds) {
      const holder = grouper.call(id)?.groupId;
      const group = holder === undefined ? undefined : groupSummary(holder);
      if (group) return { groupId: group.id, groupName: group.name };
    }
    // nor its id: the same prompt recorded again gets that id back, and must not get the run
    return { groupId: '', groupName: DELETED_PROMPT };
  };
  /**
   * A replay still going, here or from the command line, would write these calls' answers,
   * and its run.json naming them, after the delete: no copy would be left only until then.
   */
  const stillReplaying = async (ids: string[]) => {
    const deleting = new Set(ids);
    return (await runs.listRuns()).some(
      (run) => run.status === 'running' && (run.pid === process.pid || stillGoing(run)) && run.callIds.some((id) => deleting.has(id)),
    );
  };
  const deleteCalls = async (ids: string[]) => {
    if (await stillReplaying(ids)) throw new HttpError(409, 'A replay of these calls is still running. Stop it first, then delete.');
    forgetGroupsOf(ids);
    // One at a time, so that when one cannot be deleted, those deleted before it are still
    // forgotten, and lose their answers too.
    let deleted = 0;
    const gone: string[] = [];
    let stuck = false;
    for (const id of ids) {
      try {
        deleted += await store.deleteRecordings([id]);
        gone.push(id);
      } catch {
        stuck = true;
        break;
      }
    }
    await grouper.remove(gone);
    // the answers replayed for these calls quote their prompt, so no copy may stay there either
    const { changed, failed } = await runs.removeCalls(gone, refile);
    for (const runId of changed) ctx.board.forgetRun(runId);
    if (failed > 0) {
      const runsText = failed === 1 ? '1 replay run' : `${failed} replay runs`;
      events.emit({ type: 'notice', level: 'error', message: `Could not remove the deleted calls' replayed answers from ${runsText} in .depthchart/runs.` });
    }
    events.emit({ type: 'groups' });
    if (stuck) throw new HttpError(500, partlyDeleted(gone.length, ids.length));
    return sendJson(res, 200, { deleted });
  };

  if (is('GET', 'state')) return sendJson(res, 200, await ctx.state());
  if (is('GET', 'events')) return openEventStream(req, res, ctx);
  if (is('GET', 'groups')) return sendJson(res, 200, grouper.groups());

  if (is('POST', 'recording')) {
    const body = await readJson(req);
    if (typeof body?.on !== 'boolean') throw new HttpError(400, '"on" must be true or false');
    recorder.setPaused(!body.on);
    const state = await ctx.state();
    events.emit({ type: 'state', state });
    return sendJson(res, 200, state);
  }

  if (a === 'groups' && b !== undefined) {
    // A prompt merged into another answers with the one that holds its calls now, so an
    // old link can follow it: its calls (each naming that prompt), and `mergedInto`.
    if (is('GET', 'groups', b)) {
      const summary = groupSummary(b);
      if (summary) return sendJson(res, 200, summary);
      const holder = grouper.heldBy(b);
      const merged = holder === undefined ? undefined : groupSummary(holder);
      if (!merged) throw notFound();
      return sendJson(res, 200, { ...merged, mergedInto: merged.id });
    }
    if (is('GET', 'groups', b, 'calls')) {
      if (grouper.heldBy(b) === undefined) throw notFound();
      return sendJson(res, 200, grouper.callsIn(b));
    }
    if (is('DELETE', 'groups', b, 'calls')) {
      if (!groupSummary(b)) throw notFound();
      return deleteCalls(grouper.callsIn(b).filter((call) => !call.kept).map((call) => call.id));
    }
    if (is('PATCH', 'groups', b)) {
      const body = await readJson(req);
      if (typeof body?.name !== 'string') throw new HttpError(400, '"name" must be a string');
      // an old link to a merged prompt must not rename the prompt it was merged into
      if (!groupSummary(b)) throw notFound();
      await grouper.rename(b, body.name).catch((err) => {
        throw fromGrouper(err);
      });
      events.emit({ type: 'groups' });
      const summary = groupSummary(b);
      if (!summary) throw notFound();
      return sendJson(res, 200, summary);
    }
    // what the prompt's answers are compared on: worked out again from stored answers, nothing sent
    if (is('GET', 'groups', b, 'compare')) {
      const holder = grouper.heldBy(b);
      const info = holder === undefined ? undefined : await ctx.board.compare(holder);
      if (!info) throw notFound();
      return sendJson(res, 200, info);
    }
    if (is('PUT', 'groups', b, 'compare')) {
      const body = await readJson(req);
      const mode = isObject(body) ? body.mode : undefined;
      if (mode !== null && !isCompareMode(mode)) throw new HttpError(400, '"mode" must be whole, first-line, json, tools or null');
      const holder = grouper.heldBy(b);
      if (holder === undefined) throw notFound();
      await grouper.setCompare(holder, mode).catch((err) => {
        throw fromGrouper(err);
      });
      events.emit({ type: 'groups' });
      const info = await ctx.board.compare(holder);
      if (!info) throw notFound();
      return sendJson(res, 200, info);
    }
    if (is('POST', 'groups', b, 'merge')) {
      const body = await readJson(req);
      if (typeof body?.into !== 'string') throw new HttpError(400, '"into" must be a group id');
      await grouper.merge(b, body.into).catch((err) => {
        throw fromGrouper(err);
      });
      ctx.board.forgetGroup(b);
      ctx.board.forgetGroup(body.into);
      events.emit({ type: 'groups' });
      return sendJson(res, 200, { ok: true });
    }
    throw notFound();
  }

  if (a === 'calls') {
    if (is('DELETE', 'calls')) {
      const ids = grouper
        .groups()
        .flatMap((group) => grouper.callsIn(group.id))
        .filter((call) => !call.kept)
        .map((call) => call.id);
      return deleteCalls(ids);
    }
    if (is('POST', 'calls', 'move')) {
      const body = await readJson(req);
      const ids = body?.ids;
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && isValidId(id)) || typeof body?.to !== 'string') {
        throw new HttpError(400, '"ids" must be a list of call ids and "to" a group id');
      }
      if (!ids.every((id) => grouper.call(id))) throw new HttpError(404, 'a call to move was not found');
      forgetGroupsOf(ids);
      await grouper.move(ids, body.to).catch((err) => {
        throw fromGrouper(err);
      });
      ctx.board.forgetGroup(body.to);
      events.emit({ type: 'groups' });
      return sendJson(res, 200, { ok: true });
    }
    if (b !== undefined && isValidId(b)) {
      if (is('GET', 'calls', b)) {
        const stored = await store.readCall(b);
        const summary = grouper.call(b);
        if (!stored || !summary) throw notFound();
        return sendJson(res, 200, { recording: stored.recording, groupId: summary.groupId, kept: stored.kept, fromRepository: stored.fromRepository === true });
      }
      if (is('POST', 'calls', b, 'keep')) {
        const summary = grouper.call(b);
        const group = summary && groupSummary(summary.groupId);
        if (!summary || !group) throw notFound();
        await store.keep(b, group.name).catch((err) => {
          throw err instanceof FromRepositoryError ? new HttpError(409, `${err.message.charAt(0).toUpperCase()}${err.message.slice(1)}.`) : err;
        });
        grouper.markKept(b);
        events.emit({ type: 'groups' });
        return sendJson(res, 200, { ok: true });
      }
    }
    throw notFound();
  }

  // The recordings the folder came with, which this machine did not seal: how many, and whether
  // they may be trusted (sealed as recorded here) at all. The user must say so, with that count.
  /** A key for this session only seals nothing that lasts; otherwise what the folder says. */
  const refusal = async () => {
    const problem = ctx.keyProblem();
    return problem ? sessionKeyRefusal(problem) : trustRefusal(ctx.dir);
  };
  if (is('GET', 'trust')) {
    const refused = await refusal();
    return sendJson(res, 200, { recordings: grouper.fromRepository().length, refused });
  }
  if (is('POST', 'trust')) {
    const body = await readJson(req);
    const asked = isObject(body) ? body.recordings : undefined;
    if (typeof asked !== 'number' || !Number.isSafeInteger(asked) || asked < 0) {
      throw new HttpError(400, '"recordings" must be the number of recordings to trust, as GET /api/trust said it');
    }
    const refused = await refusal();
    if (refused) throw new HttpError(409, refused);
    const ids = grouper.fromRepository();
    if (ids.length !== asked) {
      throw new HttpError(409, `${ids.length === 1 ? '1 recording is' : `${ids.length} recordings are`} not sealed now, not ${asked}: look again before trusting them.`);
    }
    const sealed = await store.trust(ids);
    // they join this machine's prompts: grouped again, as at start
    const before = grouper.groups().map((group) => group.id);
    await grouper.load(store.stream([]));
    // their runs follow them into the prompts that hold them now, as at start
    const scattered = await refileRuns(ctx.runs, grouper);
    for (const id of new Set([...before, ...grouper.groups().map((group) => group.id)])) ctx.board.forgetGroup(id);
    events.emit({ type: 'groups' });
    if (scattered) events.emit({ type: 'notice', level: 'info', message: scattered });
    events.emit({ type: 'state', state: await ctx.state() });
    return sendJson(res, 200, { sealed });
  }

  // with why the recording key is for this session only, as `status --json` says it
  if (is('GET', 'status')) return sendJson(res, 200, { ...(await ctx.status.report()), keyProblem: ctx.keyProblem() });
  if (is('GET', 'board')) return sendJson(res, 200, { rows: await ctx.board.rows() });
  // the model picker's list: read from the price tables, nothing is asked of a provider
  if (is('GET', 'models')) return sendJson(res, 200, { models: pricedModels(await ctx.prices(), { bundled: !ctx.demo }) });
  if (is('GET', 'keys')) return sendJson(res, 200, keys.status());
  if (is('POST', 'keys')) {
    const { provider, key } = checkedKey(await readJson(req));
    try {
      keys.set(provider, key);
    } catch (err) {
      // Keys never repeats the key in its messages
      throw new HttpError(400, err instanceof Error ? err.message : 'that is not a usable API key');
    }
    return sendJson(res, 200, { ok: true });
  }

  if (a === 'runs') {
    if (is('POST', 'runs', 'estimate')) {
      const body = await readJson(req);
      if (!isObject(body) || typeof body.groupId !== 'string') throw new HttpError(400, '"groupId" must be a group id');
      const callIds = body.callIds ?? grouper.callsIn(body.groupId).map((call) => call.id);
      if (!Array.isArray(callIds) || !callIds.every((id) => typeof id === 'string')) {
        throw new HttpError(400, '"callIds" must be a list of call ids');
      }
      if (body.includeRepository !== undefined && typeof body.includeRepository !== 'boolean') {
        throw new HttpError(400, '"includeRepository" must be true or false');
      }
      try {
        // the engine checks the targets and the cap itself
        const options = { includeRepository: body.includeRepository === true };
        return sendJson(res, 200, await engine.estimate(body.groupId, callIds, body.targets as Target[], body.cap as number | undefined, options));
      } catch (err) {
        if (err instanceof InvalidRunRequestError) throw new HttpError(400, err.message);
        throw err;
      }
    }
    if (is('POST', 'runs')) {
      const body = await readJson(req);
      // the confirmation code is the only way to start a run: anything else is refused by the engine
      try {
        return sendJson(res, 202, await engine.start(isObject(body) ? (body.confirm as string) : ''));
      } catch (err) {
        if (err instanceof RunRefusedError) throw new HttpError(409, err.message);
        throw err;
      }
    }
    if (is('GET', 'runs')) {
      // a run this server is carrying out, as far as it has gone; any other as its run.json says
      const listed: ListedRun[] = (await runs.listRuns()).map((run) => ({ ...(engine.progress(run.id) ?? run), heldBy: grouper.heldBy(run.groupId) ?? null }));
      return sendJson(res, 200, listed);
    }
    if (b !== undefined && isValidId(b)) {
      if (is('GET', 'runs', b)) {
        const stored = await runs.readRun(b);
        const run = stored && (engine.progress(b) ?? stored);
        if (!run) throw notFound();
        const results = await runs.readResults(b);
        const overrides = await ctx.prices();
        // one at a time: a run can name thousands of calls
        const calls: Recording[] = [];
        for (const id of run.callIds) {
          const stored = await store.readCall(id);
          if (stored) calls.push(stored.recording);
        }
        // compared as the prompt that holds the run's calls now says
        const holder = grouper.heldBy(run.groupId);
        const mode = (holder === undefined ? undefined : groupSummary(holder)?.compare) ?? null;
        return sendJson(res, 200, buildRunView(run, results, calls, overrides, mode));
      }
      if (is('POST', 'runs', b, 'cancel')) {
        // cancelled first: a run of this process that ends meanwhile then reads as finished
        const owned = engine.cancel(b);
        const run = await runs.readRun(b);
        if (!run) throw notFound();
        if (!owned && run.status === 'running') {
          // only the process carrying out a run can stop its requests; saying ok would be untrue
          if (stillGoing(run)) {
            throw new HttpError(409, 'This run is going on in another process (a replay from the command line); stop it there with Ctrl+C.');
          }
          // that process is gone, so the run will never finish: it is failed, as at start-up
          return sendJson(res, 200, await failRun(runs, run));
        }
        return sendJson(res, 200, { ok: true });
      }
    }
    throw notFound();
  }

  throw notFound();
}

/** Handles /api/*. The caller has already checked the host, the origin and the session token. */
export async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  ctx: ApiContext,
): Promise<void> {
  try {
    await route(req, res, pathname, ctx);
  } catch (err) {
    if (res.headersSent) return void res.destroy();
    if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message });
    sendJson(res, 500, { error: 'something went wrong inside Depth Chart' });
  }
}
