// The demo's prices: made up, so that the no-cost demo can show costs, and not the price of any
// real model. examples/support-bot/depthchart/prices.json holds the same figures for
// `pnpm demo:replay`, which reads them as a project's own (test/demo.test.ts checks they match).
import type { Price } from '../replay/prices.js';

/** When the figures were made up. */
const MADE_UP_ON = '2026-12-17';

/** Each fake model (fake.ts) and its made-up price in dollars per million tokens: input, then output. */
const FAKE_MODELS: Array<[model: string, input: number, output: number]> = [
  ['fake-small', 1, 4],
  ['fake-terse', 0.5, 2],
  ['fake-wordy', 2, 8],
  ['fake-json-broken', 0.25, 1],
  ['fake-other-tool', 1.5, 6],
  ['fake-slow', 0.75, 3],
  ['fake-flaky', 0.6, 2.4],
];

/** Every fake model at every provider, `provider:model` as depthchart/prices.json keys them. The demo replays on these alone. */
export const DEMO_PRICES: Record<string, Price> = Object.fromEntries(
  ['openai', 'anthropic', 'google'].flatMap((provider) =>
    FAKE_MODELS.map(([model, input, output]) => [`${provider}:${model}`, { inputPerMTok: input, outputPerMTok: output, asOf: MADE_UP_ON, madeUp: true } satisfies Price]),
  ),
);
