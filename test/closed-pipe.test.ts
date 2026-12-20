import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { tmpDir } from './helpers.js';

// run through node: on Windows node_modules/.bin/tsx is a shim spawn cannot start without a shell
const TSX_CLI = 'node_modules/tsx/dist/cli.mjs';

/**
 * Runs the CLI with its stdout piped to a reader that has already gone: the reader of `| head` closing.
 * Every write the CLI makes then fails with EPIPE. Resolves with the exit code and what reached stderr.
 */
async function runWithClosedStdout(args: string[]): Promise<{ code: number | null; stderr: string }> {
  const child = spawn(process.execPath, [TSX_CLI, 'src/cli.ts', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  child.stdout.once('data', () => child.stdout.destroy());
  child.stdout.destroy();
  const [code] = (await once(child, 'close')) as [number | null];
  return { code, stderr };
}

const quietly = (result: { stderr: string }) => {
  expect(result.stderr).not.toMatch(/Unhandled 'error'/);
  expect(result.stderr).not.toMatch(/EPIPE/);
  expect(result.stderr).not.toMatch(/\n\s+at /);
};

it('--help ends quietly when stdout is closed', async () => {
  const result = await runWithClosedStdout(['--help']);
  quietly(result);
  expect(result.code).toBe(0);
});

it('--version ends quietly when stdout is closed', async () => {
  const result = await runWithClosedStdout(['--version']);
  quietly(result);
  expect(result.code).toBe(0);
});

it('feedback --no-open ends quietly when stdout is closed', async () => {
  const result = await runWithClosedStdout(['feedback', '--no-open']);
  quietly(result);
  expect(result.code).toBe(0);
});

it('a listing command ends quietly when stdout is closed', async () => {
  const dir = await tmpDir();
  for (const command of ['status', 'groups']) {
    const result = await runWithClosedStdout([command, '--dir', dir]);
    quietly(result);
    expect(result.code).toBe(0);
  }
});

it('keeps the exit code the command would have had', async () => {
  const result = await runWithClosedStdout(['groups', '--dir', '/no/such/folder/for/depthchart']);
  quietly(result);
  expect(result.code).toBe(2);
});
