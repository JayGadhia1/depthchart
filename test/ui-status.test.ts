import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { MANY_PROMPTS_NOTICE } from '../src/group/grouper.js';
import { ENV_NAMES } from '../src/replay/keys.js';
import type { StatusInfo } from '../src/shared/types.js';
import { upgradeNotice } from '../src/store/legacy.js';
import { KEY_VARIABLES, keySource, formatUptime } from '../ui/src/status.js';
import { tmpDir } from './helpers.js';

it('says how long Depth Chart has been running in the two largest units', () => {
  expect(formatUptime(0)).toBe('0 s');
  expect(formatUptime(45)).toBe('45 s');
  expect(formatUptime(60)).toBe('1 min');
  expect(formatUptime(12 * 60 + 59)).toBe('12 min');
  expect(formatUptime(3600)).toBe('1 h');
  expect(formatUptime(2 * 3600 + 14 * 60 + 5)).toBe('2 h 14 min');
  expect(formatUptime(86_400)).toBe('1 day');
  expect(formatUptime(3 * 86_400 + 4 * 3600 + 59)).toBe('3 days 4 h');
});

it('says where each key comes from, naming the variable, and never needs the key', () => {
  expect(keySource('openai', 'env')).toBe('from OPENAI_API_KEY');
  expect(keySource('google', 'env')).toBe('from GOOGLE_GENERATIVE_AI_API_KEY');
  expect(keySource('anthropic', 'session')).toBe('set in this session');
  expect(keySource('anthropic', null)).toBe('not set');
  // the variables are the ones the server reads
  expect(KEY_VARIABLES).toEqual(ENV_NAMES);
});

// ---- the Status page and the notices, drawn to markup

const statusPage = () => import('../ui/src/pages/Status.tsx' as string);
const noticesList = () => import('../ui/src/components/Notices.tsx' as string);
const draw = (component: unknown, props: Record<string, unknown>) => renderToStaticMarkup(createElement(component as never, props as never));
const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
const now = new Date('2026-12-17T10:00:00Z');

const status = (over: Partial<StatusInfo['upstreams'][number]> = {}): StatusInfo => ({
  version: '0.2.0',
  node: 'v22.12.0',
  platform: 'darwin',
  startedAt: '2026-12-17T09:00:00Z',
  uptimeSeconds: 3600,
  recording: true,
  dir: '/tmp/project',
  port: 4664,
  url: 'http://127.0.0.1:4664',
  upstreams: [
    { provider: 'openai', url: 'http://127.0.0.1:4663/v1', calls: 4, errors: 1, lastCallAt: '2026-12-17T09:59:00Z', lastStatus: 200, lastError: null, lastErrorAt: null, ...over },
  ],
  keys: { openai: null, anthropic: null, google: null },
  storage: { recordings: 4, kept: 0, fromRepository: 0, groups: 1, runs: 0, bytes: 2048 },
  notices: [],
  keyProblem: null,
});

it('says when the last error happened, beside it', async () => {
  const { StatusSections } = await statusPage();
  const html = draw(StatusSections, { status: status({ lastError: 'the upstream answered 502', lastErrorAt: '2026-12-17T09:52:00Z' }), state: null, now });
  expect(html).toMatch(/the upstream answered 502 <span class="t3" title="[^"]+">8 min ago<\/span><\/td>/);
  // no error, no time
  expect(draw(StatusSections, { status: status(), state: null, now })).toMatch(/<td class="wide"><span class="t3">–<\/span><\/td>/);
});

it('shows the upgrade notice and the grouping notice as text, in the page’s notices and on the Status page', async () => {
  // a folder as 0.1.0 left it, as the server finds it at start-up
  const dir = await tmpDir();
  await mkdir(join(dir, '.sapphire', 'recordings'), { recursive: true });
  const upgrade = await upgradeNotice(dir);
  expect(upgrade).toContain('mv .sapphire .depthchart');
  const messages = [upgrade!, MANY_PROMPTS_NOTICE, 'Skipped a damaged file: .depthchart/recordings/2026-12-17/x.json (is a symbolic link; not read)'];

  const { Notices, NoticesContext } = await noticesList();
  const notices = messages.map((message, id) => ({ id, level: 'info', message }));
  const html = renderToStaticMarkup(
    createElement(NoticesContext.Provider as never, { value: { notices, dismiss: () => undefined } } as never, createElement(Notices as never)),
  );
  for (const message of messages) expect(html).toContain(`<div class="text">${escapeHtml(message)}</div>`);

  const { StatusSections } = await statusPage();
  const page = draw(StatusSections, { status: { ...status(), notices: messages.map((message) => ({ at: '2026-12-17T09:58:00Z', level: 'info', message })) }, state: null, now });
  for (const message of messages) expect(page).toContain(escapeHtml(message));
});
