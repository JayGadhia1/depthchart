import { feedbackUrl, type FeedbackUrl } from '../../src/shared/feedback.js';
import type { EndpointKind, Flag, PriceSource, RunFile, TargetProvider, Usage } from '../../src/shared/types.js';

/**
 * An address inside the app. Every link the UI draws is one, but for Feedback (below): a
 * component that takes a link as a prop types it so, and test/ui-safety.test.ts checks that it does.
 */
export type HashHref = `#/${string}`;

/**
 * The status bar's Feedback link: GitHub's bug form with the version filled in, the address
 * `depthchart feedback` builds, from the one thing the app knows of the three. Drawn with
 * target="_blank", rel="noopener noreferrer" and referrerPolicy="no-referrer", so the new tab
 * learns nothing of the app (test/ui-safety.test.ts).
 */
export const feedbackHref = (version: string): FeedbackUrl => feedbackUrl('bug', { version });

/** A prompt's page: its Models tab, or another tab, or with `replay` the replay dialog open over it. */
export const groupHref = (id: string, tab?: 'calls' | 'runs' | 'replay'): HashHref =>
  `#/group/${encodeURIComponent(id)}${tab === undefined ? '' : `/${tab}`}`;
/** One call, by its id alone: it opens the call's prompt at its Calls tab, with the call selected. */
export const callHref = (id: string): HashHref => `#/call/${encodeURIComponent(id)}`;
/** One call selected in its prompt's Calls tab, where the prompt is known. */
export const groupCallHref = (groupId: string, callId: string): HashHref => `${groupHref(groupId, 'calls')}/${encodeURIComponent(callId)}`;
/** A run's grid, or with `callId` one call of it selected. */
export const runHref = (id: string, callId?: string): HashHref =>
  `#/run/${encodeURIComponent(id)}${callId === undefined ? '' : `/${encodeURIComponent(callId)}`}`;

export function formatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/**
 * How long ago `iso` was, as of `now`: minutes, then hours on the same day, "Yesterday",
 * days ago for a week, then the date. Show it with the full time from `formatTime` in a
 * `title`. A time it cannot read is given back as it is.
 */
export function timeAgo(iso: string, now: Date): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const ago = now.getTime() - date.getTime();
  // a time a little ahead of this machine's clock is from a moment ago
  if (ago < MINUTE) return 'Just now';
  if (ago < 60 * MINUTE) return `${Math.floor(ago / MINUTE)} min ago`;
  // calendar days, not 24-hour spans: rounding absorbs a daylight-saving hour
  const days = Math.round((startOfDay(now) - startOfDay(date)) / DAY);
  if (days === 0) return `${Math.floor(ago / (60 * MINUTE))} h ago`;
  if (days === 1) return 'Yesterday';
  if (days < 7) return `${days} days ago`;
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}

/** How long ago in the fewest characters, for a sidebar row: "now", "12m", "3h", "2d". Empty for a time it cannot read. */
export function shortAgo(iso: string, now: Date): string {
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return '';
  const minutes = Math.floor((now.getTime() - time) / MINUTE);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (24 * 60))}d`;
}

/** An address as its host and port only: no credentials, path or query. Empty when it is not an address. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/** Where Google requests go unless the server names another address (GOOGLE_UPSTREAM in src/server/server.ts). */
const GOOGLE_HOST = 'generativelanguage.googleapis.com';

/**
 * The host a provider's requests, and so its API key, are sent to: the upstream the
 * server was started with, which for OpenAI and Anthropic can be a gateway the app
 * already used. Google's is its own address, except in the no-cost demo.
 */
export function destinationHost(provider: TargetProvider, upstreams: { openai: string; anthropic: string; google?: string }): string {
  if (provider === 'google') return upstreams.google ? hostOf(upstreams.google) : GOOGLE_HOST;
  return hostOf(upstreams[provider]);
}

/** The last part of a folder's path, for naming the project. */
export function folderName(dir: string): string {
  const parts = dir.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? dir;
}

const ENDPOINTS: Record<EndpointKind, string> = {
  'openai.chat': 'OpenAI chat completions',
  'openai.responses': 'OpenAI responses',
  'anthropic.messages': 'Anthropic messages',
};

export const endpointLabel = (kind: EndpointKind, streamed: boolean): string => `${ENDPOINTS[kind] ?? kind}${streamed ? ', streamed' : ''}`;

const RUN_STATES: Record<RunFile['status'], { word: string; dot: '' | 'run' | 'ok' | 'fail' }> = {
  running: { word: 'running', dot: 'run' },
  done: { word: 'finished', dot: 'ok' },
  failed: { word: 'failed', dot: 'fail' },
  cancelled: { word: 'cancelled', dot: '' },
};

/** A run's state as a word, and the class of the dot drawn beside it. The word is always shown or read out. */
export const runStateOf = (status: RunFile['status']) => RUN_STATES[status] ?? { word: String(status), dot: '' };

/**
 * A call's time in seconds with two decimals, so a column of them lines up; minutes from a
 * minute on. Under 0.1 s in milliseconds, where two decimals of a second say too little.
 */
export function formatSeconds(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '–';
  if (ms < 99.5) return `${Math.round(ms)} ms`;
  if (ms < 9_995) return `${(ms / 1000).toFixed(2)} s`;
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)} s`;
  return formatDuration(ms);
}

/** Tokens in and out as "133 / 23", for a column headed "Tokens in / out"; a leading ~ marks an estimate. */
export function formatTokenPair(usage: Usage | null): string {
  if (!usage) return '–';
  const mark = usage.estimated ? '~' : '';
  return `${mark}${formatCount(usage.inputTokens)} / ${mark}${formatCount(usage.outputTokens)}`;
}

/** Said once on any screen that shows a figure marked ~. */
export const TILDE_NOTE = '~ marks a figure built on token counts Depth Chart estimated, where the provider reported none.';

/** Tokens in and out in words, "124 in, 23 out", for a list of facts; a leading ~ marks an estimate. */
export function formatTokens(usage: Usage | null): string {
  if (!usage) return '–';
  const mark = usage.estimated ? '~' : '';
  return `${mark}${formatCount(usage.inputTokens)} in, ${mark}${formatCount(usage.outputTokens)} out`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const formatCount = (n: number) => n.toLocaleString('en-US');

export const plural = (n: number, one: string, many = `${one}s`) => `${formatCount(n)} ${n === 1 ? one : many}`;

/** Below this a cost is shown as "<$0.000001": a run of tiny calls still adds up to something visible. */
const SMALLEST_USD = 0.000001;

/**
 * Dollars. Cents for amounts of a dollar or more; below that, two significant digits,
 * because a single call often costs a fraction of a cent. "unknown" when there is no
 * price, and a leading ~ when the amount rests on estimated token counts.
 */
export function formatUsd(amount: number | null, estimated = false): string {
  if (amount === null || !Number.isFinite(amount)) return 'unknown';
  const mark = estimated ? '~' : '';
  if (amount > 0 && amount < SMALLEST_USD) return `${mark}<$${SMALLEST_USD.toFixed(6)}`;
  if (amount === 0 || amount >= 1) {
    return `${mark}$${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  const decimals = Math.min(6, Math.max(2, 1 - Math.floor(Math.log10(amount))));
  // rounding can leave a zero past the second digit (0.0999 → 0.100)
  const text = amount.toFixed(decimals).replace(/(\.\d{2}\d*?)0+$/, '$1');
  return `${mark}$${text}`;
}

/** Milliseconds, seconds, or minutes and seconds; "–" when there is nothing to time. */
export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '–';
  if (ms < 999.5) return `${Math.round(ms)} ms`;
  if (ms < 9_950) return `${(ms / 1000).toFixed(1)} s`;
  if (ms < 59_500) return `${Math.round(ms / 1000)} s`;
  const seconds = Math.round(ms / 1000);
  const rest = seconds % 60;
  return `${Math.floor(seconds / 60)} min${rest === 0 ? '' : ` ${rest} s`}`;
}

const FLAG_LABELS: Record<Flag, string> = {
  failed: 'failed',
  refused: 'refused',
  truncated: 'cut off',
  empty: 'empty',
  'invalid-json': 'invalid JSON',
  'missing-keys': 'missing keys',
  'extra-keys': 'extra keys',
  'different-tool': 'different tool',
  'missing-tool-call': 'no tool call',
  'unexpected-tool-call': 'unexpected tool call',
  'much-longer': 'much longer',
  'much-shorter': 'much shorter',
};

/** A flag in plain words. A flag from a newer server shows as it is spelled. */
export const flagLabel = (flag: Flag): string => FLAG_LABELS[flag] ?? String(flag);

const PROVIDER_LABELS: Record<TargetProvider, string> = { openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google' };

export const providerLabel = (provider: TargetProvider): string => PROVIDER_LABELS[provider] ?? String(provider);

/**
 * Which of `targets` share a model id with `starter` or with each other: beside those the
 * provider is shown, or two would read alike ("fake-small" recorded, "fake-small" on Google).
 */
export function sharedIds(starter: string | null | undefined, targets: ReadonlyArray<{ model: string }>): boolean[] {
  return targets.map((t, i) => t.model === starter || targets.some((other, j) => j !== i && other.model === t.model));
}

/** The model a prompt's calls were recorded on, as the board names it: its provider and id. */
export interface StarterModel {
  provider: TargetProvider;
  model: string;
}

/**
 * Whether a model replayed on is the starter itself, replayed "again": the same provider and
 * the same id. Its answers show how much the starter varies from one call to the next.
 */
export const isAgain = (target: { provider: TargetProvider; model: string }, starter: StarterModel | null | undefined): boolean =>
  starter != null && target.provider === starter.provider && target.model === starter.model;

/**
 * A model named in a sentence: its id, then "again" when it is the starter replayed on itself,
 * or its provider when `shared` (sharedIds) says another has that id.
 */
export const modelInText = (target: { provider: TargetProvider; model: string }, shared: boolean, again = false): string =>
  again ? `${target.model} again` : shared ? `${target.model} (${providerLabel(target.provider)})` : target.model;

/** A change score (0 to 1) as the share of words changed: "17%"; never "0%" for an answer that differs. */
export const percentText = (score: number): string => `${Math.min(100, Math.max(1, Math.round(score * 100)))}%`;

/** Where a price came from, to sit next to the cost it gave. */
export function priceNote(price: { source: PriceSource; asOf: string } | null): string {
  if (!price) return 'no price known; add one in depthchart/prices.json';
  if (price.source === 'demo') return 'a made-up price, the demo’s own';
  return price.source === 'override' ? `your price from depthchart/prices.json, ${price.asOf}` : `bundled price, checked ${price.asOf}`;
}

export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export const RESTARTED = 'Depth Chart was restarted. Reload this page to reconnect.';

/** Said when nothing answers this page any more: the server was stopped. */
export const STOPPED = 'Depth Chart has stopped. Start it again, then reload this page.';

/** What to show for a failed API request. A 401 means this tab's session token is from an earlier run. */
export function messageForStatus(status: number, serverMessage: string | undefined): string {
  if (status === 401) return RESTARTED;
  return serverMessage ?? `Request failed (${status})`;
}
