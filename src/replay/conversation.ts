import type { CallSummary, Recording } from '../shared/types.js';
import type { StoredCall } from '../store/store.js';

// A Responses call can leave its conversation at the provider: `previous_response_id` names the
// answer it follows, and an `item_reference` names one item of an earlier answer. A replay, with
// another key or on another provider, has neither. But when the earlier calls went through Depth
// Chart, their requests and answers are in this folder, and the conversation can be written out
// in full: each earlier turn's input, then its answer, then this call's own input. The request
// sent is then not the one recorded, byte for byte; the answer's notes say so.

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isString = (x: unknown): x is string => typeof x === 'string';
const isItemReference = (item: unknown) => isObject(item) && item.type === 'item_reference';
const short = (x: unknown) => String(x).slice(0, 40);

/** More earlier turns than any conversation a replay should rebuild; past it the call is refused. */
const MAX_TURNS = 200;

/** Whether a call leaves part of its conversation at the provider: it continues an earlier answer, or refers to its items. */
export function continues(rec: Recording): boolean {
  if (rec.kind !== 'openai.responses' || !isObject(rec.request.body)) return false;
  const body = rec.request.body;
  return body.previous_response_id != null || (Array.isArray(body.input) && body.input.some(isItemReference));
}

interface Entry {
  callId: string;
  recordedAt: string;
  /** A kept case, a file a repository can carry: used only where no recording gives the same id. */
  kept: boolean;
  /** A kept case this machine kept, as .depthchart/kept.json says, unchanged since. */
  keptHere: boolean;
  /**
   * A recording in .depthchart/recordings without this machine's seal: it came with the folder (a
   * repository committed it). Held to the rules of a kept case this machine did not keep.
   */
  fromRepository: boolean;
}

/**
 * How far a turn can be trusted, best first: a recording made here (0), a kept case this machine
 * kept (1), anything else anyone could have written (2): a kept case this machine did not keep, or
 * a recording the folder came with.
 */
const trustOf = (entry: { kept: boolean; keptHere?: boolean; fromRepository?: boolean }): 0 | 1 | 2 =>
  entry.fromRepository ? 2 : !entry.kept ? 0 : entry.keptHere ? 1 : 2;

/** This folder's recorded Responses calls, by the id of their answer and by the ids of its items. */
export interface ConversationIndex {
  byResponse: Map<string, Entry[]>;
  byItem: Map<string, Entry[]>;
}

/**
 * Reads every successful Responses call among `calls`, one at a time, and notes the ids its
 * answer gives. Only ids are kept: a turn is read again when a conversation needs it.
 */
export async function indexConversations(calls: CallSummary[], readCall: (id: string) => Promise<StoredCall | null>): Promise<ConversationIndex> {
  const index: ConversationIndex = { byResponse: new Map(), byItem: new Map() };
  const add = (map: Map<string, Entry[]>, id: unknown, entry: Entry) => {
    if (!isString(id) || id === '') return;
    const list = map.get(id) ?? [];
    list.push(entry);
    map.set(id, list);
  };
  for (const call of calls) {
    if (call.kind !== 'openai.responses' || call.status >= 400) continue;
    const stored = await readCall(call.id).catch(() => null);
    const answer = stored?.recording.response.body;
    if (!isObject(answer)) continue;
    const entry = {
      callId: call.id,
      recordedAt: stored!.recording.recordedAt,
      kept: stored!.kept,
      keptHere: stored!.keptHere === true,
      fromRepository: stored!.fromRepository === true,
    };
    add(index.byResponse, answer.id, entry);
    for (const item of Array.isArray(answer.output) ? answer.output : []) if (isObject(item)) add(index.byItem, item.id, entry);
  }
  return index;
}

/**
 * The newest call that gave this id at or before `before`, other than `self`: a conversation's
 * turns come in order. A recording made here always wins, so nothing else can hide one behind
 * the same id; then a kept case this machine kept (as when the user kept that turn: keeping moves
 * it out of the recordings). For a call recorded here (`callUnvouched` false) nothing else is
 * taken: a repository's case, or a recording the folder came with, supplies nothing. A call that
 * is itself a kept case or came with the folder may take those last. `refused`: such a turn was
 * all there was, and why it was not taken.
 */
function latestBefore(entries: Entry[] | undefined, before: string, self: string, callUnvouched: boolean): { entry?: Entry; refused?: string } {
  let found: Entry | undefined;
  let refused: string | undefined;
  for (const entry of entries ?? []) {
    if (entry.callId === self || entry.recordedAt > before) continue;
    const trust = trustOf(entry);
    if (trust === 2 && !callUnvouched) {
      refused ??= entry.fromRepository ? NOT_RECORDED_HERE : UNKEPT;
      continue;
    }
    const better = !found || trust < trustOf(found) || (trust === trustOf(found) && entry.recordedAt > found.recordedAt);
    if (better) found = entry;
  }
  return found ? { entry: found } : { refused };
}

/** What a turn that is a kept case this machine did not keep is refused with. */
const UNKEPT = 'whose turn is a kept case in depthchart/cases that this machine did not keep';
/** What a turn that came with the folder, with no seal of this machine's, is refused with. */
const NOT_RECORDED_HERE = 'whose turn came with the folder and was not recorded on this machine';

/** Why a turn read for a call recorded here cannot be one of its turns, as when it was indexed; undefined when it can. */
function untrustedTurn(stored: StoredCall | null, callUnvouched: boolean): string | undefined {
  if (stored === null || callUnvouched) return undefined;
  if (stored.fromRepository) return NOT_RECORDED_HERE;
  return stored.kept && stored.keptHere !== true ? UNKEPT : undefined;
}

export type Rebuilt =
  | {
      ok: true;
      /** The call with its whole conversation in `input`, and no previous_response_id. */
      rec: Recording;
      /** Some earlier turn is a kept case this machine did not keep, or a recording the folder came with, a file anyone could have written: the call is costed as a kept case. */
      fromKept: boolean;
      /** What to tell the user about the request sent, for the answer's notes. */
      notes: string[];
    }
  | { ok: false; reason: string };

/** An earlier answer's item as input for the next turn: what the model said or called, without the ids the provider keeps. */
function asInput(item: unknown): { input?: unknown; reasoning?: true; problem?: string } {
  if (!isObject(item)) return { problem: 'an earlier answer holds an item that is not an object' };
  switch (item.type) {
    case 'message': {
      const content: unknown[] = [];
      for (const part of Array.isArray(item.content) ? item.content : []) {
        if (isObject(part) && part.type === 'output_text' && isString(part.text)) content.push({ type: 'output_text', text: part.text });
        else if (isObject(part) && part.type === 'refusal' && isString(part.refusal)) content.push({ type: 'refusal', refusal: part.refusal });
        else return { problem: `an earlier answer holds ${isObject(part) ? short(part.type) : 'unreadable'} content, which cannot be sent again` };
      }
      return { input: { type: 'message', role: 'assistant', content } };
    }
    case 'function_call':
      return { input: { type: 'function_call', call_id: item.call_id, name: item.name, arguments: item.arguments } };
    case 'custom_tool_call':
      return { input: { type: 'custom_tool_call', call_id: item.call_id, name: item.name, input: item.input } };
    case 'reasoning':
      // kept at the provider, for the model that wrote it: a replay goes without
      return { reasoning: true };
    default:
      return { problem: `an earlier answer holds a ${short(item.type)} item, which cannot be sent again` };
  }
}

/**
 * The call with its conversation written out from this folder's recordings, or why it cannot
 * be: an earlier turn that is not recorded here, or holds what cannot be sent again.
 */
export async function rebuildConversation(
  rec: Recording,
  index: ConversationIndex,
  readCall: (id: string) => Promise<StoredCall | null>,
  /**
   * Nothing vouches for the call itself: it is a kept case, or it came with the folder. Its earlier
   * turns may then be any kept case or recording, and it is costed as a kept case anyway.
   */
  callUnvouched: boolean,
): Promise<Rebuilt> {
  const turns = { count: 0, keptCount: 0, repoCount: 0, items: 0, keptItems: 0, repoItems: 0, reasoning: false, fromKept: false };
  /** Each earlier call read once, however many times it is referred to. */
  const read = new Map<string, Promise<StoredCall | null>>();
  const readOnce = (id: string) => {
    if (!read.has(id)) read.set(id, readCall(id).catch(() => null));
    return read.get(id)!;
  };

  /** The whole input of `call`: the conversation it continues, then its own input with each reference filled in. */
  async function inputOf(call: Recording, depth: number, seen: Set<string>): Promise<unknown[] | string> {
    const body = isObject(call.request.body) ? call.request.body : {};
    const history: unknown[] = [];
    const previous = body.previous_response_id;
    if (previous != null) {
      const missing = 'it continues an earlier response (previous_response_id) that is not among this folder’s recordings';
      if (!isString(previous)) return missing;
      const { entry, refused } = latestBefore(index.byResponse.get(previous), call.recordedAt, call.id, callUnvouched);
      if (refused) return `it continues an earlier response (previous_response_id) ${refused}`;
      if (!entry) return missing;
      if (seen.has(entry.callId) || depth >= MAX_TURNS) return `the conversation it continues has more than ${MAX_TURNS} turns, or loops back on itself`;
      const earlier = await readOnce(entry.callId);
      // read again since it was indexed: it may have changed meanwhile
      const untrusted = untrustedTurn(earlier, callUnvouched);
      if (untrusted) return `it continues an earlier response (previous_response_id) ${untrusted}`;
      const turn = earlier?.recording;
      if (!turn || turn.kind !== 'openai.responses' || turn.response.status >= 400 || !isObject(turn.response.body)) return missing;
      if (earlier!.fromRepository) turns.repoCount += 1;
      else if (earlier!.kept) turns.keptCount += 1;
      else turns.count += 1;
      turns.fromKept ||= trustOf(earlier!) === 2;
      const before = await inputOf(turn, depth + 1, new Set([...seen, entry.callId]));
      if (isString(before)) return before;
      history.push(...before);
      for (const item of Array.isArray(turn.response.body.output) ? turn.response.body.output : []) {
        const { input, reasoning, problem } = asInput(item);
        if (problem) return problem;
        if (reasoning) turns.reasoning = true;
        else history.push(input);
      }
    }
    const own = isString(body.input) ? [{ role: 'user', content: body.input }] : Array.isArray(body.input) ? body.input : [];
    const input: unknown[] = [];
    for (const item of own) {
      if (!isItemReference(item)) {
        input.push(item);
        continue;
      }
      const id = (item as Record<string, unknown>).id;
      const missing = 'it refers to items stored at the provider (item_reference) that are not among this folder’s recordings';
      const { entry, refused } = isString(id) ? latestBefore(index.byItem.get(id), call.recordedAt, call.id, callUnvouched) : { entry: undefined, refused: undefined };
      if (refused) return `it refers to items stored at the provider (item_reference) ${refused}`;
      const earlier = entry ? await readOnce(entry.callId) : null;
      const untrusted = untrustedTurn(earlier, callUnvouched);
      if (untrusted) return `it refers to items stored at the provider (item_reference) ${untrusted}`;
      const answer = earlier?.recording.response.body;
      const found = isObject(answer) && Array.isArray(answer.output) ? answer.output.find((out) => isObject(out) && out.id === id) : undefined;
      if (!found) return missing;
      if (earlier!.fromRepository) turns.repoItems += 1;
      else if (earlier!.kept) turns.keptItems += 1;
      else turns.items += 1;
      turns.fromKept ||= trustOf(earlier!) === 2;
      const { input: resolved, reasoning, problem } = asInput(found);
      if (problem) return problem;
      if (reasoning) turns.reasoning = true;
      else input.push(resolved);
    }
    return [...history, ...input];
  }

  const input = await inputOf(rec, 0, new Set([rec.id]));
  if (isString(input)) return { ok: false, reason: input };
  const { previous_response_id: _previous, ...body } = rec.request.body as Record<string, unknown>;
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  // where the earlier turns came from: a kept case, or a call the folder came with, is never said to be recorded in this folder
  const turnsFrom = [
    ...(turns.count > 0 ? [`${plural(turns.count, 'earlier call', 'earlier calls')} recorded in this folder`] : []),
    ...(turns.keptCount > 0 ? [`${plural(turns.keptCount, 'kept case', 'kept cases')} in depthchart/cases`] : []),
    ...(turns.repoCount > 0 ? [`${plural(turns.repoCount, 'earlier call', 'earlier calls')} that came with the folder`] : []),
  ].join(' and ');
  const itemsFrom = [
    ...(turns.items > 0 ? ['earlier calls recorded in this folder'] : []),
    ...(turns.keptItems > 0 ? ['kept cases in depthchart/cases'] : []),
    ...(turns.repoItems > 0 ? ['earlier calls that came with the folder'] : []),
  ].join(' and ');
  const items = turns.items + turns.keptItems + turns.repoItems;
  const notes = [
    ...(turnsFrom !== '' ? [`previous_response_id: the conversation was written out from ${turnsFrom}, so the request is not the one recorded, byte for byte`] : []),
    ...(items > 0 ? [`item_reference: ${plural(items, 'item was', 'items were')} filled in from ${itemsFrom}, so the request is not the one recorded, byte for byte`] : []),
    ...(turns.reasoning ? ['reasoning from earlier turns: not sent, as it is kept at the provider for the model that wrote it'] : []),
  ];
  return { ok: true, rec: { ...rec, request: { ...rec.request, body: { ...body, input } } }, fromKept: turns.fromKept, notes };
}
