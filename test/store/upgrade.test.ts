import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { main, type CliIo } from '../../src/cli.js';
import { startCommand } from '../../src/cli/start.js';
import { startServer, type RunningServer } from '../../src/server/server.js';
import type { Recording } from '../../src/shared/types.js';
import { newRecordingId, recordingPath } from '../../src/store/paths.js';
import { createStore } from '../../src/store/store.js';
import { fakeNonStreamBody } from '../../src/demo/fake.js';
import { closedPort, FIXTURE_UI_DIR, readJson, tmpDir, waitFor } from '../helpers.js';

// 0.1.0 was called Sapphire and kept its files in .sapphire/ and sapphire/cases/. Nothing is
// moved for the user: Depth Chart says what to run, in a form that works.

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!().catch(() => undefined);
});

function recording(at: Date, user: string): Recording {
  const body = { model: 'fake-small', messages: [{ role: 'system', content: 'You triage support tickets for a small shop.' }, { role: 'user', content: user }] };
  return {
    version: 1,
    id: newRecordingId(at),
    recordedAt: at.toISOString(),
    provider: 'openai',
    kind: 'openai.chat',
    upstream: 'https://api.openai.com/v1',
    path: '/chat/completions',
    model: 'fake-small',
    request: { headers: { 'content-type': 'application/json' }, body },
    response: { status: 200, streamed: false, body: fakeNonStreamBody(body, 'openai.chat') },
    timing: { firstByteMs: 5, totalMs: 10 },
    usage: { inputTokens: 20, outputTokens: 10, estimated: false },
  };
}

/** A folder as 0.1.0 left it: one recording and one kept case. */
async function oldProject(): Promise<string> {
  const dir = await tmpDir();
  const start = Date.UTC(2026, 10, 20);
  const rec = recording(new Date(start), 'My parcel never came');
  const kept = recording(new Date(start + 1000), 'I was charged twice');
  const file = recordingPath(dir, rec.id).replace(join(dir, ".depthchart"), join(dir, ".sapphire"));
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(rec));
  await writeFile(join(dir, '.sapphire', '.gitignore'), '*\n');
  await mkdir(join(dir, 'sapphire', 'cases'), { recursive: true });
  await writeFile(join(dir, 'sapphire', 'cases', `${kept.id}.json`), JSON.stringify({ ...kept, group: 'Ticket triage' }));
  return dir;
}

async function serve(dir: string): Promise<RunningServer> {
  const port = await closedPort();
  const app = await startServer({ dir, port: 0, openaiUpstream: `http://127.0.0.1:${port}/v1`, anthropicUpstream: `http://127.0.0.1:${port}`, uiDir: FIXTURE_UI_DIR, env: {} });
  cleanup.push(() => app.close());
  return app;
}

const notices = async (app: RunningServer): Promise<string[]> =>
  (await readJson(await fetch(`${app.url}/api/status`, { headers: { 'x-depthchart-token': app.token } }))).notices.map((n: any) => n.message);

const upgradeLine = (lines: string[]) => lines.find((line) => line.includes('Depth Chart 0.1.0'));

/** The commands a line tells the user to run. */
const commandsIn = (line: string) => line.slice(line.lastIndexOf(' run: ') + ' run: '.length);

function terminal(): { io: CliIo; out: string[]; err: string[]; signals: EventEmitter } {
  const out: string[] = [];
  const err: string[] = [];
  const signals = new EventEmitter();
  return { io: { out: (l) => void out.push(l), err: (l) => void err.push(l), ask: async () => '', env: {}, signals }, out, err, signals };
}

it('a 0.1.0 folder: the server says what to run, moves nothing, and once the commands have run everything loads', async () => {
  const dir = await oldProject();
  const app = await serve(dir);
  const line = upgradeLine(await notices(app));
  expect(line).toBeDefined();
  expect(line).toContain('.sapphire and sapphire/cases');
  // the server has made an empty .depthchart, so a plain mv would land inside it
  expect(commandsIn(line!)).toBe('rm -r .depthchart && mv .sapphire .depthchart && mv sapphire depthchart');
  expect(existsSync(join(dir, '.sapphire'))).toBe(true);
  expect(existsSync(join(dir, 'sapphire', 'cases'))).toBe(true);
  await cleanup.pop()!();

  execFileSync('sh', ['-c', commandsIn(line!)], { cwd: dir });
  const after = await serve(dir);
  const groups = await readJson(await fetch(`${after.url}/api/groups`, { headers: { 'x-depthchart-token': after.token } }));
  expect(groups.reduce((n: number, g: any) => n + g.calls, 0)).toBe(2);
  expect(upgradeLine(await notices(after))).toBeUndefined();
});

it('says nothing when the new folders already hold data', async () => {
  const dir = await oldProject();
  const store = createStore(dir);
  await store.init();
  await store.saveRecording(recording(new Date(Date.UTC(2026, 11, 1)), 'Recorded with 0.2.0'));
  const app = await serve(dir);
  expect(upgradeLine(await notices(app))).toBeUndefined();
  const t = terminal();
  expect(await main(['status', '--dir', dir], t.io)).toBe(0);
  expect(upgradeLine([...t.out, ...t.err])).toBeUndefined();
});

it('status, run and start each print the line, with the commands that work at that moment', async () => {
  const dir = await oldProject();
  const status = terminal();
  expect(await main(['status', '--dir', dir], status.io)).toBe(0);
  // nothing has made .depthchart yet
  expect(commandsIn(upgradeLine(status.out)!)).toBe('mv .sapphire .depthchart && mv sapphire depthchart');

  const port = await closedPort();
  const nowhere = ['--openai-upstream', `http://127.0.0.1:${port}/v1`, '--anthropic-upstream', `http://127.0.0.1:${port}`];
  const run = terminal();
  expect(await main(['run', '--dir', dir, '--port', String(await closedPort()), ...nowhere, '--', process.execPath, '-e', ''], run.io)).toBe(0);
  expect(commandsIn(upgradeLine(run.err)!)).toBe('rm -r .depthchart && mv .sapphire .depthchart && mv sapphire depthchart');

  const start = terminal();
  const started = startCommand(['--dir', dir, '--port', String(await closedPort()), '--no-open', ...nowhere], start.io, dir, true, { uiDir: FIXTURE_UI_DIR });
  await waitFor(() => upgradeLine(start.err));
  expect(commandsIn(upgradeLine(start.err)!)).toBe('rm -r .depthchart && mv .sapphire .depthchart && mv sapphire depthchart');
  start.signals.emit('SIGTERM');
  expect(await started).toBe(0);
});

it('when depthchart/ is there already, the kept cases are moved into it rather than the folder', async () => {
  const dir = await oldProject();
  await mkdir(join(dir, 'depthchart'), { recursive: true });
  await writeFile(join(dir, 'depthchart', 'prices.json'), '{}');
  const t = terminal();
  expect(await main(['status', '--dir', dir], t.io)).toBe(0);
  const commands = commandsIn(upgradeLine(t.out)!);
  expect(commands).toBe('mv .sapphire .depthchart && mv sapphire/cases depthchart/cases');
  execFileSync('sh', ['-c', commands], { cwd: dir });
  expect(existsSync(join(dir, 'depthchart', 'cases'))).toBe(true);
  expect(existsSync(join(dir, 'depthchart', 'prices.json'))).toBe(true);
});
