import { readFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { Estimate } from '../src/shared/types.js';
import {
  dialogWords,
  ESTIMATE_TILDE_NOTE,
  estimateCost,
  estimateNotes,
  estimateTotal,
  priceSources,
  refusedText,
  replayTitle,
  RUN_SETTLE_MS,
  runClickCounts,
} from '../ui/src/replay.js';

// Components are loaded by path at run time: the type-check of test/ does not compile JSX.
const dialog = () => import('../ui/src/components/ReplayDialog.tsx' as string);

// ---- Run cannot be pressed by the click that asked for the estimate

it('ignores a click on Run that comes too soon after the estimate, or is the second of a double-click', () => {
  const arrived = 10_000;
  expect(RUN_SETTLE_MS).toBe(600);
  expect(runClickCounts(arrived, arrived + 100, 1)).toBe(false);
  expect(runClickCounts(arrived, arrived + 599, 1)).toBe(false);
  expect(runClickCounts(arrived, arrived + 600, 1)).toBe(true);
  // a click from the keyboard has a detail of 0
  expect(runClickCounts(arrived, arrived + 2000, 0)).toBe(true);
  // the second click of a double-click, however late
  expect(runClickCounts(arrived, arrived + 2000, 2)).toBe(false);
});

it('draws Estimate and Run as two buttons, so a click on one never lands on the other', async () => {
  const src = await readFile('ui/src/components/ReplayDialog.tsx', 'utf8');
  expect(src).toMatch(/key="estimate"/);
  expect(src).toMatch(/key="run"/);
  expect(src).toMatch(/runClickCounts\(/);
});

// ---- the words a person reads before spending

const target = (provider: 'openai' | 'anthropic' | 'google', model: string) => ({ id: `${provider}-${model}`, provider, model });
const bundled = { source: 'bundled' as const, asOf: '2026-11-03' };
const override = { source: 'override' as const, asOf: '2026-12-01' };
function estimate(perTarget: Array<Partial<Estimate['perTarget'][number]> & { model: string }>): Estimate {
  return {
    requests: perTarget.length * 24,
    maxRequests: perTarget.length * 72,
    cannotReplay: [],
    fromCases: 0,
    fromRepository: 0,
    undercounted: 0,
    rebuilt: 0,
    fromCaseTurns: 0,
    perTarget: perTarget.map(({ model, ...rest }) => ({
      target: target('anthropic', model),
      inputTokens: 100,
      outputTokens: 20,
      costUsd: null,
      estimated: false,
      price: null,
      maxOutputTokens: null,
      upToUsd: null,
      noOutputLimit: 0,
      priceCheck: null,
      priceWarning: null,
      assumedImages: 0,
      imageNote: null,
      documentPages: 0,
      unboundedDocuments: 0,
      textFiles: 0,
      pdfDocuments: 0,
      pdfAllowanceUsd: null,
      documentNote: null,
      ceilingNotes: [],
      ...rest,
    })),
    overCap: false,
    missingKeys: [],
    confirm: 'c',
  };
}

it('names how many calls a replay sends in its title', () => {
  expect(replayTitle(24, 'all')).toBe('Replay 24 calls');
  expect(replayTitle(24, 10)).toBe('Replay 10 calls');
  expect(replayTitle(7, 10)).toBe('Replay 7 calls');
  expect(replayTitle(1, 'all')).toBe('Replay 1 call');
});

it('gives each model’s cost, marked ~ when it rests on estimated tokens', () => {
  expect(estimateCost({ costUsd: 0.021, estimated: false })).toBe('about $0.021');
  expect(estimateCost({ costUsd: 0.021, estimated: true })).toBe('~$0.021');
  expect(estimateCost({ costUsd: null, estimated: false })).toBe('no price on file');
});

it('adds up the total, and says when part of it has no price', () => {
  expect(estimateTotal(estimate([{ model: 'a', costUsd: 0.021, price: bundled }, { model: 'b', costUsd: 0.004, price: bundled }]))).toBe('about $0.025');
  expect(estimateTotal(estimate([{ model: 'a', costUsd: 0.021, price: bundled, estimated: true }, { model: 'b', costUsd: 0.004, price: bundled }]))).toBe('~$0.025');
  expect(estimateTotal(estimate([{ model: 'a', costUsd: 0.021, price: bundled }, { model: 'b' }]))).toBe('about $0.021 + unknown');
  expect(estimateTotal(estimate([{ model: 'a' }, { model: 'b' }]))).toBe('unknown');
});

it('says where the prices came from, naming each source, and which models have none', () => {
  expect(priceSources(estimate([{ model: 'a', costUsd: 0.02, price: bundled }]))).toBe('Prices from Depth Chart’s table, 3 Nov 2026.');
  expect(priceSources(estimate([{ model: 'a', costUsd: 0.02, price: override, priceCheck: 'not-lower' }]))).toBe('Prices from depthchart/prices.json.');
  expect(priceSources(estimate([{ model: 'a', costUsd: 0.02, price: override, priceCheck: 'not-lower' }, { model: 'b', costUsd: 0.01, price: bundled }]))).toBe(
    'Prices from depthchart/prices.json for a; Depth Chart’s table, 3 Nov 2026, for b.',
  );
  expect(priceSources(estimate([{ model: 'a', costUsd: 0.02, price: bundled }, { model: 'gemini-3-flash' }]))).toBe(
    'Prices from Depth Chart’s table, 3 Nov 2026. None on file for gemini-3-flash: add it to depthchart/prices.json.',
  );
  expect(priceSources(estimate([{ model: 'x' }, { model: 'y' }]))).toBe('None on file for x and y: add it to depthchart/prices.json.');
});

it('labels every price from depthchart/prices.json that could not be checked, or is lower than Depth Chart’s own', () => {
  const unchecked = { costUsd: 0.02, price: override, priceCheck: 'unchecked' as const };
  const lower = { costUsd: 0.02, price: override, priceCheck: 'lower' as const };
  expect(priceSources(estimate([{ model: 'a', ...unchecked }, { model: 'b', ...unchecked }]))).toBe('Prices from depthchart/prices.json, not checked.');
  expect(priceSources(estimate([{ model: 'a', ...lower }]))).toBe('Prices from depthchart/prices.json, lower than Depth Chart’s price.');
  expect(priceSources(estimate([{ model: 'a', ...unchecked }, { model: 'b', ...lower }, { model: 'c', costUsd: 0.01, price: bundled }]))).toBe(
    'Prices from depthchart/prices.json, not checked, for a; depthchart/prices.json, lower than Depth Chart’s price, for b; Depth Chart’s table, 3 Nov 2026, for c.',
  );
});

it('says what the run could cost at most in one line in sight, each model’s figure folded, and which models nothing bounds', () => {
  const priced = { costUsd: 0.002, price: bundled };
  expect(estimateNotes(estimate([{ model: 'a', ...priced, upToUsd: 0.0094 }])).shown).toContain('Up to $0.0094 if every answer runs to its output limit.');
  const two = estimateNotes(estimate([{ model: 'a', ...priced, upToUsd: 0.0094 }, { model: 'b', ...priced, upToUsd: 0.038, estimated: true }]));
  // the total in sight, as the mockup has it; each model's own figure under "How this is estimated"
  expect(two.shown).toContain('Up to ~$0.047 if every answer runs to its output limit.');
  expect(two.folded).toContain('Up to $0.0094 on a and ~$0.038 on b.');
  const open = estimateNotes(
    estimate([
      { model: 'a', ...priced, noOutputLimit: 3 },
      { model: 'b', ...priced, noOutputLimit: 3 },
      { model: 'c', ...priced, upToUsd: 0.05 },
    ]),
  );
  // a model nothing bounds: the figure in sight names the one that is bounded, and the others stay in sight too
  expect(open.shown).toContain('Up to $0.05 on c if every answer runs to its output limit.');
  expect(open.shown).toContain('a and b: 3 calls set no output limit, so the cost has no upper bound short of each model’s own maximum.');
  expect(open.folded.join(' ')).not.toContain('Up to');
  expect(estimateNotes(estimate([{ model: 'a', ...priced, noOutputLimit: 1 }])).shown).toContain(
    '1 call sets no output limit, so the cost has no upper bound short of the model’s own maximum.',
  );
  // with no price there is no cost to bound
  const unpriced = estimateNotes(estimate([{ model: 'a', noOutputLimit: 3 }]));
  expect([...unpriced.shown, ...unpriced.folded].join(' ')).not.toMatch(/Up to|upper bound/);
});

it('says how much of the worst case allows for PDFs, and folds what it allows for', () => {
  const documentNote =
    '1 PDF page is counted at 4,600 tokens each (3,000 for its text and 1,600 for its image). The most it can cost counts the PDF at 600 pages, the most pages a provider accepts in one request, whatever it shows.';
  const cache = 'The most it can cost prices a one-hour cache write at 2x the input rate.';
  const pdf = { costUsd: 0.02, price: bundled, upToUsd: 11.2, pdfDocuments: 1, pdfAllowanceUsd: 11.04, documentPages: 1, documentNote, ceilingNotes: [cache] };
  const notes = estimateNotes(estimate([{ model: 'a', ...pdf }]));
  expect(notes.shown).toContain('Up to $11.20, of which $11.04 allows for 1 PDF, if every answer runs to its output limit.');
  // what the worst case allows for, in the fold: the document's note, then each of the others
  const at = notes.folded.indexOf(documentNote);
  expect(at).toBeGreaterThan(-1);
  expect(notes.folded.slice(at, at + 2)).toEqual([documentNote, cache]);
  // several models: the allowance goes with each one's figure, and each note is said once
  const two = estimateNotes(estimate([{ model: 'a', ...pdf, pdfDocuments: 2 }, { model: 'b', ...pdf, upToUsd: 0.05, pdfDocuments: 0, pdfAllowanceUsd: null }]));
  expect(two.shown).toContain('Up to $11.25 if every answer runs to its output limit.');
  expect(two.folded).toContain('Up to $11.20 on a (of which $11.04 allows for 2 PDFs) and $0.05 on b.');
  expect(two.folded.filter((line) => line === cache)).toHaveLength(1);
  // the PDF may come from a kept case or from a recording with no counts of its own: neither is claimed
  expect([...notes.shown, ...notes.folded].join(' ')).not.toContain('kept case');
  // no worst case, or no PDF: nothing about it
  const open = estimateNotes(estimate([{ model: 'a', costUsd: 0.02, price: bundled, noOutputLimit: 1, pdfDocuments: 1 }]));
  expect([...open.shown, ...open.folded].join(' ')).not.toMatch(/allows for/);
  const plain = estimateNotes(estimate([{ model: 'a', costUsd: 0.02, price: bundled, upToUsd: 0.05 }]));
  expect([...plain.shown, ...plain.folded].join(' ')).not.toContain('PDF');
});

it('names the provider of two models with one id, in the estimate’s table and in its notes', async () => {
  const twin = estimate([
    { model: 'fake-small', target: target('openai', 'fake-small'), costUsd: 0.01, price: bundled, upToUsd: 0.01 },
    { model: 'fake-small', target: target('google', 'fake-small'), costUsd: 0.02, price: bundled, upToUsd: 0.02 },
    { model: 'fake-terse', target: target('openai', 'fake-terse'), costUsd: 0.03, price: bundled, upToUsd: 0.03 },
  ]);
  expect(estimateNotes(twin).folded).toContain('Up to $0.01 on fake-small (OpenAI), $0.02 on fake-small (Google) and $0.03 on fake-terse.');
  const { EstimateTable } = await dialog();
  const html = renderToStaticMarkup(createElement(EstimateTable, { estimate: twin, upstreams: { openai: 'http://127.0.0.1:4663/v1', anthropic: 'http://127.0.0.1:4663' } }));
  expect(html).toContain('>fake-small<span class="t3 prov">OpenAI</span></td>');
  expect(html).toContain('>fake-small<span class="t3 prov">Google</span></td>');
  expect(html).toContain('>fake-terse</td>');
});

it('says by the cap that it counts retries too (0.3)', async () => {
  const src = await readFile('ui/src/components/ReplayDialog.tsx', 'utf8');
  expect(src).toContain('`at most ${formatCount(DEFAULT_CAP)} requests per run, retries included`');
  expect(src).toContain('`at most ${formatCount(cap)} requests for this run, retries included`');
});

it('calls the starter replayed on itself "again", in the estimate’s table and in its notes', async () => {
  const starter = { provider: 'anthropic' as const, model: 'claude-opus-5-5' };
  const run = estimate([
    { model: 'claude-haiku-5-5', costUsd: 0.0001, price: bundled, upToUsd: 0.0021 },
    { model: 'claude-opus-5-5', costUsd: 0.0053, price: bundled, upToUsd: 0.084 },
  ]);
  expect(estimateNotes(run, starter).folded).toContain('Up to $0.0021 on claude-haiku-5-5 and $0.084 on claude-opus-5-5 again.');
  const { EstimateTable } = await dialog();
  const html = renderToStaticMarkup(createElement(EstimateTable, { estimate: run, starter, upstreams: { openai: 'http://127.0.0.1:4663/v1', anthropic: 'http://127.0.0.1:4663' } }));
  expect(html).toContain('>claude-opus-5-5<span class="again">again</span></td>');
  expect(html).toContain('>claude-haiku-5-5</td>');
});

it('folds how many requests the run can send with its retries', () => {
  expect(estimateNotes(estimate([{ model: 'a' }])).folded).toContain(
    'At most 72 requests, retries included: a request answered with a 429, 500, 502, 503 or 529, or whose connection fails before any of the request is written, is tried up to twice more while the cap allows.',
  );
});

it('keeps in sight a price that cannot be trusted and a model with none, and folds where a trusted price came from', () => {
  const trusted = estimateNotes(estimate([{ model: 'a', costUsd: 0.02, price: bundled }]));
  expect(trusted.folded).toContain('Prices from Depth Chart’s table, 3 Nov 2026.');
  expect(trusted.shown.join(' ')).not.toContain('Prices from');
  const unchecked = estimateNotes(estimate([{ model: 'a', costUsd: 0.02, price: override, priceCheck: 'unchecked' }]));
  expect(unchecked.shown).toContain('Prices from depthchart/prices.json, not checked.');
  const lower = estimateNotes(estimate([{ model: 'a', costUsd: 0.02, price: override, priceCheck: 'lower' }, { model: 'b', costUsd: 0.01, price: bundled }]));
  expect(lower.shown).toContain('Prices from depthchart/prices.json, lower than Depth Chart’s price, for a; Depth Chart’s table, 3 Nov 2026, for b.');
  const none = estimateNotes(estimate([{ model: 'a', costUsd: 0.02, price: bundled }, { model: 'gemini-3-flash' }]));
  expect(none.shown).toContain('None on file for gemini-3-flash: add it to depthchart/prices.json.');
  expect(none.folded).toContain('Prices from Depth Chart’s table, 3 Nov 2026.');
  // and how such an entry looks, in the fold
  expect(none.folded).toContain('A price in depthchart/prices.json, in dollars per million tokens: "anthropic:gemini-3-flash": { "inputPerMTok": …, "outputPerMTok": …, "asOf": "YYYY-MM-DD" }');
  expect(trusted.folded.join(' ')).not.toContain('"inputPerMTok"');
});

it('gives the reason for counts it assumed, once each, in the fold, and keeps what ~ means in sight', () => {
  const imageNote = '2 images are counted at 48,169 tokens each, the most openai counts for one image; the real count depends on each image’s size and the model.';
  const documentNote = '1 PDF page is counted at 4,600 tokens each (3,000 for its text and 1,600 for its image).';
  const notes = estimateNotes({
    ...estimate([
      { model: 'a', costUsd: 0.4, price: bundled, estimated: true, assumedImages: 2, imageNote, documentPages: 1, documentNote },
      { model: 'b', costUsd: 0.4, price: bundled, estimated: true, assumedImages: 2, imageNote, documentPages: 1, documentNote },
    ]),
    fromCases: 3,
    fromCaseTurns: 2,
    undercounted: 1,
  });
  expect(notes.folded.filter((line) => line === imageNote)).toHaveLength(1);
  expect(notes.folded.filter((line) => line === documentNote)).toHaveLength(1);
  expect(notes.shown).toContain(ESTIMATE_TILDE_NOTE);
  expect(notes.folded).toContain('1 call recorded fewer input tokens than its request holds; the estimate counts the request instead (marked ~).');
  expect(notes.folded).toContain('3 calls come from kept cases in depthchart/cases, which a repository can carry, not from recordings made on this machine.');
  // as the CLI says it
  expect(notes.folded).toContain(
    '2 calls recorded here are written out from an earlier turn kept in depthchart/cases, which a repository can carry, so the most it can cost treats them as a kept case.',
  );
  expect(ESTIMATE_TILDE_NOTE).toBe(
    '~ marks a cost built on token counts Depth Chart estimated: where the provider reported none, where the request holds more than was recorded, or where an image or a document is assumed.',
  );
});

it('says as the command line does how many calls came with the folder, and how many it wrote out from a conversation kept at the provider, in the fold (0.3.0)', () => {
  const one = estimateNotes({ ...estimate([{ model: 'a', costUsd: 0.02, price: bundled, upToUsd: 0.05 }]), fromRepository: 1, rebuilt: 1 });
  expect(one.folded).toContain(
    '1 call came with the folder in .depthchart/recordings and was not recorded on this machine; the estimate costs them as it costs kept cases.',
  );
  expect(one.folded).toContain(
    '1 call continues a conversation kept at the provider: Depth Chart wrote it out from earlier calls recorded in this folder, so what is sent is not the recorded request, byte for byte.',
  );
  const two = estimateNotes({ ...estimate([{ model: 'a', costUsd: 0.02, price: bundled, upToUsd: 0.05 }]), fromRepository: 2, rebuilt: 3 });
  expect(two.folded).toContain(
    '2 calls came with the folder in .depthchart/recordings and were not recorded on this machine; the estimate costs them as it costs kept cases.',
  );
  expect(two.folded).toContain(
    '3 calls continue a conversation kept at the provider: Depth Chart wrote them out from earlier calls recorded in this folder, so what is sent is not the recorded request, byte for byte.',
  );
  for (const line of [...two.shown, ...two.folded]) expect(line).not.toMatch(/^0 /);
});

it('keeps in sight the calls left out because the folder came with them, with the way to include them, apart from those that cannot be sent (0.3.0)', async () => {
  const { EstimateNotes } = await dialog();
  const reason = 'it was not recorded on this machine (it came with the folder, as from a repository), so it is left out unless calls from the repository are included';
  const left = {
    ...estimate([{ model: 'a', costUsd: 0.02, price: bundled, upToUsd: 0.05 }]),
    cannotReplay: [
      { callId: 'c1', reason, fromRepository: true as const },
      { callId: 'c2', reason, fromRepository: true as const },
      { callId: 'c3', reason: 'it streams audio' },
    ],
  };
  const draw = (e: Estimate) =>
    renderToStaticMarkup(createElement(EstimateNotes, { estimate: e, cap: null, canRaiseCap: true, onRaiseCap: () => undefined, onIncludeRepository: () => undefined }));
  const html = draw(left);
  expect(html).toContain('2 calls were left out: the folder came with them, and were not recorded on this machine.');
  expect(html).toMatch(/not recorded on this machine\.<button[^>]*>Include them<\/button>/);
  expect(html).toContain('1 call cannot be replayed and will not be sent: 1 call, it streams audio.');
  expect(html).not.toContain(reason);
  const single = draw({ ...left, cannotReplay: [left.cannotReplay[0]] });
  expect(single).toContain('1 call was left out: the folder came with it, and was not recorded on this machine.');
  expect(single).toContain('>Include it</button>');
  expect(single).not.toContain('cannot be replayed');
});

it('says nothing it has no reason to: no ~, no assumed counts, no kept cases', () => {
  const notes = estimateNotes(estimate([{ model: 'a', costUsd: 0.02, price: bundled, upToUsd: 0.05 }]));
  expect(notes).toEqual({
    shown: ['Up to $0.05 if every answer runs to its output limit.'],
    folded: [
      'Prices from Depth Chart’s table, 3 Nov 2026.',
      'At most 72 requests, retries included: a request answered with a 429, 500, 502, 503 or 529, or whose connection fails before any of the request is written, is tried up to twice more while the cap allows.',
    ],
  });
});

it('draws the worst case in sight, and folds the rest under "How this is estimated"', async () => {
  const { EstimateNotes } = await dialog();
  const shown = estimate([{ model: 'a', costUsd: 0.02, price: bundled, upToUsd: 0.05 }]);
  const html = renderToStaticMarkup(createElement(EstimateNotes, { estimate: shown, cap: null, canRaiseCap: true, onRaiseCap: () => undefined }));
  const notes = estimateNotes(shown);
  expect(html).toContain(`<p class="worst">${notes.shown[0]}</p>`);
  const fold = html.slice(html.indexOf('<details class="how">'));
  expect(fold).toContain('How this is estimated</summary>');
  for (const line of notes.folded) expect(fold).toContain(`<p>${line}</p>`);
  // the fold starts closed: the dialog stays short
  expect(html).not.toMatch(/<details class="how" open/);
});

// The server's own words for a code that is too old or already used (src/replay/engine.ts).
const EXPIRED = 'this confirmation code is more than 10 minutes old; estimate the run again';
const USED = 'this confirmation code has already started a run; estimate the run again';

it('says how long an estimate can start a run when, and only when, the start was refused for an old or used code', () => {
  const rule = 'An estimate can start one run, within 10 minutes of being made.';
  expect(refusedText(409, EXPIRED)).toBe(`${EXPIRED}. ${rule}`);
  expect(refusedText(409, USED)).toBe(`${USED}. ${rule}`);
  // any other refusal or failure is said as it is
  expect(refusedText(409, 'this confirmation code is not known; estimate the run again')).toBe('this confirmation code is not known; estimate the run again');
  expect(refusedText(401, 'Depth Chart was restarted. Reload this page to reconnect.')).toBe('Depth Chart was restarted. Reload this page to reconnect.');
  expect(refusedText(0, 'Failed to fetch')).toBe('Failed to fetch');
  expect(refusedText(500, EXPIRED)).toBe(EXPIRED);
});

it('knows the server’s words for an old or used code, so a change there is caught here', async () => {
  const engine = await readFile('src/replay/engine.ts', 'utf8');
  expect(engine).toContain(`'${EXPIRED}'`);
  expect(engine).toContain(`'${USED}'`);
});

// ---- the focus stays where a person expects

it('keeps a button that is only busy focusable, ignoring its click, and never sends the focus to Cancel', async () => {
  const src = await readFile('ui/src/components/ReplayDialog.tsx', 'utf8');
  // Estimate, Run and Raise the cap wait on a request: aria-disabled keeps the focus on them
  expect(src).toMatch(/key="estimate"[^>]*aria-disabled=\{!canEstimate\}/);
  expect(src).toMatch(/key="run"[^>]*aria-disabled=\{!ready\}/);
  expect(src).toMatch(/aria-disabled=\{!canRaiseCap\}/);
  expect(src).not.toMatch(/(?<!aria-)disabled=\{!(canEstimate|ready|canRaiseCap)\}/);
  // when the focused control goes, the dialog never lands on Cancel
  expect(src).toMatch(/<Button variant="quiet" data-avoid-focus onClick=\{onClose\}>/);
});

it('keeps the focus in a key field whose save failed, with the error read out with it', async () => {
  const src = await readFile('ui/src/components/ReplayDialog.tsx', 'utf8');
  const keyField = src.slice(src.indexOf('export function KeyField'));
  expect(keyField).toMatch(/catch \(err\) \{[^}]*input\.current\?\.focus\(\)/);
  expect(keyField).toMatch(/aria-disabled=\{saving\}/);
});

// ---- the fine print is two short lines, and the estimate stays inside the dialog

it('keeps the fine print to the billing line and the price line, and the ten minutes to a refused start', async () => {
  const src = await readFile('ui/src/components/ReplayDialog.tsx', 'utf8');
  // the line itself is dialogWords' (in the demo, that nothing is billed: test/ui-demo.test.ts)
  expect(src).toContain('<span className="note">{words.foot}</span>');
  expect(dialogWords(false).foot).toBe('Billed to your provider accounts. Nothing is sent until you press Run.');
  expect(src).not.toMatch(/within \$\{ESTIMATE_MINUTES\}|minutes\./);
  expect(src).not.toContain('Tokens are counted');
});

it('keeps the estimate table’s last column inside the dialog’s padding, cutting a long model id instead', async () => {
  const css = await readFile('ui/src/styles/components.css', 'utf8');
  expect(css).toMatch(/\.est td:last-child\s*\{[^}]*padding-right:\s*16px/);
  expect(css).toMatch(/\.est td\.mono\s*\{[^}]*max-width:[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis/);
});

// ---- a field's hint and error are read out with it

it('ties a model id’s error to its field, and marks the field invalid', async () => {
  const { TargetRow } = await dialog();
  const html = renderToStaticMarkup(
    createElement(TargetRow, { index: 0, provider: 'openai', model: '', problem: 'Type a model id.', removable: false, onChange: () => undefined, onRemove: () => undefined }),
  );
  const input = html.match(/<input[^>]*>/)![0];
  expect(input).toContain('aria-invalid="true"');
  const described = input.match(/aria-describedby="([^"]+)"/)![1];
  expect(html).toMatch(new RegExp(`id="${described}"[^>]*>Type a model id\\.<`));
});

it('ties a key field’s hint to it', async () => {
  const { KeyField } = await dialog();
  const html = renderToStaticMarkup(createElement(KeyField, { provider: 'openai', host: 'api.openai.com', onSaved: () => undefined }));
  const input = html.match(/<input[^>]*type="password"[^>]*>/)![0];
  const described = input.match(/aria-describedby="([^"]+)"/)![1];
  expect(html).toMatch(new RegExp(`id="${described}"[^>]*>Kept in memory`));
  expect(html).toContain('Sent to api.openai.com');
});
