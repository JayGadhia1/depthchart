// An open tab once Depth Chart has stopped: it says so, plainly, and nothing in it looks live (no
// "Recording" dot, no browser's "Failed to fetch"). And the app on a phone: the replay dialog
// keeps inside the screen, and the top bars cut a long name rather than run it into what follows.
import { readFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { AppState } from '../src/shared/types.js';
import { STOPPED } from '../ui/src/format.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const draw = (component: unknown, props: Record<string, unknown>) => renderToStaticMarkup(createElement(component as never, props as never));
const state: AppState = {
  recording: true,
  dir: '/tmp/demo',
  port: 4665,
  baseUrls: { openai: 'http://127.0.0.1:4665/openai/v1', anthropic: 'http://127.0.0.1:4665/anthropic' },
  upstreams: { openai: 'http://127.0.0.1:5000/v1', anthropic: 'http://127.0.0.1:5000', google: 'http://127.0.0.1:5000/v1beta' },
  calls: 19,
  fromRepository: 0,
  bytes: 1000,
  version: '0.3.1',
  demo: true,
};

it('says in the status bar that Depth Chart has stopped, with no recording dot and no Pause button', async () => {
  const { StatusBar } = await import('../ui/src/components/StatusBar.tsx' as string);
  const live = draw(StatusBar, { state, onToggleRecording: () => undefined });
  expect(live).toContain('<b aria-live="polite">Recording</b>');
  const stopped = draw(StatusBar, { state, stopped: true, onToggleRecording: () => undefined });
  expect(stopped).toContain('<b aria-live="polite">Stopped</b>');
  expect(stopped).toContain('127.0.0.1:4665 is not answering');
  expect(stopped).not.toContain('Recording');
  expect(stopped).not.toContain('<button');
  expect(stopped).not.toContain('dot rec');
});

it('says what to do across the page once the server has stopped, and follows the event stream to know it', async () => {
  expect(STOPPED).toBe('Depth Chart has stopped. Start it again, then reload this page.');
  const app = await readFile('ui/src/App.tsx', 'utf8');
  expect(app).toContain('}, setConnected),');
  expect(app).toContain('{!connected && (');
  expect(app).toContain('<StatusBar state={state} stopped={!connected} onToggleRecording={toggleRecording} />');
});

it('turns a request nothing answers into that sentence, not the browser’s own words', async () => {
  vi.stubGlobal('document', { querySelector: () => ({ getAttribute: () => 'token' }) });
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('Failed to fetch');
  });
  const { api, ApiError } = await import('../ui/src/api.ts' as string);
  const err = await api.groups().catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect((err as Error).message).toBe(STOPPED);
});

it('hears that the stream is up, and that a reconnect found nothing', async () => {
  vi.stubGlobal('document', { querySelector: () => ({ getAttribute: () => 'token' }) });
  let calls = 0;
  vi.stubGlobal('fetch', async () => {
    calls += 1;
    // up once, with a stream that ends at once (the server closing it), then nothing answers
    if (calls === 1) return new Response(new ReadableStream({ start: (c) => c.close() }), { status: 200 });
    throw new TypeError('Failed to fetch');
  });
  vi.useFakeTimers();
  const { subscribe } = await import('../ui/src/api.ts' as string);
  const heard: boolean[] = [];
  const stop = subscribe(() => undefined, (up: boolean) => heard.push(up));
  await vi.advanceTimersByTimeAsync(1500);
  stop();
  vi.useRealTimers();
  expect(heard.slice(0, 2)).toEqual([true, false]);
});

it('keeps the replay dialog inside a phone’s screen, each estimate row’s host on a line of its own', async () => {
  const css = await readFile('ui/src/styles/components.css', 'utf8');
  const phone = css.slice(css.indexOf('@media (max-width: 640px)'));
  expect(phone).toContain('.scrim > .dialog { min-width: 0; }');
  expect(phone).toContain('.est tr { display: grid; grid-template-columns: minmax(0, 1fr) auto auto;');
  expect(phone).toContain('.est td.wide { grid-column: 1 / -1; grid-row: 2; width: auto; max-width: none; white-space: normal; overflow-wrap: anywhere; }');
});

it('cuts a page’s name in its top bar on a phone, and puts the folder’s name on a line of its own', async () => {
  const css = await readFile('ui/src/styles/shell.css', 'utf8');
  const phone = css.slice(css.lastIndexOf('@media (max-width: 640px)'));
  expect(phone).toContain('.side { flex-wrap: wrap; } .side .vault { flex: 1 0 100%; }');
  expect(phone).toContain('.top .crumb { overflow: hidden; } .top .crumb > a, .top .crumb > .sep, .top .crumb > .t3 { display: none; }');
});
