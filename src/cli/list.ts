import type { Usage } from '../shared/types.js';
import { parseCallsArgs, parseFolderArgs, requireFolder } from './args.js';
import { findGroup, noSuchGroup, nothingRecorded, readFolder } from './folder.js';
import { helpFor } from './help.js';
import { duration, safeJson, shown, table, when, type CliIo } from './io.js';

const PREVIEW_CHARS = 60;

/** `depthchart groups`: the same list as the API's GET /api/groups. */
export async function groupsCommand(argv: string[], io: CliIo, cwd: string): Promise<number> {
  const opts = parseFolderArgs(argv, cwd);
  if (opts.help) {
    io.out(helpFor('groups'));
    return 0;
  }
  requireFolder(opts.dir);
  const folder = await readFolder(opts.dir);
  for (const problem of folder?.problems ?? []) io.err(shown(problem));
  const groups = folder?.grouper.groups() ?? [];
  if (opts.json) {
    io.out(safeJson(groups));
    return 0;
  }
  if (!folder) {
    io.out(nothingRecorded(opts.dir));
    return 0;
  }
  if (groups.length === 0) {
    io.out(`No calls have been recorded in ${shown(opts.dir)} yet.`);
    return 0;
  }
  const rows = groups.map((group) => [
    shown(group.id),
    shown(group.name),
    String(group.calls),
    String(group.kept),
    when(group.lastSeen),
    group.models.map(shown).join(', '),
  ]);
  for (const line of table([['ID', 'NAME', 'CALLS', 'KEPT', 'LAST SEEN', 'MODELS'], ...rows], ['left', 'left', 'right', 'right', 'left', 'left'])) {
    io.out(line);
  }
  if (groups.some((group) => group.fromRepository)) {
    io.out('A prompt named “(not recorded here)” holds calls the folder came with, which this machine did not record: replay leaves them out unless you pass --include-repository.');
  }
  return 0;
}

/** `~` marks a count Depth Chart estimated because the provider reported none. */
const tokens = (usage: Usage | null) => {
  if (!usage) return '-';
  const mark = usage.estimated ? '~' : '';
  return `${mark}${usage.inputTokens} / ${mark}${usage.outputTokens}`;
};

const cut = (text: string, chars: number) => {
  const all = [...text];
  return all.length <= chars ? text : `${all.slice(0, chars - 1).join('')}…`;
};

/** `depthchart calls <group>`: the same list as the API's GET /api/groups/:id/calls. */
export async function callsCommand(argv: string[], io: CliIo, cwd: string): Promise<number> {
  const opts = parseCallsArgs(argv, cwd);
  if (opts.help) {
    io.out(helpFor('calls'));
    return 0;
  }
  requireFolder(opts.dir);
  const folder = await readFolder(opts.dir);
  if (!folder) {
    io.err(nothingRecorded(opts.dir));
    return 1;
  }
  for (const problem of folder.problems) io.err(shown(problem));
  const groups = folder.grouper.groups();
  const group = findGroup(groups, opts.group);
  if (!group) return noSuchGroup(io, groups, opts.group);
  const calls = folder.grouper.callsIn(group.id);
  if (opts.json) {
    io.out(safeJson(calls));
    return 0;
  }
  const rows = calls.map((call) => [
    call.id,
    when(call.recordedAt),
    shown(call.model ?? '-'),
    String(call.status),
    tokens(call.usage),
    duration(call.totalMs),
    call.kept ? 'yes' : 'no',
    cut(shown(call.preview), PREVIEW_CHARS),
  ]);
  const header = ['ID', 'RECORDED', 'MODEL', 'STATUS', 'TOKENS', 'TIME', 'KEPT', 'PREVIEW'];
  for (const line of table([header, ...rows], ['left', 'left', 'left', 'right', 'right', 'right', 'left', 'left'])) io.out(line);
  if (calls.some((call) => call.usage?.estimated)) io.out('~ Depth Chart estimated these token counts: the provider reported none.');
  return 0;
}
