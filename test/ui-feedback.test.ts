// The app's Feedback link: one quiet word at the right of the status bar, opening the bug
// form on GitHub with the version filled in, in a new tab that learns nothing of the app.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { SECURITY_HEADERS } from '../src/server/security.js';
import { feedbackUrl } from '../src/shared/feedback.js';
import type { AppState } from '../src/shared/types.js';
import { feedbackHref } from '../ui/src/format.js';

// loaded by path at run time: the type-check of test/ does not compile JSX
const statusBar = () => import('../ui/src/components/StatusBar.tsx' as string);
const draw = (component: unknown, props: Record<string, unknown>) => renderToStaticMarkup(createElement(component as never, props as never));

const state: AppState = {
  recording: true,
  dir: '/Users/someone/made-up-project',
  port: 4664,
  baseUrls: { openai: 'http://127.0.0.1:4664/openai/v1', anthropic: 'http://127.0.0.1:4664/anthropic' },
  upstreams: { openai: 'https://api.openai.com/v1', anthropic: 'https://api.anthropic.com', google: 'https://generativelanguage.googleapis.com/v1beta' },
  calls: 12,
  fromRepository: 0,
  bytes: 4096,
  version: '0.2.1',
  demo: false,
};

/** Each link in the markup: its attributes, names lowercased, and its text. */
function linksIn(html: string): Array<{ attrs: Record<string, string>; text: string }> {
  return [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map(([, attrs, text]) => ({
    attrs: Object.fromEntries([...attrs.matchAll(/\s([a-zA-Z-]+)="([^"]*)"/g)].map(([, name, value]) => [name.toLowerCase(), value.replace(/&amp;/g, '&')])),
    text,
  }));
}

it('links to the bug form with the version filled in, and nothing else', () => {
  expect(feedbackHref('0.2.1')).toBe('https://github.com/JayGadhia1/depthchart/issues/new?template=bug.yml&version=0.2.1');
  // the same address `depthchart feedback` builds, from what the app knows
  expect(feedbackHref('0.2.1')).toBe(feedbackUrl('bug', { version: '0.2.1' }));
  expect(feedbackHref('1.0.0+a&b')).toBe('https://github.com/JayGadhia1/depthchart/issues/new?template=bug.yml&version=1.0.0%2Ba%26b');
});

it('draws one Feedback link, last in the status bar, to a new tab with no opener and no referrer', async () => {
  const { StatusBar } = await statusBar();
  const html = draw(StatusBar, { state, onToggleRecording: () => undefined });
  const links = linksIn(html);
  expect(links).toHaveLength(1);
  const [link] = links;
  expect(link.text).toBe('Feedback');
  expect(link.attrs.href).toBe('https://github.com/JayGadhia1/depthchart/issues/new?template=bug.yml&version=0.2.1');
  expect(link.attrs.target).toBe('_blank');
  expect(link.attrs.rel).toBe('noopener noreferrer');
  expect(link.attrs.referrerpolicy).toBe('no-referrer');
  // after the version, at the right end
  expect(html.indexOf('Depth Chart 0.2.1')).toBeGreaterThan(html.indexOf('<span class="sp">'));
  expect(html.indexOf('>Feedback</a>')).toBeGreaterThan(html.indexOf('Depth Chart 0.2.1'));
  expect(html.trimEnd().endsWith('>Feedback</a></footer>')).toBe(true);
  // nothing of the app's own: its folder, its port, where its calls go
  for (const word of ['made-up-project', '4664', '127.0.0.1', 'api.openai.com']) expect(link.attrs.href, word).not.toContain(word);
});

it('draws no link before the state, and its version, have loaded', async () => {
  const { StatusBar } = await statusBar();
  expect(linksIn(draw(StatusBar, { state: null, onToggleRecording: () => undefined }))).toEqual([]);
});

it('needs no change to the content security policy: following a link loads nothing into the page', () => {
  expect(SECURITY_HEADERS['content-security-policy']).toBe(
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  expect(SECURITY_HEADERS['referrer-policy']).toBe('no-referrer');
});
