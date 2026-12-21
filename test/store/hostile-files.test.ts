import { execFileSync } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import fsPromises, { mkdir, open, readdir, readFile, symlink, truncate, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main, type CliIo } from '../../src/cli.js';
import { createRunStore } from '../../src/replay/runs.js';
import { readInstance } from '../../src/server/instance.js';
import { startServer, type RunningServer } from '../../src/server/server.js';
import type { Recording, RunFile } from '../../src/shared/types.js';
import { newRecordingId, recordingPath } from '../../src/store/paths.js';
import { DATA_FILE_BYTES, RefusedFileError, safeRead, SMALL_FILE_BYTES } from '../../src/store/safeRead.js';
import { createStore } from '../../src/store/store.js';
import { fakeNonStreamBody, startFakeProvider, type FakeProvider } from '../../src/demo/fake.js';
import { FIXTURE_UI_DIR, readJson, tmpDir } from '../helpers.js';

// A cloned repository can carry symbolic links and, made locally, FIFOs among Depth Chart's
// files. None may hang start-up, `status`, an estimate or the board, or grow memory without
// limit: each is refused and treated as a file that could not be read.

const fifos: string[] = [];
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  // a reader still waiting on a FIFO gets its end of file, so nothing is left hanging
  for (const fifo of fifos.splice(0)) {
    await open(fifo, constants.O_WRONLY | constants.O_NONBLOCK).then((h) => h.close(), () => undefined);
  }
  while (cleanup.length > 0) await cleanup.pop()!().catch(() => undefined);
});

type Kind = 'link to /dev/zero' | 'link to /dev/stdin' | 'FIFO' | 'link out of the folder' | 'oversized';
const KINDS: Kind[] = ['link to /dev/zero', 'link to /dev/stdin', 'FIFO', 'link out of the folder', 'oversized'];
const REASON: Record<Kind, string> = {
  'link to /dev/zero': 'is a symbolic link',
  'link to /dev/stdin': 'is a symbolic link',
  FIFO: 'is not a regular file',
  'link out of the folder': 'is a symbolic link',
  oversized: 'is larger than',
};

/**
 * Puts a hostile file at `file`. `content` is what a well-formed file there would hold: a link
 * out of the folder points at it, and an oversized file is it padded with spaces past `limit`,
 * still valid JSON, so only its size gives it away.
 */
async function plant(file: string, kind: Kind, content: string, limit: number, outside: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  if (kind === 'link to /dev/zero') return symlink('/dev/zero', file);
  if (kind === 'link to /dev/stdin') return symlink('/dev/stdin', file);
  if (kind === 'FIFO') {
    execFileSync('mkfifo', [file]);
    fifos.push(file);
    return;
  }
  if (kind === 'link out of the folder') {
    const target = join(outside, `${Math.random().toString(16).slice(2)}.json`);
    await writeFile(target, content);
    return symlink(target, file);
  }
  await writeFile(file, content);
  // the padding is spaces after the JSON, so the file still parses; a sparse tail would not
  const handle = await open(file, 'a');
  const pad = Buffer.alloc(1024 * 1024, ' ');
  for (let written = content.length; written <= limit; written += pad.length) await handle.write(pad);
  await handle.close();
}

const SYSTEM = 'You answer questions from customers of a small online shop. Keep answers short.';

function recording(at: Date, user: string): Recording {
  const body = { model: 'fake-small', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }] };
  return {
    version: 1,
    id: newRecordingId(at),
    recordedAt: at.toISOString(),
    provider: 'openai',
    kind: 'openai.chat',
    upstream: 'http://127.0.0.1:1/v1',
    path: '/chat/completions',
    model: 'fake-small',
    request: { headers: { 'content-type': 'application/json' }, body },
    response: { status: 200, streamed: false, body: fakeNonStreamBody(body, 'openai.chat') },
    timing: { firstByteMs: 5, totalMs: 10 },
    usage: { inputTokens: 20, outputTokens: 10, estimated: false },
  };
}

const runFile = (id: string, callId: string): RunFile => ({
  version: 1,
  id,
  createdAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  groupId: 'planted',
  groupName: 'Planted run',
  callIds: [callId],
  targets: [{ id: 'openai.fake-other', provider: 'openai', model: 'fake-other' }],
  status: 'done',
  counts: { total: 1, ok: 1, error: 0, cannotReplay: 0, cancelled: 0 },
});

interface Planted {
  dir: string;
  /** The one well-formed recording: its group is what an estimate is made on. */
  real: Recording;
  /** A run whose run.json is fine but whose one result file is hostile. */
  runWithPlantedResult: string;
  places: Record<string, string>;
}

/** A project with one real recording and a hostile file in every place Depth Chart reads. */
async function project(kind: Kind): Promise<Planted> {
  const dir = await tmpDir();
  const outside = await tmpDir();
  const store = createStore(dir);
  await store.init();
  const start = Date.UTC(2026, 11, 1);
  const real = recording(new Date(start), 'Where is my order?');
  await store.saveRecording(real);

  const planted = recording(new Date(start + 1000), 'A planted call');
  const keptPlanted = recording(new Date(start + 2000), 'A planted kept case');
  const plantedRun = newRecordingId(new Date(start + 3000));
  const runWithPlantedResult = newRecordingId(new Date(start + 4000));
  const places: Record<string, string> = {
    recording: recordingPath(dir, planted.id),
    case: join(dir, 'depthchart', 'cases', `${keptPlanted.id}.json`),
    groups: join(dir, '.depthchart', 'groups.json'),
    server: join(dir, '.depthchart', 'server.json'),
    prices: join(dir, 'depthchart', 'prices.json'),
    run: join(dir, '.depthchart', 'runs', plantedRun, 'run.json'),
    result: join(dir, '.depthchart', 'runs', runWithPlantedResult, `${real.id}.openai.fake-other.json`),
  };
  const contents: Record<string, [string, number]> = {
    recording: [JSON.stringify(planted), DATA_FILE_BYTES],
    case: [JSON.stringify({ ...keptPlanted, group: 'Planted' }), DATA_FILE_BYTES],
    groups: [JSON.stringify({ version: 1, groups: [{ id: 'planted', name: 'Planted name', type: 'named' }], moved: { [real.id]: 'planted' }, merged: {} }), SMALL_FILE_BYTES],
    // a pid that is alive, on a port nothing listens on
    server: [JSON.stringify({ pid: process.pid, port: 1, url: 'http://127.0.0.1:1', version: '0.2.0', startedAt: new Date().toISOString() }), SMALL_FILE_BYTES],
    prices: [JSON.stringify({ 'openai:fake-other': { inputPerMTok: 1, outputPerMTok: 2, asOf: '2026-12-01' } }), SMALL_FILE_BYTES],
    run: [JSON.stringify(runFile(plantedRun, real.id)), DATA_FILE_BYTES],
    result: [
      JSON.stringify({
        version: 1,
        runId: runWithPlantedResult,
        callId: real.id,
        target: { id: 'openai.fake-other', provider: 'openai', model: 'fake-other' },
        path: 'same-format',
        status: 'ok',
        answer: { text: 'planted', toolCalls: [], finish: 'stop' },
        usage: null,
        notCarriedOver: [],
        timing: { totalMs: 1 },
        costUsd: null,
        change: null,
      }),
      DATA_FILE_BYTES,
    ],
  };
  for (const [place, file] of Object.entries(places)) await plant(file, kind, contents[place][0], contents[place][1], outside);
  await mkdir(join(dir, '.depthchart', 'runs', runWithPlantedResult), { recursive: true });
  await writeFile(join(dir, '.depthchart', 'runs', runWithPlantedResult, 'run.json'), JSON.stringify(runFile(runWithPlantedResult, real.id)));
  return { dir, real, runWithPlantedResult, places };
}

async function fake(): Promise<FakeProvider> {
  const f = await startFakeProvider();
  cleanup.push(() => f.close());
  return f;
}

async function serve(dir: string): Promise<RunningServer> {
  const f = await fake();
  const app = await startServer({ dir, port: 0, openaiUpstream: f.openaiBase, anthropicUpstream: f.anthropicBase, uiDir: FIXTURE_UI_DIR, env: {} });
  cleanup.push(() => app.close());
  return app;
}

const api = (app: RunningServer, path: string, init: RequestInit = {}) =>
  fetch(app.url + path, {
    ...init,
    headers: { 'x-depthchart-token': app.token, ...(init.body ? { 'content-type': 'application/json' } : {}) },
    signal: AbortSignal.timeout(5000),
  });

/** The notices waiting for the first page to connect. */
async function notices(app: RunningServer): Promise<string[]> {
  const status = await readJson(await api(app, '/api/status'));
  return status.notices.map((n: any) => n.message);
}

function terminal(): { io: CliIo; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l) => void out.push(l), err: (l) => void err.push(l), ask: async () => '', env: {} }, out, err };
}

describe.skipIf(process.platform === 'win32')('hostile files', () => {
  for (const kind of KINDS) {
    it(`${kind}: start-up, the estimate and the board treat each as a file that could not be read`, async () => {
      const { dir, real, runWithPlantedResult } = await project(kind);
      const app = await serve(dir);

      const said = await notices(app);
      for (const place of ['depthchart/cases/', '.depthchart/recordings/']) {
        expect(said.some((m) => m.startsWith(`Skipped a damaged file: ${place}`) && m.includes(REASON[kind])), `${place} in ${said.join(' | ')}`).toBe(true);
      }
      expect(said.some((m) => m.startsWith('.depthchart/groups.json') && m.includes(REASON[kind]) && m.includes('set aside'))).toBe(true);

      // only the real call, in its own group: the planted groups file renamed nothing
      const groups = await readJson(await api(app, '/api/groups'));
      expect(groups).toHaveLength(1);
      expect(groups[0]).toMatchObject({ calls: 1, kept: 0 });
      expect(groups[0].name).not.toBe('Planted name');

      // the planted prices file is not used
      const estimate = await api(app, '/api/runs/estimate', {
        method: 'POST',
        body: JSON.stringify({ groupId: groups[0].id, callIds: [real.id], targets: [{ provider: 'openai', model: 'fake-other' }] }),
      });
      expect(estimate.status).toBe(200);
      expect((await readJson(estimate)).perTarget[0]).toMatchObject({ costUsd: null, price: null });

      expect((await api(app, '/api/board')).status).toBe(200);
      const runs = await readJson(await api(app, '/api/runs'));
      expect(runs.map((r: any) => r.id)).toEqual([runWithPlantedResult]);
      const view = await readJson(await api(app, `/api/runs/${runWithPlantedResult}`));
      expect(view.rows[0].results).toEqual([]);
      // the server took the folder over: server.json is its own now
      expect(JSON.parse(await readFile(join(dir, '.depthchart', 'server.json'), 'utf8'))).toMatchObject({ port: app.port });
    });

    it(`${kind}: status answers, says the server is not running, and counts what it skipped`, async () => {
      const { dir } = await project(kind);
      const t = terminal();
      expect(await main(['status', '--json', '--dir', dir], t.io)).toBe(0);
      expect(JSON.parse(t.out.join('\n'))).toMatchObject({ running: false, url: null, storage: { recordings: 1, kept: 0, groups: 1, runs: 1 }, skipped: 2 });
    });
  }
});

describe.skipIf(process.platform === 'win32')('a refused prices file is said', () => {
  const cases: Array<[Kind, string]> = [
    ['link out of the folder', 'depthchart/prices.json was not read because it is a symbolic link (copy the file instead)'],
    ['FIFO', 'depthchart/prices.json was not read because it is not a regular file (replace it with a plain file)'],
    ['oversized', 'depthchart/prices.json was not read because it is larger than 1 MB (keep it under 1 MB)'],
  ];
  for (const [kind, said] of cases) {
    it(`${kind}: once as a notice at start-up, and by status`, async () => {
      const dir = await tmpDir();
      const store = createStore(dir);
      await store.init();
      await store.saveRecording(recording(new Date(Date.UTC(2026, 11, 1)), 'Where is my order?'));
      const prices = JSON.stringify({ 'openai:fake-other': { inputPerMTok: 1, outputPerMTok: 2, asOf: '2026-12-01' } });
      await plant(join(dir, 'depthchart', 'prices.json'), kind, prices, SMALL_FILE_BYTES, await tmpDir());

      const app = await serve(dir);
      expect((await notices(app)).filter((m) => m === said)).toHaveLength(1);
      await cleanup.pop()!();

      const t = terminal();
      expect(await main(['status', '--dir', dir], t.io)).toBe(0);
      expect(t.err).toContain(said);
    });
  }
});

it.skipIf(process.platform === 'win32')('replay says once that a prices file was refused', async () => {
  const fake = await startFakeProvider();
  cleanup.push(() => fake.close());
  const dir = await tmpDir();
  const store = createStore(dir);
  await store.init();
  const rec = recording(new Date(Date.UTC(2026, 11, 1)), 'Where is my order?');
  await store.saveRecording(rec);
  await plant(join(dir, 'depthchart', 'prices.json'), 'link out of the folder', '{}', SMALL_FILE_BYTES, await tmpDir());
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { out: (l) => void out.push(l), err: (l) => void err.push(l), ask: async () => '', env: { OPENAI_API_KEY: 'sk-replay-0123456789abcdef' } };
  const groups = await (async () => {
    const t = terminal();
    await main(['groups', '--json', '--dir', dir], t.io);
    return JSON.parse(t.out.join('\n'));
  })();
  const said = 'depthchart/prices.json was not read because it is a symbolic link (copy the file instead)';
  // asked and answered no, sent, and sent with --json
  for (const extra of [[], ['--yes'], ['--yes', '--json']]) {
    out.length = 0;
    err.length = 0;
    const argv = ['replay', groups[0].id, '--dir', dir, '--on', 'openai:fake-other', ...extra, '--openai-upstream', fake.openaiBase, '--anthropic-upstream', fake.anthropicBase];
    expect(await main(argv, io), extra.join(' ')).toBe(0);
    expect([...out, ...err].filter((line) => line.includes('prices.json')), extra.join(' ')).toEqual([said]);
  }
});

it.skipIf(process.platform === 'win32')('status says a prices file was refused in a folder with nothing recorded yet', async () => {
  const dir = await tmpDir();
  await plant(join(dir, 'depthchart', 'prices.json'), 'link out of the folder', '{}', SMALL_FILE_BYTES, await tmpDir());
  const t = terminal();
  expect(await main(['status', '--dir', dir], t.io)).toBe(0);
  expect(t.err).toContain('depthchart/prices.json was not read because it is a symbolic link (copy the file instead)');
  expect(existsSync(join(dir, '.depthchart'))).toBe(false);
});

it('run files are read one at a time, however many there are', async () => {
  const dir = await tmpDir();
  const start = Date.UTC(2026, 11, 1);
  const callId = newRecordingId(new Date(start));
  for (let i = 0; i < 20; i += 1) {
    const id = newRecordingId(new Date(start + (i + 1) * 1000));
    await mkdir(join(dir, '.depthchart', 'runs', id), { recursive: true });
    await writeFile(join(dir, '.depthchart', 'runs', id, 'run.json'), JSON.stringify(runFile(id, callId)));
  }
  let open = 0;
  let most = 0;
  const original = fsPromises.open.bind(fsPromises);
  const spy = vi.spyOn(fsPromises, 'open').mockImplementation((async (...args: Parameters<typeof fsPromises.open>) => {
    const counted = String(args[0]).endsWith('run.json');
    if (counted) most = Math.max(most, (open += 1));
    const handle = await original(...args);
    if (counted) {
      const close = handle.close.bind(handle);
      handle.close = async () => {
        open -= 1;
        return close();
      };
    }
    return handle;
  }) as typeof fsPromises.open);
  try {
    expect(await createRunStore(dir).listRuns()).toHaveLength(20);
  } finally {
    spy.mockRestore();
  }
  expect(most).toBe(1);
});

describe('safeRead on a file system that reads short', () => {
  /** Every read returns at most 7 bytes, as a FUSE or network file system may in the middle of a file. */
  function readsShort() {
    const original = fsPromises.open.bind(fsPromises);
    return vi.spyOn(fsPromises, 'open').mockImplementation((async (...args: Parameters<typeof fsPromises.open>) => {
      const handle = await original(...args);
      const read = handle.read.bind(handle) as (...a: any[]) => Promise<{ bytesRead: number; buffer: Buffer }>;
      (handle as any).read = (buffer: Buffer, offset: number, length: number, position: number) => read(buffer, offset, Math.min(length, 7), position);
      return handle;
    }) as typeof fsPromises.open);
  }

  it('reads a whole file, so it is not judged damaged, nor a lock or server.json stale', async () => {
    const dir = await tmpDir();
    const text = JSON.stringify({ ok: true, padding: 'x'.repeat(200) });
    await writeFile(join(dir, 'a.json'), text);
    const server = { pid: process.pid, port: 4999, url: 'http://127.0.0.1:4999', version: '0.2.0', startedAt: new Date().toISOString(), temporary: false };
    await mkdir(join(dir, '.depthchart'), { recursive: true });
    await writeFile(join(dir, '.depthchart', 'server.json'), JSON.stringify(server));
    const spy = readsShort();
    try {
      expect(await safeRead(join(dir, 'a.json'), 1000)).toBe(text);
      expect(await readInstance(dir)).toMatchObject({ pid: process.pid, port: 4999 });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('safeRead', () => {
  it('reads a regular file, and says a missing one is missing', async () => {
    const dir = await tmpDir();
    await writeFile(join(dir, 'a.json'), '{"ok":true}');
    expect(await safeRead(join(dir, 'a.json'), 100)).toBe('{"ok":true}');
    await expect(safeRead(join(dir, 'none.json'), 100)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.skipIf(process.platform === 'win32')('refuses a link, even to a regular file beside it, a device, a FIFO and a file over the limit', async () => {
    const dir = await tmpDir();
    await writeFile(join(dir, 'real.json'), '{}');
    await symlink('real.json', join(dir, 'link.json'));
    execFileSync('mkfifo', [join(dir, 'fifo.json')]);
    fifos.push(join(dir, 'fifo.json'));
    await writeFile(join(dir, 'big.json'), 'x'.repeat(101));
    const refused = async (file: string, reason: string) => {
      const err = await safeRead(file, 100).catch((e) => e);
      expect(err, file).toBeInstanceOf(RefusedFileError);
      expect(err.reason, file).toBe(reason);
    };
    await refused(join(dir, 'link.json'), 'is a symbolic link');
    await refused('/dev/zero', 'is not a regular file');
    await refused(join(dir, 'fifo.json'), 'is not a regular file');
    await refused(join(dir, 'big.json'), 'is larger than 100 bytes');
    expect(await readdir(dir)).toHaveLength(4);
  });
});
