import { join } from 'node:path';
import { safeRead, SMALL_FILE_BYTES } from '../store/safeRead.js';
import type { PriceSource, Provider, Usage } from '../shared/types.js';
import type { TargetProvider } from './types.js';

export interface Price {
  inputPerMTok: number;
  outputPerMTok: number;
  /** The day the price was checked, YYYY-MM-DD. */
  asOf: string;
  /**
   * What a cache hit costs, as a share of the input rate. Only bundled prices have it: without it
   * a cache hit costs the full input rate, which can only overstate.
   */
  cacheHit?: number;
  /**
   * Higher prices for a request whose prompt, all its input tokens with cache reads and writes
   * included, is over `overTokens`: the whole request pays them. Only bundled prices have it.
   */
  longPrompt?: { overTokens: number; inputPerMTok: number; outputPerMTok: number };
  /**
   * The prices in fast mode, which a request asks for with `speed: "fast"` and Anthropic's usage
   * reports as `speed`. Only bundled prices have it: without it a call in fast mode costs "unknown".
   */
  fast?: { inputPerMTok: number; outputPerMTok: number };
  /**
   * What a project's price includes, in its own words (depthchart/prices.json only), said in the
   * estimate. An OpenAI search model is replayed on, or from, only when its price has one.
   */
  note?: string;
  /**
   * The demo's own price (src/demo/prices.ts), made up: never a real model's. Its source is
   * `demo`, and it is said to be made up wherever it is shown. No file can set it.
   */
  madeUp?: true;
}

/**
 * Anthropic's first-party API prices. Source: https://platform.claude.com/docs/en/about-claude/pricing,
 * read 2026-12-17 ("Model pricing"). No OpenAI or Google prices: their
 * pricing pages could only be read through a summarising fetch, not confirmed as written,
 * and most of their current models are priced by prompt length or change price on
 * 2027-01-01. A model not listed here costs "unknown" unless depthchart/prices.json names it.
 */
const ANTHROPIC_CHECKED = '2026-12-17';
type Row = [model: string, input: number, output: number, cacheHit: number, more?: Pick<Price, 'longPrompt' | 'fast'>];
const BUNDLED = new Map<string, Price>(
  (
    [
      // model, input and output in $ per million tokens, and a cache hit's share of the input rate:
      // 0.025x on Fable and Mythos 5.2 and 5.1, 0.05x on Opus and Sonnet 5.5, "the standard 0.1x" elsewhere
      // fast mode ("Fast mode pricing"): $16 and $80 on Fable and Mythos 5.2, $8 and $40 on Opus 5.5, $10 and $50 on Opus 5
      ['claude-fable-5-2', 8, 40, 0.025, { fast: { inputPerMTok: 16, outputPerMTok: 80 } }],
      ['claude-mythos-5-2', 8, 40, 0.025, { fast: { inputPerMTok: 16, outputPerMTok: 80 } }],
      ['claude-fable-5-1', 10, 50, 0.025],
      ['claude-mythos-5-1', 10, 50, 0.025],
      ['claude-fable-5', 10, 50, 0.1],
      ['claude-opus-5-5', 4, 20, 0.05, { fast: { inputPerMTok: 8, outputPerMTok: 40 } }],
      ['claude-opus-5', 5, 25, 0.1, { fast: { inputPerMTok: 10, outputPerMTok: 50 } }],
      ['claude-opus-4-8', 5, 25, 0.1],
      ['claude-opus-4-7', 5, 25, 0.1],
      ['claude-opus-4-6', 5, 25, 0.1],
      ['claude-sonnet-5-5', 2, 10, 0.05],
      ['claude-sonnet-5', 2, 10, 0.1],
      ['claude-sonnet-4-6', 3, 15, 0.1],
      // "for prompts up to 100,000 tokens", and $0.50 and $2.50 "for prompts over 100,000 tokens"
      ['claude-haiku-5-5', 0.1, 0.5, 0.1, { longPrompt: { overTokens: 100_000, inputPerMTok: 0.5, outputPerMTok: 2.5 } }],
      ['claude-haiku-4-5', 1, 5, 0.1],
    ] satisfies Row[]
  ).map(([model, input, output, cacheHit, more]: Row) => [
    `anthropic:${model}`,
    { inputPerMTok: input, outputPerMTok: output, cacheHit, ...more, asOf: ANTHROPIC_CHECKED },
  ]),
);

/** The bundled models older than Claude 4.6: they reject `inference_geo` with a 400, so it is never billed on them. */
const BEFORE_4_6 = new Set(['claude-haiku-4-5']);

export const PRICES_FILE = join('depthchart', 'prices.json');

const KEY = /^(openai|anthropic|google):.+$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
/** The longest note a project's price may carry: it is printed under the estimate. */
const MAX_NOTE = 500;

/**
 * An OpenAI search model (`gpt-4o-search-preview`, `gpt-5-search-api`, dated or not): it bills
 * each search on top of its tokens, which no price here holds.
 */
export const isSearchModel = (provider: string, model: string | null | undefined): boolean =>
  provider === 'openai' && typeof model === 'string' && /-search-(preview|api)(-|$)/i.test(model);

/** The note of a project's price for a search model, when it has one; null otherwise. */
export function searchPriceNote(provider: string, model: string, overrides: Record<string, Price>): string | null {
  const price = Object.hasOwn(overrides, `${provider}:${model}`) ? overrides[`${provider}:${model}`] : undefined;
  return price?.note ?? null;
}

const isAmount = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0;

/** A price and where it came from, so a cost can be labelled honestly. */
export interface SourcedPrice extends Price {
  source: PriceSource;
}

/** The override if there is one (the demo's own, in the demo), else the bundled price, else null. */
export function priceFor(provider: TargetProvider | Provider, model: string, overrides: Record<string, Price>): SourcedPrice | null {
  const key = `${provider}:${model}`;
  // own keys only: a model called "constructor" must not find Object.prototype's
  if (Object.hasOwn(overrides, key)) return { ...overrides[key], source: overrides[key].madeUp ? 'demo' : 'override' };
  const bundled = BUNDLED.get(key);
  return bundled ? { ...bundled, source: 'bundled' } : null;
}

/** A model with a price: Depth Chart's own, or the project's depthchart/prices.json. */
export interface PricedModel {
  provider: TargetProvider;
  model: string;
  inputPerMTok: number;
  outputPerMTok: number;
  source: PriceSource;
  asOf: string;
  priceCheck: 'unchecked' | 'lower' | 'not-lower' | null;
}

/**
 * Every model with a price, for the model picker: the bundled table, and the entries of the
 * project's depthchart/prices.json, which stand in for a bundled price as they do in an estimate,
 * each saying how it stands against Depth Chart's own. A long prompt's higher price is not listed.
 * Without `bundled` (the demo, whose models are its own), only the given prices.
 */
export function pricedModels(overrides: Record<string, Price>, { bundled = true }: { bundled?: boolean } = {}): PricedModel[] {
  const keys = new Set([...(bundled ? BUNDLED.keys() : []), ...Object.keys(overrides)]);
  const out: PricedModel[] = [];
  for (const key of keys) {
    const at = key.indexOf(':');
    const provider = key.slice(0, at) as TargetProvider;
    const model = key.slice(at + 1);
    const price = priceFor(provider, model, overrides);
    if (!price) continue;
    out.push({
      provider,
      model,
      inputPerMTok: price.inputPerMTok,
      outputPerMTok: price.outputPerMTok,
      source: price.source,
      asOf: price.asOf,
      priceCheck: checkProjectPrice(provider, model, price)?.check ?? null,
    });
  }
  return out;
}

/** How a price per million tokens reads: "$4", "$0.15". */
const perMillion = (amount: number) => `$${Number(amount.toFixed(4))}`;

/**
 * How a price from the project's own depthchart/prices.json stands against the bundled price
 * for the model, with a sentence to show when it cannot be trusted. The file sits in the
 * folder meant to be committed, so a cloned repository can ship one that makes a run look
 * cheap. Null for a price that is not from the file.
 */
export function checkProjectPrice(
  provider: TargetProvider | Provider,
  model: string,
  price: SourcedPrice | null,
): { check: 'unchecked' | 'lower' | 'not-lower'; warning: string | null } | null {
  if (price?.source !== 'override') return null;
  const name = `${provider}:${model}`;
  const bundled = BUNDLED.get(name);
  if (!bundled) {
    return {
      check: 'unchecked',
      warning: `The price for ${name} comes from this project's depthchart/prices.json, not checked: Depth Chart has no bundled price for this model to compare it with.`,
    };
  }
  // one flat price must be as high as the bundled price for the longest prompt to cost every call in full
  const long = bundled.longPrompt;
  const top = long ?? bundled;
  if (price.inputPerMTok >= top.inputPerMTok && price.outputPerMTok >= top.outputPerMTok) return { check: 'not-lower', warning: null };
  const longer = long
    ? `, ${perMillion(long.inputPerMTok)} and ${perMillion(long.outputPerMTok)} for prompts over ${long.overTokens.toLocaleString('en-US')} tokens`
    : '';
  return {
    check: 'lower',
    warning:
      `The price for ${name} comes from this project's depthchart/prices.json and is lower than the bundled price ` +
      `(${perMillion(bundled.inputPerMTok)} input, ${perMillion(bundled.outputPerMTok)} output per million tokens${longer}, checked ${bundled.asOf}), so this cost may be too low.`,
  };
}

const isPlain = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;

/** The `cache_control` settings anywhere in a request body: on the request, a tool, a system block or a content part. */
function cacheTtls(body: unknown, depth = 0, found = new Set<string>()): Set<string> {
  if (depth > 32 || !isPlain(body)) return found;
  for (const [key, value] of Object.entries(body)) {
    if (key === 'cache_control' && isPlain(value) && !Array.isArray(value)) found.add(String(value.ttl ?? '5m'));
    else cacheTtls(value, depth + 1, found);
  }
  return found;
}

/**
 * What a request asks for that Anthropic bills above the base rate, as factors on the input and
 * output rates, for the most a replay can cost, and what each is in words; the expected cost
 * stays at the base rate. A cache write costs 2x the input rate with a one-hour TTL and 1.25x
 * with the default five minutes. US-only inference (`inference_geo`) costs 1.1x on every
 * category, cache reads and writes included, on Claude 4.6 and later; an earlier model rejects
 * the parameter, so a model known to be earlier is not priced for it, and one not known still is.
 * The long-context beta (`context-1m-…`) costs nothing more: the pricing page gives Claude 4.6 and
 * later (except Claude Haiku 5.5, priced by prompt length: see `longPrompt`) the whole 1M window
 * "at standard pricing", and documents no other long-context premium. Only a same-format replay
 * sends these; a converted one carries none of them.
 */
export function priceFactors(
  target: { provider: TargetProvider | Provider; model: string },
  request: { body: unknown },
  sameFormat: boolean,
): { input: number; output: number; reasons: string[] } {
  const { body } = request;
  if (target.provider !== 'anthropic' || !sameFormat || !isPlain(body)) return { input: 1, output: 1, reasons: [] };
  const reasons: string[] = [];
  const ttls = cacheTtls(body);
  const cache = ttls.has('1h') ? 2 : ttls.size > 0 ? 1.25 : 1;
  if (cache === 2) reasons.push('a one-hour cache write at 2x the input rate');
  else if (cache === 1.25) reasons.push('a five-minute cache write at 1.25x the input rate');
  const geo = askedOf(target, body).usOnly ? US_ONLY : 1;
  if (geo !== 1) reasons.push('US-only inference at 1.1x');
  return { input: cache * geo, output: geo, reasons };
}

/** US-only inference's multiplier, on every token category. */
const US_ONLY = 1.1;

/** What a request asked for that changes what it costs, beyond its tokens. */
export interface Asked {
  /** `speed: "fast"`: fast mode, unless the usage says the call ran at another speed. */
  fast: boolean;
  /** A non-global `inference_geo` on a model that accepts it (Claude 4.6 and later, or one not known): 1.1x. */
  usOnly: boolean;
}

export const ASKED_NOTHING: Asked = { fast: false, usOnly: false };

/** What an Anthropic request body asked for that changes its price; nothing for another provider's. */
export function askedOf(target: { provider: TargetProvider | Provider; model: string | null }, body: unknown): Asked {
  if (target.provider !== 'anthropic' || !isObject(body)) return ASKED_NOTHING;
  return {
    fast: body.speed === 'fast',
    usOnly: typeof body.inference_geo === 'string' && body.inference_geo !== 'global' && !BEFORE_4_6.has(target.model ?? ''),
  };
}

/** A token count from a provider's usage object, or 0. */
const count = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);

/**
 * The part of a call's input that Anthropic reported as read from or written to its prompt
 * cache: `reads`, writes for five minutes (`shortWrites`), and the other writes, for an hour or
 * for a duration the usage does not give (`longWrites`, priced as an hour's, the dearer). Each
 * is capped by what is left of the input count, so a hand-edited usage cannot price more
 * input than the call had. Another provider's usage names none of these fields: all 0.
 */
function cacheParts(usage: Usage): { reads: number; shortWrites: number; longWrites: number } {
  const raw = isObject(usage.raw) ? usage.raw : {};
  const input = count(usage.inputTokens);
  const reads = Math.min(count(raw.cache_read_input_tokens), input);
  const writes = Math.min(count(raw.cache_creation_input_tokens), input - reads);
  const detail = isObject(raw.cache_creation) ? raw.cache_creation : {};
  const shortWrites = Math.min(count(detail.ephemeral_5m_input_tokens), writes);
  return { reads, shortWrites, longWrites: writes - shortWrites };
}

/**
 * How far below a price threshold a prompt's count may be and still take the higher prices. A
 * count the provider reported is exact. One of Depth Chart's own, about four characters a token,
 * cannot be close to every tokenizer: the pricing page puts Anthropic's own "approximately 30%"
 * apart, so it is allowed 30%. (The worst case's count already allows for the target's
 * tokenizer, so it is taken as exact.)
 */
export const BELOW_THRESHOLD = { exact: 0, ownCount: 0.3 } as const;

/**
 * Whether a request pays a model's higher prices for a long prompt: its prompt, all its input
 * tokens, is over the model's threshold, or within `below` (a share, see BELOW_THRESHOLD) below it.
 */
export function isLongPrompt(price: Price, prompt: { tokens: number; below: number }): boolean {
  const threshold = price.longPrompt?.overTokens;
  if (threshold === undefined) return false;
  return prompt.tokens > threshold || (prompt.below > 0 && prompt.tokens >= Math.round(threshold * (1 - prompt.below)));
}

/** The prices one request at standard speed pays: the model's higher prices for a long prompt (see isLongPrompt), else its base prices. */
export function ratesFor(price: Price, prompt: { tokens: number; below: number }): Price {
  const { longPrompt: long, fast: _fast, ...base } = price;
  return long && isLongPrompt(price, prompt) ? { ...base, inputPerMTok: long.inputPerMTok, outputPerMTok: long.outputPerMTok } : base;
}

/** The prices one request in fast mode pays, whatever its length; null for a model whose fast-mode price is not known. */
function fastRates(price: Price): Price | null {
  const { longPrompt: _long, fast, ...base } = price;
  return fast ? { ...base, ...fast } : null;
}

/**
 * What a call cost, from its usage and what its request `asked` for: input and output at the
 * prices its speed and its prompt's length take, except the cache reads and writes Anthropic
 * reported, which cost the model's cache-hit rate (the full input rate for a price that gives
 * none), and 1.25x or 2x the input rate; all of it 1.1x for US-only inference. The speed is the
 * one the usage reports, or where it names none, the one the request asked for. An estimate's
 * usage names no cache tokens and no speed, so every input token costs the input rate. Null when
 * the usage or the price is unknown, and for fast mode on a model whose fast-mode price is not known.
 */
export function costOf(usage: Usage | null, price: Price | null, asked: Asked = ASKED_NOTHING): number | null {
  if (!usage || !price) return null;
  const reported = isObject(usage.raw) && typeof usage.raw.speed === 'string' ? usage.raw.speed : null;
  const fast = reported === null ? asked.fast : reported === 'fast';
  const below = usage.estimated ? BELOW_THRESHOLD.ownCount : BELOW_THRESHOLD.exact;
  const rates = fast ? fastRates(price) : ratesFor(price, { tokens: usage.inputTokens, below });
  if (!rates) return null;
  const { reads, shortWrites, longWrites } = cacheParts(usage);
  const uncached = usage.inputTokens - reads - shortWrites - longWrites;
  const input = uncached + reads * (rates.cacheHit ?? 1) + shortWrites * 1.25 + longWrites * 2;
  const geo = asked.usOnly ? US_ONLY : 1;
  return ((input * rates.inputPerMTok + usage.outputTokens * rates.outputPerMTok) * geo) / 1_000_000;
}

/**
 * The user's own prices from depthchart/prices.json, shaped
 * `{ "<provider>:<model>": { inputPerMTok, outputPerMTok, asOf } }`.
 * A file that cannot be read is ignored, and so is any entry that is not a whole price.
 */
export async function loadPriceOverrides(projectDir: string): Promise<Record<string, Price>> {
  let parsed: unknown;
  try {
    // a committed file: a cloned repository could make it a link to /dev/zero or /dev/stdin
    parsed = JSON.parse(await safeRead(join(projectDir, PRICES_FILE), SMALL_FILE_BYTES));
  } catch {
    return {};
  }
  if (!isObject(parsed)) return {};
  const prices: Record<string, Price> = Object.create(null);
  for (const [key, entry] of Object.entries(parsed)) {
    if (!KEY.test(key) || !isObject(entry)) continue;
    const { inputPerMTok, outputPerMTok, asOf } = entry;
    if (!isAmount(inputPerMTok) || !isAmount(outputPerMTok) || typeof asOf !== 'string' || !DAY.test(asOf)) continue;
    const note = typeof entry.note === 'string' ? entry.note.trim() : '';
    prices[key] = { inputPerMTok, outputPerMTok, asOf, ...(note !== '' && note.length <= MAX_NOTE && { note }) };
  }
  return prices;
}
