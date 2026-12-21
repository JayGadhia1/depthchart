// The app in the demo (AppState.demo): a label across the top of every page, the demo's fake
// models alone in the model picker, and its prices said to be made up wherever they are shown,
// so that no screenshot of it passes for real results.
import { readFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { Estimate, PricedModel } from '../src/shared/types.js';
import { priceNote } from '../ui/src/format.js';
import { DEMO_PRICES_NOTE, demoKeysLine, dialogWords, estimateNotes, priceOrigin, priceSources, suggestModels } from '../ui/src/replay.js';

// loaded by path at run time: the type-check of test/ does not compile JSX
const draw = (component: unknown, props: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(component as never, props as never));
const text = (html: string) => html.replace(/<[^>]*>/g, '').replace(/&#x27;|&#39;/g, "'");

const demoModel = (provider: PricedModel['provider'], model: string, input: number, output: number): PricedModel => ({
  provider,
  model,
  inputPerMTok: input,
  outputPerMTok: output,
  source: 'demo',
  asOf: '2026-12-17',
  priceCheck: null,
});
const MODELS = [demoModel('openai', 'fake-small', 1, 4), demoModel('openai', 'fake-terse', 0.5, 2), demoModel('anthropic', 'fake-wordy', 2, 8)];
const STARTER = { provider: 'openai' as const, model: 'fake-small' };

it('says “Demo: fake models, made-up prices” across the top of every page in the demo, and nowhere else', async () => {
  const { DemoBar, DEMO_LABEL } = await import('../ui/src/components/DemoBar.tsx' as string);
  expect(DEMO_LABEL).toBe('Demo: fake models, made-up prices');
  const html = draw(DemoBar);
  expect(text(html)).toBe(DEMO_LABEL);
  expect(html).toMatch(/^<div class="demo-bar" role="note"/);
  // drawn by the frame itself, above the sidebar and every page, whenever the server says it is the demo
  const app = await readFile('ui/src/App.tsx', 'utf8');
  expect(app).toContain("<div className={cx('app', state?.demo && 'demo')}>\n        {state?.demo && <DemoBar />}");
  // across the whole width, in a row of its own that nothing scrolls away, on a wide screen and a phone
  const css = await readFile('ui/src/styles/shell.css', 'utf8');
  expect(css).toMatch(/\.demo-bar \{ grid-column: 1 \/ -1; grid-row: 1;/);
  expect(css).toContain('.app.demo { grid-template-rows: 28px minmax(0, 1fr) 24px; }');
  expect(css).toContain('.app.demo { grid-template-rows: 28px auto minmax(0, 1fr) 24px; }');
});

it('offers the demo’s models alone: not what was typed, and no provider whose ids must be typed', () => {
  const all = suggestModels('', MODELS, null, STARTER, { listedOnly: true });
  expect(all.groups.flatMap((g) => g.items.map((i) => i.model))).toEqual(['fake-terse', 'fake-small', 'fake-wordy']);
  expect(all.unpriced).toEqual([]);
  expect(all.asTyped).toBeNull();
  // a real model's name typed in finds nothing to pick
  const typed = suggestModels('gpt-5', MODELS, null, STARTER, { listedOnly: true });
  expect(typed).toEqual({ groups: [], asTyped: null, unpriced: [] });
  // outside the demo, what was typed stays a choice, as before
  expect(suggestModels('gpt-5', MODELS, null, STARTER).asTyped).toBe('gpt-5');
});

it('says a demo price is made up, in the picker, beside a run’s cost and in sight under the estimate', () => {
  expect(priceOrigin(MODELS[0])).toBe('Per million tokens, made up for the demo');
  expect(priceNote({ source: 'demo', asOf: '2026-12-17' })).toBe('a made-up price, the demo’s own');
  const estimate: Estimate = {
    requests: 6,
    maxRequests: 18,
    cannotReplay: [],
    fromCases: 0,
    fromRepository: 0,
    undercounted: 0,
    rebuilt: 0,
    fromCaseTurns: 0,
    perTarget: (['fake-terse', 'fake-wordy'] as const).map((model) => ({
      target: { id: `openai-${model}`, provider: 'openai' as const, model },
      inputTokens: 300,
      outputTokens: 60,
      costUsd: 0.0003,
      estimated: true,
      price: { source: 'demo' as const, asOf: '2026-12-17' },
      maxOutputTokens: null,
      upToUsd: null,
      noOutputLimit: 3,
      priceCheck: null,
      priceWarning: null,
      assumedImages: 0,
      imageNote: null,
      documentPages: 0,
      pdfDocuments: 0,
      pdfAllowanceUsd: null,
      unboundedDocuments: 0,
      textFiles: 0,
      documentNote: null,
      ceilingNotes: [],
    })),
    overCap: false,
    missingKeys: [],
    confirm: 'c',
  } as Estimate;
  expect(DEMO_PRICES_NOTE).toBe('Prices made up for the demo: not what any real model costs.');
  expect(priceSources(estimate)).toBe(DEMO_PRICES_NOTE);
  const notes = estimateNotes(estimate);
  expect(notes.shown).toContain(DEMO_PRICES_NOTE);
  expect(notes.folded.join(' ')).not.toContain('made up');
});

it('words the replay dialog for the demo: its fake models, a made-up key, nothing billed', async () => {
  expect(dialogWords(true)).toEqual({
    sub: 'Each call is sent again to the demo’s fake models below.',
    foot: 'Fake models, made-up prices: nothing is billed. Nothing is sent until you press Run.',
  });
  // as before outside the demo
  expect(dialogWords(false)).toEqual({
    sub: 'Each call is sent again to the models below, with your own keys.',
    foot: 'Billed to your provider accounts. Nothing is sent until you press Run.',
  });
  expect(demoKeysLine('127.0.0.1:53121')).toBe('Every request goes to the demo’s fake provider on 127.0.0.1:53121, with a made-up key.');
  const dialog = await readFile('ui/src/components/ReplayDialog.tsx', 'utf8');
  expect(dialog).toContain('const words = dialogWords(demo);');
  expect(dialog).toContain('listedOnly={demo}');
  const group = await readFile('ui/src/pages/Group.tsx', 'utf8');
  expect(group).toContain('demo={state.demo}');
});
