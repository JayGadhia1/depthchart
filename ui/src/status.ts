import type { KeySources, TargetProvider } from '../../src/shared/types.js';

/** The variable each provider's key is read from: ENV_NAMES in src/replay/keys.ts, which the UI cannot import. */
export const KEY_VARIABLES: Record<TargetProvider, string> = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  google: 'GOOGLE_GENERATIVE_AI_API_KEY',
};

/** Where a provider's key came from, in words. The key itself never reaches the page. */
export function keySource(provider: TargetProvider, source: KeySources[TargetProvider]): string {
  if (source === 'env') return `from ${KEY_VARIABLES[provider]}`;
  return source === 'session' ? 'set in this session' : 'not set';
}

/** How long Depth Chart has been running, in its two largest units: "45 s", "2 h 14 min", "3 days 4 h". */
export function formatUptime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const pair = (big: number, bigUnit: string, small: number, smallUnit: string) => (small === 0 ? `${big} ${bigUnit}` : `${big} ${bigUnit} ${small} ${smallUnit}`);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86_400) return pair(Math.floor(s / 3600), 'h', Math.floor((s % 3600) / 60), 'min');
  const days = Math.floor(s / 86_400);
  return pair(days, days === 1 ? 'day' : 'days', Math.floor((s % 86_400) / 3600), 'h');
}
