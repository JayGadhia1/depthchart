import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { askedOf, checkProjectPrice, costOf, loadPriceOverrides, priceFactors, priceFor, pricedModels, type Asked, type Price } from '../../src/replay/prices.js';
import { extractUsage } from '../../src/record/usage.js';
import { tmpDir } from '../helpers.js';

describe('priceFor', () => {
  it('knows bundled Anthropic prices, with the date they were checked and where they came from', () => {
    const bundled = { asOf: '2026-12-17', source: 'bundled' };
    expect(priceFor('anthropic', 'claude-opus-5-5', {})).toMatchObject({ inputPerMTok: 4, outputPerMTok: 20, ...bundled });
    expect(priceFor('anthropic', 'claude-sonnet-5-5', {})).toMatchObject({ inputPerMTok: 2, outputPerMTok: 10, ...bundled });
    expect(priceFor('anthropic', 'claude-haiku-4-5', {})).toMatchObject({ inputPerMTok: 1, outputPerMTok: 5, ...bundled });
  });

  it('has the input and output prices on Anthropic’s pricing page, read 2026-12-17', () => {
    // platform.claude.com/docs/en/about-claude/pricing, "Model pricing": base input and output tokens, $ per million
    const page: Array<[string, number, number]> = [
      ['claude-fable-5-2', 8, 40],
      ['claude-mythos-5-2', 8, 40],
      ['claude-fable-5-1', 10, 50],
      ['claude-mythos-5-1', 10, 50],
      ['claude-fable-5', 10, 50],
      ['claude-opus-5-5', 4, 20],
      ['claude-opus-5', 5, 25],
      ['claude-opus-4-8', 5, 25],
      ['claude-opus-4-7', 5, 25],
      ['claude-opus-4-6', 5, 25],
      ['claude-sonnet-5-5', 2, 10],
      ['claude-sonnet-5', 2, 10],
      ['claude-sonnet-4-6', 3, 15],
      ['claude-haiku-4-5', 1, 5],
    ];
    for (const [model, input, output] of page) {
      expect(priceFor('anthropic', model, {}), model).toMatchObject({ inputPerMTok: input, outputPerMTok: output, asOf: '2026-12-17', source: 'bundled' });
    }
  });

  it('says nothing about a model it was not given a price for', () => {
    expect(priceFor('anthropic', 'claude-unknown-9', {})).toBeNull();
    expect(priceFor('openai', 'gpt-4o', {})).toBeNull();
    expect(priceFor('google', 'gemini-2.5-flash-lite', {})).toBeNull();
  });

  it('matches the provider and the exact model name', () => {
    expect(priceFor('openai', 'claude-opus-5-5', {})).toBeNull();
    expect(priceFor('anthropic', 'Claude-Opus-5-5', {})).toBeNull();
    expect(priceFor('anthropic', 'claude-opus-5-5-20260401', {})).toBeNull();
  });

  it('takes an override over the bundled table, and for any other model, and says so', () => {
    const mine: Price = { inputPerMTok: 1, outputPerMTok: 2, asOf: '2026-12-01' };
    expect(priceFor('anthropic', 'claude-opus-5-5', { 'anthropic:claude-opus-5-5': mine })).toEqual({ ...mine, source: 'override' });
    expect(priceFor('openai', 'gpt-x', { 'openai:gpt-x': mine })).toEqual({ ...mine, source: 'override' });
    expect(priceFor('google', 'gpt-x', { 'openai:gpt-x': mine })).toBeNull();
    // the price with its source still prices usage
    expect(costOf({ inputTokens: 1_000_000, outputTokens: 1_000_000, estimated: false }, priceFor('openai', 'gpt-x', { 'openai:gpt-x': mine }))).toBe(3);
  });

  it('finds no price in an object’s inherited names', () => {
    for (const model of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      expect(priceFor('anthropic', model, {})).toBeNull();
      expect(priceFor('openai', model, JSON.parse('{}'))).toBeNull();
    }
  });

  it('says a made-up price is the demo’s, never checks it against a bundled one, and lists the demo’s alone when told to', () => {
    const madeUp: Price = { inputPerMTok: 0.5, outputPerMTok: 2, asOf: '2026-12-17', madeUp: true };
    expect(priceFor('openai', 'fake-terse', { 'openai:fake-terse': madeUp })).toEqual({ ...madeUp, source: 'demo' });
    expect(checkProjectPrice('openai', 'fake-terse', priceFor('openai', 'fake-terse', { 'openai:fake-terse': madeUp }))).toBeNull();
    const listed = pricedModels({ 'openai:fake-terse': madeUp }, { bundled: false });
    expect(listed).toEqual([{ provider: 'openai', model: 'fake-terse', inputPerMTok: 0.5, outputPerMTok: 2, source: 'demo', asOf: '2026-12-17', priceCheck: null }]);
    expect(pricedModels({ 'openai:fake-terse': madeUp }).length).toBeGreaterThan(1);
  });

  it('never takes a made-up price from a project’s prices.json: only the demo’s own are made up', async () => {
    const dir = await tmpDir();
    await mkdir(join(dir, 'depthchart'));
    await writeFile(join(dir, 'depthchart', 'prices.json'), JSON.stringify({ 'openai:gpt-x': { inputPerMTok: 1, outputPerMTok: 2, asOf: '2026-12-01', madeUp: true } }));
    const prices = await loadPriceOverrides(dir);
    expect(prices['openai:gpt-x']).toEqual({ inputPerMTok: 1, outputPerMTok: 2, asOf: '2026-12-01' });
    expect(priceFor('openai', 'gpt-x', prices)?.source).toBe('override');
  });
});

describe('priceFactors', () => {
  const opus = { provider: 'anthropic', model: 'claude-opus-5-5' } as const;
  const request = (body: Record<string, unknown>, headers: Record<string, string> = {}) => ({ body: { model: 'x', max_tokens: 10, ...body }, headers });

  it('prices US-only inference at 1.1x on input and output for Claude 4.6 and later, and for a model it does not know', () => {
    for (const model of ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-4-6', 'claude-haiku-5-5', 'claude-unknown-9']) {
      expect(priceFactors({ provider: 'anthropic', model }, request({ inference_geo: 'us' }), true), model).toEqual({
        input: 1.1,
        output: 1.1,
        reasons: ['US-only inference at 1.1x'],
      });
    }
    expect(priceFactors(opus, request({ inference_geo: 'global' }), true)).toEqual({ input: 1, output: 1, reasons: [] });
  });

  it('leaves it out for a model older than Claude 4.6, which rejects inference_geo', () => {
    expect(priceFactors({ provider: 'anthropic', model: 'claude-haiku-4-5' }, request({ inference_geo: 'us' }), true)).toEqual({ input: 1, output: 1, reasons: [] });
  });

  it('stacks it on a cache write', () => {
    const cached = { system: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral', ttl: '1h' } }], inference_geo: 'us' };
    expect(priceFactors(opus, request(cached), true)).toEqual({
      input: 2 * 1.1,
      output: 1.1,
      reasons: ['a one-hour cache write at 2x the input rate', 'US-only inference at 1.1x'],
    });
  });

  it('adds nothing for the long-context beta', () => {
    for (const model of ['claude-opus-5-5', 'claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-unknown-9']) {
      expect(priceFactors({ provider: 'anthropic', model }, request({}, { 'anthropic-beta': 'context-1m-2025-08-07' }), true), model).toEqual({ input: 1, output: 1, reasons: [] });
    }
  });

  it('adds nothing to a converted call, or to another provider', () => {
    expect(priceFactors(opus, request({ inference_geo: 'us' }), false)).toEqual({ input: 1, output: 1, reasons: [] });
    expect(priceFactors({ provider: 'openai', model: 'gpt-x' }, request({ inference_geo: 'us' }), true)).toEqual({ input: 1, output: 1, reasons: [] });
  });
});

describe('costOf', () => {
  const price: Price = { inputPerMTok: 4, outputPerMTok: 20, asOf: '2026-11-03' };

  it('is the tokens times the price per million', () => {
    expect(costOf({ inputTokens: 1_000_000, outputTokens: 500_000, estimated: false }, price)).toBe(14);
    expect(costOf({ inputTokens: 1000, outputTokens: 100, estimated: true }, price)).toBeCloseTo(0.006, 10);
    expect(costOf({ inputTokens: 0, outputTokens: 0, estimated: false }, price)).toBe(0);
  });

  it('is unknown without usage or without a price', () => {
    expect(costOf(null, price)).toBeNull();
    expect(costOf({ inputTokens: 1, outputTokens: 1, estimated: false }, null)).toBeNull();
  });
});

describe('costOf with the cache tokens Anthropic reports', () => {
  /** Usage as Depth Chart reads it from an Anthropic answer: the input count includes the cache reads and writes. */
  const anthropic = (usage: Record<string, unknown>) => extractUsage('anthropic.messages', { usage })!;
  const bundled = (model: string) => priceFor('anthropic', model, {});

  it('prices a cache hit at the price on the pricing page for each model, read 2026-12-17', () => {
    // "Cache hits and refreshes", $ per million: 0.025x the input rate on Fable and Mythos 5.2 and 5.1, 0.05x on Opus and Sonnet 5.5, 0.1x elsewhere
    const page: Array<[string, number]> = [
      ['claude-fable-5-2', 0.2],
      ['claude-mythos-5-2', 0.2],
      ['claude-fable-5-1', 0.25],
      ['claude-mythos-5-1', 0.25],
      ['claude-fable-5', 1],
      ['claude-opus-5-5', 0.2],
      ['claude-opus-5', 0.5],
      ['claude-opus-4-8', 0.5],
      ['claude-opus-4-7', 0.5],
      ['claude-opus-4-6', 0.5],
      ['claude-sonnet-5-5', 0.1],
      ['claude-sonnet-5', 0.2],
      ['claude-sonnet-4-6', 0.3],
      ['claude-haiku-5-5', 0.01],
      ['claude-haiku-4-5', 0.1],
    ];
    // 100,000 cache hits, a tenth of a million: Claude Haiku 5.5's lower prices hold up to there
    for (const [model, hit] of page) {
      expect(costOf(anthropic({ input_tokens: 0, cache_read_input_tokens: 100_000, output_tokens: 0 }), bundled(model)), model).toBeCloseTo(hit / 10, 12);
    }
  });

  it('prices uncached input, cache reads, five-minute and one-hour cache writes and output each at its own rate', () => {
    const usage = anthropic({
      input_tokens: 1000,
      cache_read_input_tokens: 100_000,
      cache_creation_input_tokens: 20_000,
      cache_creation: { ephemeral_5m_input_tokens: 15_000, ephemeral_1h_input_tokens: 5_000 },
      output_tokens: 500,
    });
    expect(usage.inputTokens).toBe(121_000);
    // Opus 5.5: $4 input, $0.20 a cache hit, $5 a five-minute write, $8 a one-hour write, $20 output
    expect(costOf(usage, bundled('claude-opus-5-5'))).toBeCloseTo((1000 * 4 + 100_000 * 0.2 + 15_000 * 5 + 5000 * 8 + 500 * 20) / 1e6, 12);
  });

  it('prices a cache write whose duration the usage does not give as an hour’s, the dearer', () => {
    const usage = anthropic({ input_tokens: 0, cache_creation_input_tokens: 10_000, output_tokens: 0 });
    expect(costOf(usage, bundled('claude-sonnet-4-6'))).toBeCloseTo((10_000 * 6) / 1e6, 12);
    const part = anthropic({ input_tokens: 0, cache_creation_input_tokens: 10_000, cache_creation: { ephemeral_5m_input_tokens: 4000 }, output_tokens: 0 });
    expect(costOf(part, bundled('claude-sonnet-4-6'))).toBeCloseTo((4000 * 3.75 + 6000 * 6) / 1e6, 12);
  });

  it('prices cache hits at the full input rate for a price from depthchart/prices.json, which gives no cache price', () => {
    const mine: Price = { inputPerMTok: 4, outputPerMTok: 20, asOf: '2026-12-01' };
    const usage = anthropic({ input_tokens: 1000, cache_read_input_tokens: 9000, cache_creation_input_tokens: 2000, cache_creation: { ephemeral_5m_input_tokens: 2000 }, output_tokens: 0 });
    expect(costOf(usage, mine)).toBeCloseTo((10_000 * 4 + 2000 * 5) / 1e6, 12);
  });

  it('never prices more cache tokens than the call’s input count, nor reads anything from another provider’s usage', () => {
    const inflated = { inputTokens: 1000, outputTokens: 0, estimated: false, raw: { cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000 } };
    // all 1,000 are cache hits, none is left for a write
    expect(costOf(inflated, bundled('claude-opus-5-5'))).toBeCloseTo((1000 * 0.2) / 1e6, 12);
    for (const raw of [{ cache_read_input_tokens: -5 }, { cache_read_input_tokens: 'many' }, null, 'usage', [1]]) {
      expect(costOf({ inputTokens: 1000, outputTokens: 0, estimated: false, raw }, bundled('claude-opus-5-5'))).toBeCloseTo((1000 * 4) / 1e6, 12);
    }
    // OpenAI reports cached tokens its own way, which no bundled price is for: they stay at the input rate
    const openai = extractUsage('openai.chat', { usage: { prompt_tokens: 1000, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 800 } } })!;
    expect(costOf(openai, { inputPerMTok: 2, outputPerMTok: 8, asOf: '2026-12-01' })).toBeCloseTo((1000 * 2) / 1e6, 12);
  });
});

describe('Claude Haiku 5.5, priced by the length of its prompt', () => {
  const haiku = priceFor('anthropic', 'claude-haiku-5-5', {});
  const usage = (inputTokens: number, outputTokens: number, estimated = false, raw?: unknown) => ({ inputTokens, outputTokens, estimated, ...(raw !== undefined && { raw }) });

  it('has the page’s two prices: $0.10 and $0.50 a million for prompts up to 100,000 tokens, $0.50 and $2.50 over', () => {
    expect(haiku).toMatchObject({ inputPerMTok: 0.1, outputPerMTok: 0.5, asOf: '2026-12-17', source: 'bundled' });
    expect(costOf(usage(100_000, 1_000_000), haiku)).toBeCloseTo((100_000 * 0.1 + 1_000_000 * 0.5) / 1e6, 12);
    // one token over, and the whole request pays the higher prices, output included
    expect(costOf(usage(100_001, 1_000_000), haiku)).toBeCloseTo((100_001 * 0.5 + 1_000_000 * 2.5) / 1e6, 12);
  });

  it('counts cache reads and writes in the prompt’s length, and prices them at the higher prices too', () => {
    // 10,000 uncached and 95,000 from the cache: a 105,000-token prompt
    const reported = extractUsage('anthropic.messages', { usage: { input_tokens: 10_000, cache_read_input_tokens: 95_000, output_tokens: 100 } })!;
    expect(costOf(reported, haiku)).toBeCloseTo((10_000 * 0.5 + 95_000 * 0.05 + 100 * 2.5) / 1e6, 12);
    const short = extractUsage('anthropic.messages', { usage: { input_tokens: 5000, cache_read_input_tokens: 95_000, output_tokens: 100 } })!;
    expect(costOf(short, haiku)).toBeCloseTo((5000 * 0.1 + 95_000 * 0.01 + 100 * 0.5) / 1e6, 12);
    // a five-minute write over the threshold: $0.625, 1.25x the higher input price
    const written = extractUsage('anthropic.messages', {
      usage: { input_tokens: 0, cache_creation_input_tokens: 200_000, cache_creation: { ephemeral_5m_input_tokens: 200_000 }, output_tokens: 0 },
    })!;
    expect(costOf(written, haiku)).toBeCloseTo((200_000 * 0.625) / 1e6, 12);
  });

  it('takes the higher prices for a count of Depth Chart’s own from 70,000 tokens: Anthropic’s tokenizers are about 30% apart', () => {
    expect(costOf(usage(70_000, 0, true), haiku)).toBeCloseTo((70_000 * 0.5) / 1e6, 12);
    expect(costOf(usage(69_999, 0, true), haiku)).toBeCloseTo((69_999 * 0.1) / 1e6, 12);
    // a count the provider reported is exact
    expect(costOf(usage(99_999, 0), haiku)).toBeCloseTo((99_999 * 0.1) / 1e6, 12);
  });

  it('says a price from depthchart/prices.json below the higher prices is lower than the bundled one', () => {
    const atLow = priceFor('anthropic', 'claude-haiku-5-5', { 'anthropic:claude-haiku-5-5': { inputPerMTok: 0.1, outputPerMTok: 0.5, asOf: '2026-12-01' } });
    const check = checkProjectPrice('anthropic', 'claude-haiku-5-5', atLow);
    expect(check?.check).toBe('lower');
    expect(check?.warning).toContain('$0.1 input, $0.5 output per million tokens, $0.5 and $2.5 for prompts over 100,000 tokens, checked 2026-12-17');
    const atHigh = priceFor('anthropic', 'claude-haiku-5-5', { 'anthropic:claude-haiku-5-5': { inputPerMTok: 0.5, outputPerMTok: 2.5, asOf: '2026-12-01' } });
    expect(checkProjectPrice('anthropic', 'claude-haiku-5-5', atHigh)).toEqual({ check: 'not-lower', warning: null });
  });
});

describe('fast mode, from the speed Anthropic reports in the usage', () => {
  /** A call of a million tokens in and a million out, as Anthropic reports it. */
  const million = (speed?: string) =>
    extractUsage('anthropic.messages', { usage: { input_tokens: 1_000_000, output_tokens: 1_000_000, ...(speed !== undefined && { speed }) } })!;

  it('costs the page’s fast-mode prices on Fable 5.2, Mythos 5.2, Opus 5.5 and Opus 5', () => {
    // "Fast mode pricing": $16 and $80, $16 and $80, $8 and $40, $10 and $50 per million
    for (const [model, input, output] of [['claude-fable-5-2', 16, 80], ['claude-mythos-5-2', 16, 80], ['claude-opus-5-5', 8, 40], ['claude-opus-5', 10, 50]] as const) {
      expect(costOf(million('fast'), priceFor('anthropic', model, {})), model).toBeCloseTo(input + output, 12);
      // at standard speed, the standard prices
      const standard = priceFor('anthropic', model, {})!;
      expect(costOf(million('standard'), standard), model).toBeCloseTo(standard.inputPerMTok + standard.outputPerMTok, 12);
      expect(costOf(million(), standard), model).toBeCloseTo(standard.inputPerMTok + standard.outputPerMTok, 12);
    }
  });

  it('puts the cache multipliers on top of the fast-mode prices', () => {
    const usage = extractUsage('anthropic.messages', {
      usage: { input_tokens: 1000, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 10_000, output_tokens: 100, speed: 'fast' },
    })!;
    // Opus 5.5 fast: $8 input, a cache hit at 0.05x ($0.40), a write of unknown duration at 2x ($16), $40 output
    expect(costOf(usage, priceFor('anthropic', 'claude-opus-5-5', {}))).toBeCloseTo((1000 * 8 + 100_000 * 0.4 + 10_000 * 16 + 100 * 40) / 1e6, 12);
  });

  it('is unknown in fast mode for any other model, and for a price from depthchart/prices.json, never the standard price', () => {
    for (const model of ['claude-sonnet-5-5', 'claude-opus-4-8', 'claude-fable-5-1', 'claude-haiku-5-5', 'claude-haiku-4-5']) {
      expect(costOf(million('fast'), priceFor('anthropic', model, {})), model).toBeNull();
    }
    const mine = { inputPerMTok: 4, outputPerMTok: 20, asOf: '2026-12-01' };
    expect(costOf(million('fast'), priceFor('anthropic', 'claude-opus-5-5', { 'anthropic:claude-opus-5-5': mine }))).toBeNull();
    expect(costOf(million('fast'), priceFor('anthropic', 'claude-new-1', { 'anthropic:claude-new-1': mine }))).toBeNull();
  });
});

describe('costOf with what the request asked for', () => {
  const opus = priceFor('anthropic', 'claude-opus-5-5', {});
  const usage = (raw: Record<string, unknown> = { input_tokens: 10_000, output_tokens: 2000 }) => ({ inputTokens: 10_000, outputTokens: 2000, estimated: false, raw });
  const asked = (over: Partial<Asked>): Asked => ({ fast: false, usOnly: false, ...over });

  it('reads speed and US-only inference from a request body, on models that accept them', () => {
    const anthropic = (model: string) => ({ provider: 'anthropic' as const, model });
    expect(askedOf(anthropic('claude-opus-5-5'), { speed: 'fast', inference_geo: 'us' })).toEqual({ fast: true, usOnly: true });
    expect(askedOf(anthropic('claude-opus-5-5'), { inference_geo: 'global' })).toEqual({ fast: false, usOnly: false });
    // Claude Haiku 4.5 rejects inference_geo; a model Depth Chart does not know may take it
    expect(askedOf(anthropic('claude-haiku-4-5'), { inference_geo: 'us' })).toEqual({ fast: false, usOnly: false });
    expect(askedOf(anthropic('claude-unknown-9'), { inference_geo: 'us' })).toEqual({ fast: false, usOnly: true });
    expect(askedOf({ provider: 'openai', model: 'gpt-x' }, { speed: 'fast', inference_geo: 'us' })).toEqual({ fast: false, usOnly: false });
    expect(askedOf(anthropic('claude-opus-5-5'), null)).toEqual({ fast: false, usOnly: false });
  });

  it('prices a request that asked for fast mode at the fast-mode prices when its usage names no speed, and as unknown on a model with none', () => {
    // Opus 5.5 in fast mode: $8 input, $40 output
    expect(costOf(usage(), opus, asked({ fast: true }))).toBeCloseTo((10_000 * 8 + 2000 * 40) / 1e6, 12);
    expect(costOf(usage(), priceFor('anthropic', 'claude-sonnet-5-5', {}), asked({ fast: true }))).toBeNull();
    // the speed the usage reports is the provider's word, and wins
    expect(costOf(usage({ input_tokens: 10_000, output_tokens: 2000, speed: 'standard' }), opus, asked({ fast: true }))).toBeCloseTo((10_000 * 4 + 2000 * 20) / 1e6, 12);
  });

  it('adds US-only inference’s 1.1x to every category, cache reads and writes included', () => {
    const cached = usage({ input_tokens: 1000, cache_read_input_tokens: 8000, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 1000 }, output_tokens: 2000 });
    expect(costOf(cached, opus, asked({ usOnly: true }))).toBeCloseTo(((1000 * 4 + 8000 * 0.2 + 1000 * 5 + 2000 * 20) * 1.1) / 1e6, 12);
    expect(costOf(cached, opus)).toBeCloseTo((1000 * 4 + 8000 * 0.2 + 1000 * 5 + 2000 * 20) / 1e6, 12);
  });
});

describe('loadPriceOverrides', () => {
  const write = async (dir: string, content: string) => {
    await mkdir(join(dir, 'depthchart'), { recursive: true });
    await writeFile(join(dir, 'depthchart', 'prices.json'), content);
  };

  it('reads depthchart/prices.json', async () => {
    const dir = await tmpDir();
    await write(dir, JSON.stringify({ 'openai:gpt-x': { inputPerMTok: 1.5, outputPerMTok: 6, asOf: '2026-12-01' } }));
    expect(await loadPriceOverrides(dir)).toEqual({ 'openai:gpt-x': { inputPerMTok: 1.5, outputPerMTok: 6, asOf: '2026-12-01' } });
  });

  it('keeps a note that says what a price includes, as text of at most 500 characters', async () => {
    const dir = await tmpDir();
    const price = { inputPerMTok: 2.5, outputPerMTok: 10, asOf: '2026-12-01' };
    await write(
      dir,
      JSON.stringify({
        'openai:gpt-4o-search-preview': { ...price, note: 'Includes $25 per 1,000 searches, one search a call.' },
        'openai:empty-note': { ...price, note: '  ' },
        'openai:long-note': { ...price, note: 'x'.repeat(501) },
        'openai:number-note': { ...price, note: 7 },
      }),
    );
    const prices = await loadPriceOverrides(dir);
    expect(prices['openai:gpt-4o-search-preview']).toEqual({ ...price, note: 'Includes $25 per 1,000 searches, one search a call.' });
    for (const key of ['openai:empty-note', 'openai:long-note', 'openai:number-note']) expect(prices[key], key).toEqual(price);
  });

  it('is empty when the file is missing, unreadable or not an object', async () => {
    expect(await loadPriceOverrides(await tmpDir())).toEqual({});
    for (const content of ['not json', '[1, 2]', 'null', '"x"']) {
      const dir = await tmpDir();
      await write(dir, content);
      expect(await loadPriceOverrides(dir)).toEqual({});
    }
  });

  it('keeps only entries that are whole prices', async () => {
    const dir = await tmpDir();
    const good = { inputPerMTok: 0, outputPerMTok: 2, asOf: '2026-12-01' };
    await write(
      dir,
      JSON.stringify({
        'openai:good': good,
        'openai:negative': { ...good, inputPerMTok: -1 },
        'openai:text': { ...good, outputPerMTok: '2' },
        'openai:no-date': { inputPerMTok: 1, outputPerMTok: 2 },
        'openai:bad-date': { ...good, asOf: 'yesterday' },
        'openai:not-an-object': 3,
        'no-provider': good,
        'mistral:x': good,
      }),
    );
    expect(await loadPriceOverrides(dir)).toEqual({ 'openai:good': good });
  });

  it('drops fields an entry should not have', async () => {
    const dir = await tmpDir();
    // what only bundled prices have, and anything else; a note is kept, as text
    await write(
      dir,
      JSON.stringify({ 'openai:x': { inputPerMTok: 1, outputPerMTok: 2, asOf: '2026-12-01', cacheHit: 0, fast: { inputPerMTok: 0, outputPerMTok: 0 }, source: 'bundled', extra: '<b>hi</b>' } }),
    );
    expect(await loadPriceOverrides(dir)).toEqual({ 'openai:x': { inputPerMTok: 1, outputPerMTok: 2, asOf: '2026-12-01' } });
  });

  it('cannot plant a price on every object through __proto__', async () => {
    const dir = await tmpDir();
    await write(dir, '{"__proto__": {"inputPerMTok": 1, "outputPerMTok": 2, "asOf": "2026-12-01"}}');
    const overrides = await loadPriceOverrides(dir);
    expect(priceFor('openai', 'anything', overrides)).toBeNull();
    expect(({} as Record<string, unknown>).inputPerMTok).toBeUndefined();
  });
});
