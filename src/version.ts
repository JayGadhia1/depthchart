import { readFileSync } from 'node:fs';

/** From package.json one folder up: the package root from src/ and from dist/ alike. */
export const VERSION: string = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
