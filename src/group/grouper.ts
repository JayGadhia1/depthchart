import { createHash } from 'node:crypto';
import { isCompareMode, type CompareMode } from '../replay/change.js';
import type { CallSummary, GroupSummary, Recording } from '../shared/types.js';
import type { GroupParts, GroupsFile, Store, StoredCall } from '../store/store.js';
import {
  countWordList,
  countWords,
  frameKeysOf,
  joinKeys,
  pairKeys,
  lengthsCanMatch,
  partsMatch,
  partsPair,
  similarityOf,
  SYSTEM_THRESHOLD,
  type WordCounts,
} from './match.js';
import { extractGroupParts, isSpecificSystem, previewText } from './parts.js';
import { olderName, promptName } from './names.js';
import { bandKeysOf, likelySimilar, signatureOf } from './sketch.js';
import { VERSION } from '../version.js';
import { words } from './tokens.js';

export const CATCH_ALL_NAME = 'Other calls (no shared prompt)';
const MAX_NAME_LENGTH = 80;
/**
 * A band holds at most this many groups, the first made with it, so what a new prompt is
 * compared with stays bounded however many prompts there are. Keeping the first, not the
 * latest, keeps a restart grouping the same way: a list only ever grows at its end. The
 * price: past about 100 prompts that share a large block of text, about 1 call in 300 is
 * split off as a prompt of its own (see sketch.ts).
 */
const BAND_GROUPS = 16;
/** Past this many different system prompts on one endpoint, the app is told how to name them. */
export const MANY_PROMPTS = 200;
export const MANY_PROMPTS_NOTICE =
  `More than ${MANY_PROMPTS} different system prompts were recorded, each shown as its own prompt. ` +
  'If your app builds them from a few prompts, adding retrieved text or user details, send the x-depthchart-prompt header ' +
  'with each call to name its prompt, and its calls will be grouped under that name.';

export interface GrouperOptions {
  /** Advice for the person using Depth Chart, given once. */
  notice?: (message: string) => void;
}

export interface Grouper {
  /** Rebuilds everything from stored calls, in id order, using the saved registry. */
  load(calls: Iterable<StoredCall> | AsyncIterable<StoredCall>): Promise<void>;
  /** A call recorded now, on this machine. */
  assign(rec: Recording, kept?: boolean): Promise<CallSummary>;
  /** Newest lastSeen first. A group exists only while it has calls. */
  groups(): GroupSummary[];
  /** Newest first. */
  callsIn(groupId: string): CallSummary[];
  /**
   * The group that shows a group's calls now: itself or, after merges, the group it was
   * merged into. Undefined when that group has no calls.
   */
  heldBy(groupId: string): string | undefined;
  call(id: string): CallSummary | undefined;
  rename(groupId: string, name: string): Promise<void>;
  /** What the prompt that holds `groupId`'s calls is compared on; null for the usual rule. */
  setCompare(groupId: string, mode: CompareMode | null): Promise<void>;
  /** Throws for prompts on either side of the line between this machine's calls and the folder's (see REPOSITORY_ID). */
  merge(fromId: string, intoId: string): Promise<void>;
  /** Throws, moving nothing, when a call and the prompt are on either side of that line. */
  move(ids: string[], toGroupId: string): Promise<void>;
  /** The ids of the calls that came with the folder (see StoredCall.fromRepository). */
  fromRepository(): string[];
  /** A prompt an earlier version saved, kept with no calls until the calls it would hold, which came with the folder, are trusted. */
  awaitingTrust(groupId: string): boolean;
  markKept(id: string): void;
  /** Forgets deleted calls. A group left with no calls is dropped, with every copy of its text. */
  remove(ids: string[]): Promise<void>;
}

type Group = GroupsFile['groups'][number];

/** What matching reads of a system prompt, worked out once. */
interface Sketch {
  /** How many words it has. */
  total: number;
  frames: string[];
  signature: Uint32Array;
  bands: number[];
  /** Its words, kept for a group only once it was compared word for word: most never are. */
  counts?: WordCounts;
}

interface Entry {
  summary: CallSummary;
  /** The group the call was placed in, before merges are followed. */
  groupId: string;
  /** Arrival order. */
  seq: number;
  /** Kept only while the call waits in a catch-all, where a later call may still pair up with it. */
  parts?: GroupParts;
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 10);

const isParts = (x: any): x is GroupParts =>
  typeof x === 'object' &&
  x !== null &&
  typeof x.kind === 'string' &&
  Array.isArray(x.toolNames) &&
  typeof x.system === 'string' &&
  typeof x.firstUser === 'string';

const isGroup = (x: any): x is Group =>
  typeof x === 'object' &&
  x !== null &&
  typeof x.id === 'string' &&
  typeof x.name === 'string' &&
  ((x.type === 'auto' && isParts(x.exemplar)) || x.type === 'named' || (x.type === 'catch-all' && typeof x.catchAllKey === 'string'));

/** A group as saved, without a compare choice this version does not know: the prompt stays, compared by the usual rule. */
function withKnownCompare(group: Group): Group {
  if (group.compare === undefined || isCompareMode(group.compare)) return group;
  const { compare: _unknown, ...rest } = group;
  return rest;
}

/** Where a prompt's instructions are: its system prompt or its first user message. */
const instructionsOf = (parts: GroupParts) => (parts.source === 'system' ? parts.system : parts.firstUser);

/** Named after wherever the instructions are (see promptName). */
const defaultName = (parts: GroupParts): string => promptName(instructionsOf(parts)) || 'Untitled prompt';

/** The calls in a catch-all share its short system prompt, so that is what tells one catch-all from another. */
const catchAllName = (parts: GroupParts) => promptName(parts.system) || CATCH_ALL_NAME;

/**
 * A number standing on its own: digits with the separators of decimals, thousands, dates and
 * times ("50", "4.5", "1,500", "2026-12-17", "10:30", "12/17"), or a date with its time
 * ("2026-12-20T10:31:00Z"). A word with a digit in it ("B2B", "v2", "GPT-4o") is not one.
 */
const NUMBER =
  /(?<![\p{L}\p{N}_])(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?|\p{N}+(?:[.,:/-]\p{N}+)*)(?![\p{L}\p{N}_])/gu;
/** A text with every number in it read as one and the same number. */
const withoutNumbers = (text: string) => text.replace(NUMBER, '0');

/** Is `name` `base`, perhaps with the number that keeps names unique, once their dates and numbers are left out? */
function isNumberedButForNumbers(name: string, base: string): boolean {
  const unnumbered = /^(.*) \d+$/u.exec(name)?.[1];
  const want = withoutNumbers(base);
  return withoutNumbers(name) === want || (unnumbered !== undefined && withoutNumbers(unnumbered) === want);
}

/**
 * Is `name` the default name of a group, as this version or an earlier one gave it, perhaps
 * with a number? The catch-all of a short system prompt that says which prompt it is holds the
 * calls of every date or number in it, and is named after the first: a name that differs from
 * this text's only in those is its default too.
 */
const isDefaultName = (name: string, text: string, none: string) =>
  isNumbered(name, promptName(text) || none) ||
  isNumbered(name, olderName(text) || none) ||
  (/\p{N}/u.test(name) && (isNumberedButForNumbers(name, promptName(text) || none) || isNumberedButForNumbers(name, promptName(withoutNumbers(text)) || none)));

/**
 * What a group remembers of the call that started it: only what matching reads.
 * A system-prompt group never looks at the user message or the turns, so it keeps neither.
 */
function exemplarOf(parts: GroupParts): GroupParts {
  if (parts.source !== 'system') return parts;
  const { multiTurn: _turns, history: _history, ...rest } = parts;
  return { ...rest, firstUser: '' };
}

/**
 * Calls that came with the folder (StoredCall.fromRepository) are never grouped with this machine's:
 * a prompt holds only one kind or the other. Theirs start with this in their bucket, so no rule
 * ever matches one kind with the other, and their groups' ids start with REPOSITORY_ID.
 */
const REPOSITORY_BUCKET = 'repository:';
const REPOSITORY_ID = 'r';
const isRepositoryGroup = (id: string) => id.startsWith(REPOSITORY_ID);
/**
 * Added to the name of each prompt of calls the folder came with, so that one never takes the name
 * this machine's own calls of the same prompt get, and reads as what it is wherever it is listed.
 */
export const NOT_RECORDED_HERE = ' (not recorded here)';
export const SEPARATE_PROMPTS = 'calls that came with the folder and calls recorded on this machine are kept in separate prompts';

/** Calls can only ever match within the same endpoint and tool set, and the same side of that line. */
const bucketOf = (parts: GroupParts) => `${parts.fromRepository ? REPOSITORY_BUCKET : ''}${parts.kind}\n${parts.toolNames.join(',')}`;

/**
 * Whether a group from groups.json is on the side of the line its id says. The file can come with
 * the folder too, so a group that says otherwise is not used: it could put the folder's calls with this machine's.
 */
function sideHolds(group: Group): boolean {
  const theirs = isRepositoryGroup(group.id);
  if (group.type === 'auto') return (group.exemplar?.fromRepository === true) === theirs;
  if (group.type === 'catch-all') return (group.catchAllKey ?? '').startsWith(REPOSITORY_BUCKET) === theirs;
  return true;
}

/** A key two different first messages can share: their lead or their last line (see edgeKeys), not the exact text or the earlier turns. */
const isTemplateKey = (key: string) => key.startsWith('^') || key.startsWith('$');

/**
 * The calls in a catch-all share its endpoint, tools and short system prompt (and the side of the
 * line, which bucketOf's first line holds, so the system prompt is always from the third line on).
 * One that says which prompt it is keeps its words only: a date, a time or an id in it does not
 * make a prompt for each value.
 */
const catchAllKeyOf = (parts: GroupParts, specific: boolean) => `${bucketOf(parts)}\n${specific ? withoutNumbers(parts.system) : parts.system}`;

const cleanName = (name: string | undefined) => (name ?? '').trim().slice(0, MAX_NAME_LENGTH);

/** A kept case's group name, unless it only says the call was waiting in a catch-all. */
function caseGroupName(rec: Recording): string {
  const name = cleanName(rec.group);
  return name.startsWith(CATCH_ALL_NAME) ? '' : name;
}

/** Is `name` the name `base`, perhaps with the number that keeps names unique? */
const isNumbered = (name: string, base: string) => name === base || (name.startsWith(`${base} `) && /^\d+$/.test(name.slice(base.length + 1)));

/**
 * Is this the name the call's own catch-all gets, perhaps with the number that keeps names
 * unique? A kept case saved by an older version carries the name that version gave it.
 */
function namesOwnCatchAll(name: string, parts: GroupParts): boolean {
  return parts.source === 'first-user' && isDefaultName(name, parts.system, CATCH_ALL_NAME);
}

/**
 * Did a person name this group? Its name is not one Depth Chart gives it, nor one an older
 * version gave it. A group named by the header or a kept case holds the calls that carry that
 * name, so it never empties this way.
 */
function namedByHand(group: Group): boolean {
  const name = unmarkedName(group);
  if (name === undefined) return true;
  if (group.type === 'auto' && group.exemplar) return !isDefaultName(name, instructionsOf(group.exemplar), 'Untitled prompt');
  if (group.type !== 'catch-all' || group.catchAllKey === undefined) return false;
  // the key's first line may carry the side of the line (REPOSITORY_BUCKET), never a line of its own
  const system = group.catchAllKey.split('\n').slice(2).join('\n');
  // older versions called every catch-all the same
  return !isDefaultName(name, system, CATCH_ALL_NAME) && !isNumbered(name, CATCH_ALL_NAME);
}

/**
 * A group's name as this machine's calls of its prompt would have it. A prompt of calls the folder
 * came with is named that way with NOT_RECORDED_HERE after it, before the number that keeps names
 * unique ("… (not recorded here) 2"); that mark is taken out. Undefined for such a prompt whose
 * name has no mark, which only a person can have given it.
 */
function unmarkedName(group: Group): string | undefined {
  if (!isRepositoryGroup(group.id)) return group.name;
  const at = group.name.lastIndexOf(NOT_RECORDED_HERE);
  if (at < 0) return undefined;
  const number = group.name.slice(at + NOT_RECORDED_HERE.length);
  if (number !== '' && !/^ \d+$/u.test(number)) return undefined;
  return `${group.name.slice(0, at)}${number}`;
}

/** What a group shares with the call that started it, or with any call of its catch-all. */
function originOf(group: Group): string {
  if (group.type === 'catch-all') return `c\n${group.catchAllKey}`;
  const exemplar = group.exemplar!;
  return exemplar.source === 'system'
    ? `s\n${bucketOf(exemplar)}\n${exemplar.system}`
    : `f\n${bucketOf(exemplar)}\n${exemplar.system}\n${exemplar.firstUser}`;
}
/** An older version's catch-all is keyed by the exact text, dates and numbers included. */
const originsOf = (parts: GroupParts, specific: boolean) => [
  `c\n${catchAllKeyOf(parts, false)}`,
  ...(specific ? [`c\n${catchAllKeyOf(parts, true)}`] : []),
  `s\n${bucketOf(parts)}\n${parts.system}`,
  `f\n${bucketOf(parts)}\n${parts.system}\n${parts.firstUser}`,
];

function emptiedNotice(names: string[]): string {
  const quoted = names.map((name) => `"${name}"`);
  if (quoted.length === 1) {
    return (
      `The prompt you named ${quoted[0]} holds no calls any more: this version groups calls differently, and its calls are now in other prompts. ` +
      'To bring it back, move its calls into one prompt and rename it, or send the x-depthchart-prompt header with them.'
    );
  }
  const list = `${quoted.slice(0, -1).join(', ')} and ${quoted[quoted.length - 1]}`;
  return (
    `The prompts you named ${list} hold no calls any more: this version groups calls differently, and their calls are now in other prompts. ` +
    'To bring one back, move its calls into one prompt and rename it, or send the x-depthchart-prompt header with them.'
  );
}

/** Groups named by the x-depthchart-prompt header are keyed by that value, whatever they are called later. */
const promptGroupId = (promptName: string) => `n-${hash(promptName)}`;

const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

/**
 * What a call's request asked for that changes its price (fast mode, US-only inference), in its
 * own words, for the starter's cost on the depth chart; nothing when it asked for neither.
 */
function askedFor(rec: Recording): Pick<CallSummary, 'askedFor'> {
  const body = rec.request.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return {};
  const { speed, inference_geo } = body as Record<string, unknown>;
  const asked = {
    ...(typeof speed === 'string' && { speed: speed.slice(0, 40) }),
    ...(typeof inference_geo === 'string' && { inference_geo: inference_geo.slice(0, 40) }),
  };
  return Object.keys(asked).length > 0 ? { askedFor: asked } : {};
}

export function createGrouper(store: Store, options: GrouperOptions = {}): Grouper {
  let registry: GroupsFile = { version: 1, groups: [], moved: {}, merged: {} };
  const entries = new Map<string, Entry>();
  let nextSeq = 0;

  // ---- lookups over the registry, rebuilt by reindex() ----------------------
  // Every call is matched against the groups, and a project can hold thousands
  // of both, so nothing here may scan them all.
  const byId = new Map<string, Group>();
  const order = new Map<string, number>();
  const names = new Map<string, Group>();
  const nextSuffix = new Map<string, number>();
  const catchAllByKey = new Map<string, Group>();
  /** System-prompt groups by exact text: the usual case, an unchanged prompt, costs one lookup. */
  const exactSystem = new Map<string, Map<string, Group>>();
  /** The earliest system-prompt group under each of its frame keys: text added at one end, also one lookup. */
  const framedSystem = new Map<string, Map<string, Group>>();
  /** System-prompt groups under each band key of their prompt, for prompts that differ a little (see sketch.ts). */
  const banded = new Map<string, Map<number, Group[]>>();
  /** How many system-prompt groups each bucket holds, and the first made. */
  const systemCounts = new Map<string, number>();
  const firstSystem = new Map<string, Group>();
  let advised = false;
  /** First-user-message groups under each key their exemplar can match by. */
  const firstUserGroups = new Map<string, Map<string, Group[]>>();
  /** Calls waiting in each catch-all, under each key they can join a group by. */
  const waiting = new Map<string, Map<string, Set<Entry>>>();
  /** The same calls under each key they can start a group by, and then by first message (see pairingWith). */
  const pairing = new Map<string, Map<string, Map<string, Set<Entry>>>>();
  /** Calls by the group they were placed in, before merges: a group's calls are found without a scan of them all. */
  const placed = new Map<string, Set<Entry>>();
  /** For each group, the groups merged straight into it. */
  const mergedFrom = new Map<string, string[]>();

  // A group keeps its sketch across reindex(); the prompt being matched keeps its own
  // for the group it may start.
  const sketches = new WeakMap<Group, Sketch>();
  let latest: { text: string; list: string[]; frames: string[]; sketch?: Sketch } | undefined;
  /** A prompt split into words once, with its frames; the rest of its sketch only when asked for. */
  const splitText = (text: string) => {
    if (latest?.text !== text) {
      const list = words(text);
      latest = { text, list, frames: frameKeysOf(list) };
    }
    return latest;
  };
  const sketchOfText = (text: string): Sketch => {
    const split = splitText(text);
    if (!split.sketch) {
      const counts = countWordList(split.list);
      const signature = signatureOf(counts);
      split.sketch = { total: counts.total, frames: split.frames, signature, bands: bandKeysOf(signature), counts };
    }
    return split.sketch;
  };
  const sketchOf = (group: Group & { exemplar: GroupParts }): Sketch => {
    let sketch = sketches.get(group);
    if (!sketch) {
      const { counts: _dropped, ...rest } = sketchOfText(group.exemplar.system);
      sketches.set(group, (sketch = rest));
    }
    return sketch;
  };

  /** The last short system prompt read: a chatbot's calls all send the same one. */
  let lastShort: { system: string; specific: boolean } | undefined;
  /**
   * Is this a call whose short system prompt says which prompt it is (see isSpecificSystem)?
   * Then its calls are one prompt unless two different first messages share a template: a lead
   * such as "Summarize this ticket:", or a last line. An identical message, or the same earlier
   * turns, does not start a prompt of its own there, as it does under a generic one or none.
   */
  const underSpecificSystem = (parts: GroupParts): boolean => {
    if (parts.source !== 'first-user' || parts.system === '') return false;
    if (lastShort?.system !== parts.system) lastShort = { system: parts.system, specific: isSpecificSystem(parts.system) };
    return lastShort.specific;
  };

  /** The full comparison, for a candidate whose sketch says it may be close. */
  const similar = (mine: Sketch & { counts: WordCounts }, group: Group & { exemplar: GroupParts }): boolean => {
    const theirs = sketchOf(group);
    if (!lengthsCanMatch(mine.total, theirs.total) || !likelySimilar(mine.signature, theirs.signature)) return false;
    theirs.counts ??= countWords(group.exemplar.system);
    return similarityOf(mine.counts, theirs.counts) >= SYSTEM_THRESHOLD;
  };

  const indexGroup = (group: Group) => {
    byId.set(group.id, group);
    order.set(group.id, order.size);
    if (registry.merged[group.id] === undefined) names.set(group.name, group);
    if (group.type === 'catch-all' && group.catchAllKey !== undefined) catchAllByKey.set(group.catchAllKey, group);
    if (group.type !== 'auto' || !group.exemplar) return;
    const bucket = bucketOf(group.exemplar);
    if (group.exemplar.source === 'system') {
      let exact = exactSystem.get(bucket);
      if (!exact) exactSystem.set(bucket, (exact = new Map()));
      if (!exact.has(group.exemplar.system)) exact.set(group.exemplar.system, group);
      if (!firstSystem.has(bucket)) firstSystem.set(bucket, group);
      const sketch = sketchOf(group as Group & { exemplar: GroupParts });
      let framed = framedSystem.get(bucket);
      if (!framed) framedSystem.set(bucket, (framed = new Map()));
      for (const key of sketch.frames) if (!framed.has(key)) framed.set(key, group);
      let bands = banded.get(bucket);
      if (!bands) banded.set(bucket, (bands = new Map()));
      for (const key of sketch.bands) {
        const list = bands.get(key);
        if (!list) bands.set(key, [group]);
        else if (list.length < BAND_GROUPS) list.push(group);
      }
      const count = (systemCounts.get(bucket) ?? 0) + 1;
      systemCounts.set(bucket, count);
      if (count > MANY_PROMPTS && !advised) {
        advised = true;
        options.notice?.(MANY_PROMPTS_NOTICE);
      }
    } else {
      let keyed = firstUserGroups.get(bucket);
      if (!keyed) firstUserGroups.set(bucket, (keyed = new Map()));
      for (const key of joinKeys(group.exemplar)) push(keyed, key, group);
    }
  };

  const reindex = () => {
    for (const map of [byId, order, names, nextSuffix, catchAllByKey, exactSystem, framedSystem, banded, systemCounts, firstSystem, firstUserGroups, mergedFrom]) map.clear();
    for (const group of registry.groups) indexGroup(group);
    for (const index of [waiting, pairing]) for (const id of [...index.keys()]) if (!byId.has(id)) index.delete(id);
    for (const [from, into] of Object.entries(registry.merged)) push(mergedFrom, into, from);
  };

  const takeOut = (entry: Entry) => {
    const members = placed.get(entry.groupId);
    members?.delete(entry);
    if (members?.size === 0) placed.delete(entry.groupId);
  };
  /** Puts a call in a group, taking it out of the one it was in. */
  const putIn = (entry: Entry, groupId: string) => {
    takeOut(entry);
    entry.groupId = groupId;
    let members = placed.get(groupId);
    if (!members) placed.set(groupId, (members = new Set()));
    members.add(entry);
  };

  /** Writes of the registry run one after another; a write still queued already covers later changes. */
  let writing: Promise<void> = Promise.resolve();
  let queued: Promise<void> | null = null;
  const persist = (): Promise<void> => {
    if (queued) return queued;
    const mine = writing
      .catch(() => {})
      .then(() => {
        queued = null;
        // which version grouped these (see load); a file with no groups has nothing to tell apart
        return store.writeGroupsFile(registry.groups.length > 0 ? { ...registry, writtenBy: VERSION } : registry);
      });
    queued = mine;
    writing = mine;
    return mine;
  };

  /** Follows merges to the group a call is shown in. */
  const resolve = (id: string): string => {
    let current = id;
    for (let hops = 0; hops < 100 && registry.merged[current] !== undefined; hops += 1) {
      current = registry.merged[current];
    }
    return current;
  };

  const uniqueName = (base: string): string => {
    if (!names.has(base)) return base;
    let n = nextSuffix.get(base) ?? 2;
    while (names.has(`${base} ${n}`)) n += 1;
    nextSuffix.set(base, n + 1);
    return `${base} ${n}`;
  };

  /** While loading: the groups a person named, under their originOf, and those a loaded call came from. */
  let origins: Map<string, Group[]> | undefined;
  const cameFrom = new Set<Group>();
  /**
   * While loading: every saved group on this machine's side of the line, under its originOf. An
   * earlier version sealed nothing, so after an upgrade its calls count as come with the folder
   * until the user trusts them; the groups they would join on this side are kept, with no calls,
   * in `awaitingTrust`, so that trusting them finds their ids, names and merges where they were.
   */
  let ownSaved: Map<string, Group[]> | undefined;
  const awaitingTrust = new Set<Group>();

  /** The name each group was to have, before a number made it unique. */
  const wanted = new WeakMap<Group, string>();
  const addGroup = (id: string, group: Omit<Group, 'id' | 'name'>, given: string): Group => {
    const name = isRepositoryGroup(id) ? `${given.slice(0, MAX_NAME_LENGTH - NOT_RECORDED_HERE.length)}${NOT_RECORDED_HERE}` : given;
    const created: Group = { id, name: uniqueName(name), ...group };
    wanted.set(created, name);
    registry.groups.push(created);
    indexGroup(created);
    return created;
  };

  /**
   * Groups made while loading took their numbers while groups that were then dropped still
   * held the name (after an upgrade, the old catch-alls). Nobody has seen those numbers yet,
   * so each takes the lowest its name needs now. A name already saved is never changed.
   * Every number they took is freed first, and then they are numbered in one pass, in the
   * order they were made: counting up from 2 again for each would take time that grows with
   * the square of how many share a name.
   */
  const renumber = (made: Group[]) => {
    const numbered = made.filter((group) => {
      const base = wanted.get(group);
      return base !== undefined && group.name !== base && byId.has(group.id) && registry.merged[group.id] === undefined;
    });
    for (const group of numbered) {
      names.delete(group.name);
      nextSuffix.delete(wanted.get(group)!);
    }
    for (const group of numbered) {
      group.name = uniqueName(wanted.get(group)!);
      names.set(group.name, group);
    }
  };

  const createGroup = (group: Omit<Group, 'id' | 'name'>, prefix: string, idSeed: string, name: string): Group => {
    let id = `${prefix}-${hash(idSeed)}`;
    for (let n = 2; byId.has(id); n += 1) id = `${prefix}-${hash(`${idSeed}\n${n}`)}`;
    return addGroup(id, group, name);
  };

  const createAutoGroup = (parts: GroupParts, name: string): Group => {
    const exemplar = exemplarOf(parts);
    return createGroup({ type: 'auto', exemplar }, parts.fromRepository ? `${REPOSITORY_ID}g` : 'g', JSON.stringify(exemplar), name);
  };

  const wait = (entry: Entry, parts: GroupParts) => {
    const keys = joinKeys(parts);
    // a call no other call can match by has nothing to wait for
    if (keys.length === 0) return;
    entry.parts = parts;
    let joinable = waiting.get(entry.groupId);
    if (!joinable) waiting.set(entry.groupId, (joinable = new Map()));
    for (const key of keys) {
      const set = joinable.get(key);
      if (set) set.add(entry);
      else joinable.set(key, new Set([entry]));
    }
    let pairable = pairing.get(entry.groupId);
    if (!pairable) pairing.set(entry.groupId, (pairable = new Map()));
    for (const key of pairKeys(parts)) {
      let byFirst = pairable.get(key);
      if (!byFirst) pairable.set(key, (byFirst = new Map()));
      const set = byFirst.get(parts.firstUser);
      if (set) set.add(entry);
      else byFirst.set(parts.firstUser, new Set([entry]));
    }
  };

  /** Call before an entry leaves its catch-all, by any road. */
  const unwait = (entry: Entry) => {
    const parts = entry.parts;
    if (!parts) return;
    const joinable = waiting.get(entry.groupId);
    for (const key of joinKeys(parts)) {
      const set = joinable?.get(key);
      set?.delete(entry);
      if (set?.size === 0) joinable!.delete(key);
    }
    const pairable = pairing.get(entry.groupId);
    for (const key of pairKeys(parts)) {
      const byFirst = pairable?.get(key);
      const set = byFirst?.get(parts.firstUser);
      set?.delete(entry);
      if (set?.size === 0) byFirst!.delete(parts.firstUser);
      if (byFirst?.size === 0) pairable!.delete(key);
    }
    entry.parts = undefined;
  };

  /** Calls waiting in a catch-all that share a key with `parts`, so join a group it starts, earliest first. */
  const joiningWith = (catchAllId: string, parts: GroupParts): Entry[] => {
    const joinable = waiting.get(catchAllId);
    if (!joinable) return [];
    const found = new Set<Entry>();
    for (const key of joinKeys(parts)) for (const entry of joinable.get(key) ?? []) found.add(entry);
    return [...found].sort((a, b) => a.seq - b.seq);
  };

  /**
   * The earliest call waiting in a catch-all that can start a group with `parts`. Under a
   * lead or last-line key, the calls with the same first message are the turns of one
   * conversation, which never pair: they are kept apart by first message, and not visited.
   * Under the exact text or the earlier turns, every call pairs; each group's first is the
   * earliest. Under a short system prompt that says which prompt it is, only a template does.
   */
  const pairingWith = (catchAllId: string, parts: GroupParts, specific: boolean): Entry | undefined => {
    const pairable = pairing.get(catchAllId);
    if (!pairable) return undefined;
    let earliest: Entry | undefined;
    const consider = (set: Set<Entry>) => {
      const first = set.values().next().value as Entry;
      if (!earliest || first.seq < earliest.seq) earliest = first;
    };
    for (const key of pairKeys(parts)) {
      const byFirst = pairable.get(key);
      if (!byFirst) continue;
      if (!isTemplateKey(key)) {
        if (!specific) for (const set of byFirst.values()) consider(set);
        continue;
      }
      for (const [firstUser, set] of byFirst) if (firstUser !== parts.firstUser) consider(set);
    }
    return earliest && partsPair(earliest.parts!, parts) ? earliest : undefined;
  };

  /**
   * The earliest-created auto group whose exemplar matches, as a scan of all groups would find it.
   * Under a short system prompt that says which prompt it is, only by a template: a group an
   * older version made of identical messages there is not looked for.
   */
  const matchingGroup = (parts: GroupParts, specific: boolean): Group | undefined => {
    const bucket = bucketOf(parts);
    if (parts.source === 'system') {
      // An identical prompt can only belong to the group it started: had an earlier
      // group matched this text, that group would have taken it and none been made.
      const exact = exactSystem.get(bucket)?.get(parts.system);
      if (exact) return exact;
      const byFrame = framedSystem.get(bucket);
      let framed: Group | undefined;
      for (const key of splitText(parts.system).frames) {
        const group = byFrame?.get(key);
        if (group && (!framed || order.get(group.id)! < order.get(framed.id)!)) framed = group;
      }
      // Only a group made before the framed one can still come first by similarity, and
      // only one that shares a band with this prompt can be similar enough. When none was
      // made before it (one prompt with retrieved text at one end), nothing more is worked out.
      if (framed && framed === firstSystem.get(bucket)) return framed;
      const mine = sketchOfText(parts.system) as Sketch & { counts: WordCounts };
      const before = framed ? order.get(framed.id)! : Infinity;
      const byBand = banded.get(bucket);
      const candidates = new Set<Group>();
      for (const key of mine.bands) {
        for (const group of byBand?.get(key) ?? []) if (order.get(group.id)! < before) candidates.add(group);
      }
      const earliest = [...candidates].sort((a, b) => order.get(a.id)! - order.get(b.id)!);
      return earliest.find((group) => similar(mine, group as Group & { exemplar: GroupParts })) ?? framed;
    }
    const keyed = firstUserGroups.get(bucket);
    if (!keyed) return undefined;
    const found = new Set<Group>();
    for (const key of joinKeys(parts)) {
      if (specific && !isTemplateKey(key)) continue;
      for (const group of keyed.get(key) ?? []) found.add(group);
    }
    return [...found]
      .sort((a, b) => order.get(a.id)! - order.get(b.id)!)
      .find((group) => group.exemplar !== undefined && partsMatch(group.exemplar, parts));
  };

  /** A catch-all changed its key since the groups file was last written. */
  let rekeyed = false;
  /**
   * 0.2.x keyed the catch-all of a short system prompt by its exact text, numbers included.
   * The first call that finds no catch-all under the new key takes over the one stored under
   * its exact text, and stores it under the new key: it keeps its id (links to it, and its
   * runs), its name, its merges and its kept cases.
   */
  const takeOverOlderCatchAll = (parts: GroupParts, key: string): Group | undefined => {
    const older = catchAllByKey.get(catchAllKeyOf(parts, false));
    if (!older) return undefined;
    catchAllByKey.delete(older.catchAllKey!);
    older.catchAllKey = key;
    catchAllByKey.set(key, older);
    rekeyed = true;
    return older;
  };

  /** Chooses the group for a call. Synchronous, so two calls arriving together cannot both create it. */
  const pick = (rec: Recording, parts: GroupParts, specific: boolean): string => {
    // every group a call can go to is on its side of the line (see REPOSITORY_ID)
    const theirs = parts.fromRepository === true;
    const side = theirs ? REPOSITORY_ID : '';
    const onSide = (id: string) => isRepositoryGroup(id) === theirs;

    // 1. the user put this call somewhere by hand
    const movedTo = registry.moved[rec.id];
    if (movedTo !== undefined && byId.has(movedTo) && onSide(movedTo)) return movedTo;

    // 2. the app named the prompt. The group is found by that name's own key,
    //    so renaming or merging it does not cut later calls loose.
    const promptName = cleanName(rec.promptName);
    if (promptName) {
      const id = `${side}${promptGroupId(promptName)}`;
      return (byId.get(id) ?? addGroup(id, { type: 'named' }, (!theirs && caseGroupName(rec)) || promptName)).id;
    }

    // 3. a kept case says which group it belongs to. When that is the catch-all
    //    it waited in, it waits there again, with the calls it came with. (Only a
    //    kept case is written with a group's name: a call the folder came with has no say.)
    const caseGroup = theirs ? '' : caseGroupName(rec);
    if (caseGroup && !namesOwnCatchAll(caseGroup, parts)) {
      const existing = names.get(caseGroup);
      if (existing && onSide(existing.id)) return existing.id;
      // No such group yet (a fresh clone): rebuild it from the case itself, so
      // new calls of the same prompt join it instead of forming a twin. Each case
      // gets the group its name says, so a clone shows the cases as the machine
      // that kept them does.
      const canMatch = parts.source === 'system' || joinKeys(parts).length > 0;
      return (canMatch ? createAutoGroup(parts, caseGroup) : createGroup({ type: 'named' }, 'n', caseGroup, caseGroup)).id;
    }

    // 4. an existing group whose prompt matches
    const match = matchingGroup(parts, specific);
    if (match) return match.id;

    // 5. the instructions are in the first user message: a group forms only
    //    once two calls share a template; until then calls wait in a catch-all.
    //    Under a short system prompt that says which prompt it is, the catch-all is
    //    that prompt, and only a template two different messages share leaves it.
    if (parts.source === 'first-user') {
      // the key's bucket holds the side of the line, so a catch-all found or taken over is on this call's side
      const key = catchAllKeyOf(parts, specific);
      const catchAll = catchAllByKey.get(key) ?? (specific ? takeOverOlderCatchAll(parts, key) : undefined);
      // its name is worked out only now: most calls find their catch-all made
      if (!catchAll) return createGroup({ type: 'catch-all', catchAllKey: key }, `${side}c`, key, catchAllName(parts)).id;
      // a person merged these calls into a prompt: none of them leaves it to form another
      if (registry.merged[catchAll.id] !== undefined) return catchAll.id;

      const earlier = pairingWith(catchAll.id, parts, specific);
      if (!earlier) return catchAll.id;

      const exemplar = earlier.parts!;
      const group = createAutoGroup(exemplar, defaultName(exemplar));
      for (const entry of joiningWith(catchAll.id, exemplar)) {
        if (!partsMatch(exemplar, entry.parts!)) continue;
        unwait(entry);
        putIn(entry, group.id);
      }
      return group.id;
    }

    // 6. a new prompt
    return createAutoGroup(parts, defaultName(parts)).id;
  };

  const place = (rec: Recording, kept: boolean, fromRepository = false): Entry => {
    const previous = entries.get(rec.id);
    if (previous) {
      unwait(previous);
      takeOut(previous);
    }
    const parts: GroupParts = fromRepository ? { ...extractGroupParts(rec), fromRepository: true } : extractGroupParts(rec);
    const specific = underSpecificSystem(parts);
    // the group it would join were it this machine's, as it may be once trusted
    if (fromRepository && ownSaved) {
      const { fromRepository: _side, ...own } = parts;
      for (const key of originsOf(own, specific)) for (const group of ownSaved.get(key) ?? []) awaitingTrust.add(group);
      const promptName = cleanName(rec.promptName);
      const named = promptName ? byId.get(promptGroupId(promptName)) : undefined;
      if (named) awaitingTrust.add(named);
    }
    // a call the person moved left its prompt by their hand, not by the rules
    if (origins && origins.size > 0 && registry.moved[rec.id] === undefined) {
      for (const key of originsOf(parts, specific)) for (const group of origins.get(key) ?? []) cameFrom.add(group);
    }
    const groupId = pick(rec, parts, specific);
    const entry: Entry = {
      groupId: '',
      seq: nextSeq++,
      summary: {
        id: rec.id,
        recordedAt: rec.recordedAt,
        kind: rec.kind,
        model: rec.model,
        status: rec.response.status,
        streamed: rec.response.streamed,
        preview: previewText(parts.firstUser),
        usage: rec.usage,
        totalMs: rec.timing.totalMs,
        groupId,
        kept,
        ...askedFor(rec),
        ...(fromRepository && { fromRepository: true as const }),
      },
    };
    entries.set(rec.id, entry);
    putIn(entry, groupId);
    // Only a call waiting in a catch-all needs its text again. Everything else
    // keeps just the summary, so memory does not grow with what was recorded.
    const waits = byId.get(groupId)?.type === 'catch-all' && registry.merged[groupId] === undefined && registry.moved[rec.id] === undefined;
    if (waits) wait(entry, parts);
    return entry;
  };

  /**
   * Drops every group that has no calls left, and the merges and moves that
   * pointed at it. Deleting recordings must leave no copy of their text behind,
   * and a group's name and exemplar are such copies. Returns whether anything changed.
   */
  const prune = (): boolean => {
    const before = JSON.stringify(registry);
    const live = new Set([...entries.values()].map((entry) => resolve(entry.groupId)));
    // kept for calls waiting to be trusted, with the group each is merged into
    for (const group of awaitingTrust) live.add(resolve(group.id));
    registry.groups = registry.groups.filter((group) => live.has(resolve(group.id)));
    const ids = new Set(registry.groups.map((group) => group.id));
    for (const [from, into] of Object.entries(registry.merged)) {
      if (!ids.has(from) || !ids.has(into)) delete registry.merged[from];
    }
    for (const [callId, groupId] of Object.entries(registry.moved)) {
      if (!entries.has(callId) || !ids.has(groupId)) delete registry.moved[callId];
    }
    if (JSON.stringify(registry) === before) return false;
    reindex();
    return true;
  };

  const view = (entry: Entry): CallSummary => ({ ...entry.summary, groupId: resolve(entry.groupId) });

  /** The calls shown in a group: those placed in it or in any group merged into it, however many steps away. */
  function* entriesOf(resolvedId: string): Generator<Entry> {
    const seen = new Set<string>();
    const ids = [resolvedId];
    for (let id = ids.pop(); id !== undefined; id = ids.pop()) {
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(...(mergedFrom.get(id) ?? []));
      // a hand-edited registry can hold a loop of merges, which resolve() cuts short
      for (const entry of placed.get(id) ?? []) if (resolve(entry.groupId) === resolvedId) yield entry;
    }
  }
  const entriesIn = (resolvedId: string): Entry[] => [...entriesOf(resolvedId)];

  /** Kept cases carry their group's name, so a teammate without groups.json sees the same groups. */
  const renameKeptCases = async (resolvedId: string, name: string) => {
    for (const entry of entriesIn(resolvedId)) {
      if (entry.summary.kept) await store.setCaseGroup(entry.summary.id, name);
    }
  };

  const existing = (groupId: string): Group => {
    const group = byId.get(resolve(groupId));
    if (!group) throw new Error('group not found');
    return group;
  };

  return {
    async load(calls) {
      const file = await store.readGroupsFile();
      registry = {
        version: 1,
        groups: file.groups.filter((group) => isGroup(group) && sideHolds(group)).map(withKnownCompare),
        moved: { ...file.moved },
        // a merge across the line, from a file that came with the folder, is not one
        merged: Object.fromEntries(
          Object.entries(file.merged).filter(([from, into]) => typeof into === 'string' && isRepositoryGroup(from) === isRepositoryGroup(into)),
        ),
      };
      entries.clear();
      waiting.clear();
      pairing.clear();
      placed.clear();
      nextSeq = 0;
      reindex();
      const before = JSON.stringify(registry);
      const saved = registry.groups.length;
      // A prompt someone named can lose every call when the rules change, that is when an
      // older version wrote the groups file. Which of those still has recorded calls, now
      // placed elsewhere by the rules, so that the person can be told? (Within one version,
      // only the person, or calls pairing off as they always did, can empty one.)
      const upgraded = file.writtenBy !== VERSION;
      const named = upgraded ? registry.groups.filter((group) => registry.merged[group.id] === undefined && namedByHand(group)) : [];
      origins = new Map();
      for (const group of named) push(origins, originOf(group), group);
      awaitingTrust.clear();
      ownSaved = new Map();
      // a prompt the app named is found by its name's own id instead (see place)
      for (const group of registry.groups) if (!isRepositoryGroup(group.id) && group.type !== 'named') push(ownSaved, originOf(group), group);
      cameFrom.clear();
      for await (const call of calls) place(call.recording, call.kept, call.fromRepository === true);
      origins = undefined;
      ownSaved = undefined;
      const made = registry.groups.slice(saved);
      prune();
      renumber(made);
      const emptied = named.filter((group) => cameFrom.has(group) && !byId.has(group.id));
      if (emptied.length > 0) options.notice?.(emptiedNotice(emptied.map((group) => group.name)));
      if (JSON.stringify(registry) !== before) await persist();
    },

    async assign(rec, kept = false) {
      const before = registry.groups.length;
      rekeyed = false;
      const entry = place(rec, kept);
      if (registry.groups.length !== before || rekeyed) await persist();
      return view(entry);
    },

    groups() {
      const members = new Map<string, Entry[]>();
      for (const entry of entries.values()) push(members, resolve(entry.groupId), entry);
      const out: GroupSummary[] = [];
      for (const [id, list] of members) {
        const group = byId.get(id);
        if (!group) continue;
        const newest = list.reduce((a, b) => (a.summary.recordedAt >= b.summary.recordedAt ? a : b));
        out.push({
          id,
          name: group.name,
          kind: group.exemplar?.kind ?? newest.summary.kind,
          calls: list.length,
          kept: list.filter((entry) => entry.summary.kept).length,
          lastSeen: newest.summary.recordedAt,
          models: [...new Set(list.map((entry) => entry.summary.model).filter((m): m is string => !!m))].sort(),
          ...(isRepositoryGroup(id) && { fromRepository: true as const }),
          ...(group.compare !== undefined && { compare: group.compare }),
        });
      }
      return out.sort((a, b) => (a.lastSeen < b.lastSeen ? 1 : a.lastSeen > b.lastSeen ? -1 : 0));
    },

    callsIn(groupId) {
      return entriesIn(resolve(groupId))
        .map(view)
        .sort((a, b) => (a.id < b.id ? 1 : -1));
    },

    heldBy(groupId) {
      const id = resolve(groupId);
      return byId.has(id) && !entriesOf(id).next().done ? id : undefined;
    },

    call(id) {
      const entry = entries.get(id);
      return entry ? view(entry) : undefined;
    },

    async rename(groupId, name) {
      const group = existing(groupId);
      const clean = name.trim();
      if (!clean) throw new Error('a group needs a name');
      if (clean.length > MAX_NAME_LENGTH) throw new Error(`a group name can be at most ${MAX_NAME_LENGTH} characters`);
      const clash = names.get(clean);
      if (clash && clash.id !== group.id) throw new Error('another group already has that name');
      names.delete(group.name);
      group.name = clean;
      names.set(clean, group);
      await renameKeptCases(group.id, clean);
      await persist();
    },

    async setCompare(groupId, mode) {
      const group = existing(groupId);
      if (mode !== null && !isCompareMode(mode)) throw new Error('"compare" must be whole, first-line, json, tools or null');
      if (mode === null) delete group.compare;
      else group.compare = mode;
      await persist();
    },

    async merge(fromId, intoId) {
      const from = existing(fromId);
      const into = existing(intoId);
      if (from.id === into.id) throw new Error('a group cannot be merged into itself');
      if (isRepositoryGroup(from.id) !== isRepositoryGroup(into.id)) throw new Error(SEPARATE_PROMPTS);
      // Calls waiting in a catch-all pair up with later calls and leave it. Merged, they stay:
      // each is recorded as moved, which also holds after a restart.
      for (const entry of [...(placed.get(from.id) ?? [])]) {
        if (!entry.parts) continue;
        unwait(entry);
        putIn(entry, into.id);
        registry.moved[entry.summary.id] = into.id;
      }
      registry.merged[from.id] = into.id;
      push(mergedFrom, into.id, from.id);
      // a merged-away group no longer holds its name
      if (names.get(from.name) === from) names.delete(from.name);
      await renameKeptCases(into.id, into.name);
      await persist();
    },

    async move(ids, toGroupId) {
      const to = existing(toGroupId);
      // checked before anything moves
      const across = ids.some((id) => {
        const entry = entries.get(id);
        return entry !== undefined && (entry.summary.fromRepository === true) !== isRepositoryGroup(to.id);
      });
      if (across) throw new Error(SEPARATE_PROMPTS);
      for (const id of ids) {
        const entry = entries.get(id);
        if (!entry) continue;
        unwait(entry);
        putIn(entry, to.id);
        registry.moved[id] = to.id;
        if (entry.summary.kept) await store.setCaseGroup(id, to.name);
      }
      await persist();
    },

    awaitingTrust(groupId) {
      const group = byId.get(resolve(groupId));
      return group !== undefined && [...awaitingTrust].some((held) => resolve(held.id) === group.id);
    },

    fromRepository() {
      const ids: string[] = [];
      for (const entry of entries.values()) if (entry.summary.fromRepository) ids.push(entry.summary.id);
      return ids;
    },

    markKept(id) {
      const entry = entries.get(id);
      if (entry) entry.summary.kept = true;
    },

    async remove(ids) {
      for (const id of ids) {
        const entry = entries.get(id);
        if (!entry) continue;
        unwait(entry);
        takeOut(entry);
        entries.delete(id);
      }
      if (prune()) await persist();
    },
  };
}
