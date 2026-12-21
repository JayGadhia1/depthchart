// Runs before every test file. Depth Chart keeps its recording key in the user's config folder;
// tests must never make or read the real one, so the folder is a fresh temporary one per file.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const config = mkdtempSync(join(tmpdir(), 'depthchart-config-'));
process.env.XDG_CONFIG_HOME = config;
process.env.APPDATA = config;
