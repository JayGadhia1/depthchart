import { useEffect, useId, useMemo, useReducer, useRef, useState, type KeyboardEvent } from 'react';
import type { CallSummary, EndpointKind, Estimate, KeySources, PricedModel, TargetProvider } from '../../../src/shared/types';
import { api, ApiError } from '../api';
import { destinationHost, errorText, formatCount, isAgain, plural, providerLabel, runHref, sharedIds, type StarterModel } from '../format';
import {
  againShown,
  callChoices,
  capAdvice,
  DEFAULT_CAP,
  demoKeysLine,
  dialogWords,
  estimateCost,
  estimateNotes,
  estimateRequest,
  estimateTotal,
  flowReducer,
  flowView,
  initialFlow,
  keysToAsk,
  leftOutText,
  MAX_CAP,
  MAX_TARGETS,
  perMillion,
  priceOrigin,
  promptTokens,
  PROVIDERS,
  reasonsOf,
  refusedText,
  replayTitle,
  repositoryChoiceShown,
  runClickCounts,
  selectionKey,
  suggestModels,
  targetErrors,
  targetsOf,
  type PromptTokens,
  type Selection,
  type Suggestion,
  type TargetDraft,
} from '../replay';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { FieldBox, Select, TextInput } from './Field';
import { fieldControl } from './fieldControl';
import { Icon } from './Icon';

type Draft = TargetDraft & { uid: number };
type Upstreams = { openai: string; anthropic: string };

const SOURCE: Record<'env' | 'session', string> = { env: 'from the environment', session: 'set for this session' };

/**
 * Replays a prompt's calls on up to three other models, and on the starter again as a
 * baseline. Nothing is sent to a model until an estimate for exactly the current choices is on
 * screen and Run is pressed: whether Run may be pressed, and with which confirmation code, is
 * decided in ../replay.ts (tested); this dialog only shows it and dispatches to it. Enter in a
 * field asks for the estimate; it never runs.
 */
export function ReplayDialog({
  groupId,
  kind,
  calls,
  upstreams,
  starter = null,
  initial,
  demo = false,
  onClose,
}: {
  groupId: string;
  kind: EndpointKind;
  calls: CallSummary[];
  /** Where OpenAI and Anthropic requests go, from the server's state. */
  upstreams: Upstreams;
  /** The model the prompt's calls were recorded on, offered as a baseline ("again"). */
  starter?: StarterModel | null;
  /** The models to start with, as the next step proposes them. */
  initial?: TargetDraft[];
  /** The demo (AppState.demo): its fake models alone, a made-up key, nothing billed. */
  demo?: boolean;
  onClose: () => void;
}) {
  const nextUid = useRef(1);
  const [drafts, setDrafts] = useState<Draft[]>(() =>
    initial && initial.length > 0
      ? initial.slice(0, MAX_TARGETS).map((t) => ({ ...t, uid: nextUid.current++ }))
      : [{ uid: 0, provider: starter?.provider ?? (kind === 'anthropic.messages' ? 'anthropic' : 'openai'), model: '' }],
  );
  const [again, setAgain] = useState(true);
  /** Also replay the calls the folder came with: unticked at first, as the server leaves them out unless asked. */
  const [includeRepo, setIncludeRepo] = useState(false);
  const [callChoice, setCallChoice] = useState('all');
  const [cap, setCap] = useState<number | null>(null);
  const [keys, setKeys] = useState<KeySources | null>(null);
  const [keysError, setKeysError] = useState('');
  const [models, setModels] = useState<PricedModel[] | null>(null);
  const [checked, setChecked] = useState(false);
  const [flow, dispatch] = useReducer(flowReducer, initialFlow);
  const tickets = useRef(0);
  /** When the estimate on screen arrived: Run ignores clicks for a moment after (runClickCounts). */
  const arrivedAt = useRef(0);
  /** Each row's model field, to give the focus to a row just added. */
  const fields = useRef(new Map<number, HTMLInputElement>());
  const [focusRow, setFocusRow] = useState<number | null>(null);

  const loadKeys = () =>
    api.keys().then(
      (status) => (setKeys(status), setKeysError('')),
      (err) => setKeysError(errorText(err)),
    );
  useEffect(() => {
    void loadKeys();
    // the picker's prices; without them the field is a plain text field, as before
    api.models().then(
      (list) => setModels(list.models),
      () => setModels([]),
    );
  }, []);

  useEffect(() => {
    if (focusRow === null) return;
    fields.current.get(focusRow)?.focus();
    setFocusRow(null);
  }, [focusRow]);

  const tokens = useMemo(() => promptTokens(calls, starter), [calls, starter]);
  const offerAgain = againShown(drafts, starter);
  const selection: Selection = {
    targets: targetsOf(drafts, starter, again),
    calls: callChoice === 'all' ? 'all' : Number(callChoice),
    cap,
    includeRepository: includeRepo,
  };
  const key = selectionKey(selection);
  const errors = targetErrors(drafts);
  const { current, stale, estimating, ready, blockers, canEstimate, canRaiseCap, confirm } = flowView(flow, key, keys);

  useEffect(() => {
    if (current) arrivedAt.current = Date.now();
  }, [current]);

  const update = (uid: number, change: Partial<TargetDraft>) => setDrafts((list) => list.map((d) => (d.uid === uid ? { ...d, ...change } : d)));

  const estimate = async (capForRun: number | null = cap, include: boolean = includeRepo) => {
    setChecked(true);
    if (errors.some(Boolean) || !canEstimate) return;
    const request = estimateRequest(groupId, calls, { ...selection, cap: capForRun, includeRepository: include });
    const ticket = ++tickets.current;
    dispatch({ type: 'estimate-sent', ticket });
    try {
      const result = await api.estimate(request.body);
      dispatch({ type: 'estimate-received', ticket, estimated: { key: request.key, estimate: result, cap: capForRun } });
    } catch (err) {
      dispatch({ type: 'estimate-failed', ticket, error: errorText(err) });
    }
  };
  // Enter in a field: an estimate for the choices on screen, and never a run
  const submit = () => {
    if (!current) void estimate();
  };

  const raiseCap = (to: number) => {
    if (!canRaiseCap) return;
    setCap(to);
    void estimate(to);
  };
  // the estimate left calls out because the folder came with them: tick the choice, and estimate again
  const includeLeftOut = () => {
    if (!canRaiseCap) return;
    setIncludeRepo(true);
    void estimate(cap, true);
  };

  const run = async () => {
    // null unless an estimate for exactly these choices is on screen and nothing stands in the way
    if (confirm === null) return;
    dispatch({ type: 'start-sent' });
    try {
      const file = await api.startRun(confirm);
      window.location.hash = runHref(file.id);
    } catch (err) {
      dispatch({ type: 'start-refused', error: refusedText(err instanceof ApiError ? err.status : 0, errorText(err)) });
    }
  };
  const addRow = () => {
    const uid = nextUid.current++;
    setDrafts((list) => [...list, { uid, provider: list[list.length - 1].provider, model: '' }]);
    setFocusRow(uid);
  };
  const error = flow.error || keysError;

  const targets = selection.targets;
  const chosenProviders = PROVIDERS.filter((p) => targets.some((d) => d.provider === p));
  // if the key status could not be read, the estimate still says which keys are missing
  const asked = keys ? keysToAsk(targets, keys) : (current?.estimate.missingKeys ?? []);
  const sources = keys ? chosenProviders.filter((p) => keys[p] !== null) : [];
  // a key the estimate on screen waits for: the reason sits beside its field too
  const waitingFor = new Set(current && !estimating ? current.estimate.missingKeys : []);
  const words = dialogWords(demo);

  return (
    <Dialog title={replayTitle(calls.length, selection.calls)} sub={words.sub} onClose={onClose}>
      <div className="rows">
        {drafts.map((draft, index) => (
          <TargetRow
            key={draft.uid}
            index={index}
            provider={draft.provider}
            model={draft.model}
            problem={checked ? errors[index] : undefined}
            removable={drafts.length > 1}
            models={models}
            tokens={tokens}
            starter={starter}
            listedOnly={demo}
            inputRef={(element) => {
              if (element) fields.current.set(draft.uid, element);
              else fields.current.delete(draft.uid);
            }}
            onChange={(change) => update(draft.uid, change)}
            onRemove={() => setDrafts((list) => list.filter((d) => d.uid !== draft.uid))}
            onEnter={submit}
          />
        ))}
        {drafts.length < MAX_TARGETS && (
          <Button variant="quiet" onClick={addRow}>
            <Icon name="plus" />
            Add a model
          </Button>
        )}
        {offerAgain && starter && (
          <label className="check">
            <input type="checkbox" checked={again} onChange={(e) => setAgain(e.target.checked)} />
            <span>
              Also replay on <span className="mono">{starter.model}</span>
            </span>
            <span className="t3">the starter, as a baseline</span>
          </label>
        )}
        {repositoryChoiceShown(calls, flow.estimated?.estimate ?? null, includeRepo) && (
          <label className="check">
            <input type="checkbox" checked={includeRepo} onChange={(e) => setIncludeRepo(e.target.checked)} />
            <span>Include the calls that came with the folder</span>
            <span className="t3">not recorded on this machine</span>
          </label>
        )}
        <FieldBox>
          <Select aria-label="Calls to replay" value={callChoice} onChange={(e) => setCallChoice(e.target.value)}>
            {callChoices(calls.length).map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </Select>
          <span className="t3 cap">
            {cap === null ? `at most ${formatCount(DEFAULT_CAP)} requests per run, retries included` : `at most ${formatCount(cap)} requests for this run, retries included`}
          </span>
        </FieldBox>
        {sources.length > 0 &&
          (demo ? (
            <p className="t3 keys">{demoKeysLine(destinationHost(sources[0], upstreams))}</p>
          ) : (
            <p className="t3 keys">{sources.map((p) => `${providerLabel(p)} key ${SOURCE[keys![p]!]}, sent to ${destinationHost(p, upstreams)}.`).join(' ')}</p>
          ))}
        {asked.map((provider) => (
          <KeyField key={provider} provider={provider} host={destinationHost(provider, upstreams)} blocking={waitingFor.has(provider)} onSaved={loadKeys} />
        ))}
      </div>

      {current && <EstimateTable estimate={current.estimate} upstreams={upstreams} starter={starter} />}
      {current && (
        <EstimateNotes
          estimate={current.estimate}
          cap={current.cap}
          canRaiseCap={canRaiseCap}
          onRaiseCap={raiseCap}
          onIncludeRepository={includeLeftOut}
          starter={starter}
        />
      )}
      {estimating && (
        <p className="line" role="status">
          Counting what the run would send…
        </p>
      )}
      {error && (
        <p className="line err" role="alert">
          {error}
        </p>
      )}
      {(current || stale) && !estimating && blockers.length > 0 && (
        <div className="blockers">
          {blockers.map((blocker) => (
            <p key={blocker} className="line">
              {blocker}
            </p>
          ))}
        </div>
      )}

      <div className="foot">
        <span className="note">{words.foot}</span>
        {/* never given the focus when the focused control goes: a second Enter would close the dialog */}
        <Button variant="quiet" data-avoid-focus onClick={onClose}>
          Cancel
        </Button>
        {/* Two buttons, not one that changes: a click meant for one never lands on the other.
            Each is aria-disabled while it waits, not disabled, so it keeps the focus; its click
            is then ignored (estimate() and run() check again). Run takes the focus from Estimate. */}
        {current ? (
          <Button
            key="run"
            variant="primary"
            aria-disabled={!ready}
            onClick={(event) => {
              if (ready && runClickCounts(arrivedAt.current, Date.now(), event.detail)) void run();
            }}
          >
            {flow.starting ? 'Starting…' : `Run ${plural(current.estimate.requests, 'request')}`}
          </Button>
        ) : (
          <Button key="estimate" variant="primary" aria-disabled={!canEstimate} onClick={() => void estimate()}>
            {estimating ? 'Estimating…' : 'Estimate'}
          </Button>
        )}
      </div>
    </Dialog>
  );
}

/** One choice of the picker: a priced model, or what was typed, as it is. */
type Option = { kind: 'model'; item: Suggestion } | { kind: 'typed'; text: string };

/** A model id with the part that was typed set in bold; both are only ever text. */
function Matched({ model, query }: { model: string; query: string }) {
  const at = query === '' ? -1 : model.toLowerCase().indexOf(query.toLowerCase());
  if (at === -1) return <>{model}</>;
  return (
    <>
      {model.slice(0, at)}
      <b>{model.slice(at, at + query.length)}</b>
      {model.slice(at + query.length)}
    </>
  );
}

/**
 * One model to replay on: its provider and its id in one frame, with its error, if any, read out
 * with the id. The id is a combobox: as you type, it suggests the models with a price (grouped by
 * provider, each with its price per million tokens and this prompt's calls against the starter);
 * what you typed stays a choice. Arrows move, Enter picks, Escape closes the list before the
 * dialog. Picking sets the provider and the id; a known model shows its price in the frame.
 */
export function TargetRow({
  index,
  provider,
  model,
  problem,
  removable,
  models = null,
  tokens = null,
  starter = null,
  listedOnly = false,
  inputRef,
  onChange,
  onRemove,
  onEnter,
}: {
  index: number;
  provider: TargetProvider;
  model: string;
  problem: string | undefined;
  removable: boolean;
  /** The priced models; null while they load, or when they could not be read: then it is a plain field. */
  models?: PricedModel[] | null;
  tokens?: PromptTokens | null;
  starter?: StarterModel | null;
  /** The demo: the list offers its models alone, never what was typed. */
  listedOnly?: boolean;
  inputRef?: (element: HTMLInputElement | null) => void;
  onChange: (change: Partial<TargetDraft>) => void;
  onRemove: () => void;
  /** Enter, with no list open. */
  onEnter?: () => void;
}) {
  const id = useId();
  const listId = `${id}-list`;
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const found = useMemo(
    () => (models && models.length > 0 ? suggestModels(model, models, tokens, starter, { listedOnly }) : null),
    [model, models, tokens, starter, listedOnly],
  );
  const options: Option[] = found
    ? [...found.groups.flatMap((g) => g.items.map((item): Option => ({ kind: 'model', item }))), ...(found.asTyped !== null ? [{ kind: 'typed', text: found.asTyped } as Option] : [])]
    : [];
  const showing = open && found !== null && (options.length > 0 || found.unpriced.length > 0);
  const at = Math.min(active, Math.max(0, options.length - 1));
  const known = models?.find((m) => m.provider === provider && m.model === model.trim());

  const pick = (option: Option) => {
    if (option.kind === 'model') onChange({ provider: option.item.provider, model: option.item.model });
    else onChange({ model: option.text });
    setOpen(false);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!found) return;
      event.preventDefault();
      if (!showing) {
        setOpen(true);
        setActive(0);
        return;
      }
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((at + step + options.length) % Math.max(1, options.length));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (event.repeat) return;
      if (showing && options[at]) pick(options[at]);
      else onEnter?.();
    } else if (event.key === 'Escape' && showing) {
      // the list closes; the dialog stays (it ignores an Escape already handled)
      event.preventDefault();
      setOpen(false);
    } else if (event.key === 'Tab') {
      setOpen(false);
    }
  };
  const optionId = (i: number) => `${id}-opt-${i}`;
  let n = -1;
  const row = (option: Option) => {
    n += 1;
    const i = n;
    const on = i === at;
    const common = {
      id: optionId(i),
      role: 'option' as const,
      'aria-selected': on,
      className: on ? 'sg-r on' : 'sg-r',
      // the field keeps the focus: a pick happens on the press, before the field would lose it
      onMouseDown: (event: { preventDefault: () => void }) => {
        event.preventDefault();
        pick(option);
      },
      onMouseEnter: () => setActive(i),
    };
    if (option.kind === 'typed') {
      return (
        <div key="typed" {...common}>
          <span>
            Use “<span className="mono">{option.text}</span>” as typed
          </span>
          <span className="pr">no price on file</span>
          <span className="dl" />
        </div>
      );
    }
    const { item } = option;
    return (
      <div key={`${item.provider}:${item.model}`} {...common} title={priceOrigin(item.price)}>
        <span className="mono">
          <Matched model={item.model} query={model.trim()} />
        </span>
        <span className="pr">{perMillion(item.price)}</span>
        <span className="dl">
          {item.starter ? (
            <span className="starter">
              <Icon name="star" />
              starter
            </span>
          ) : (
            item.delta && <span className={item.delta.tone}>{item.delta.text}</span>
          )}
        </span>
      </div>
    );
  };

  return (
    <div className="combo">
      <FieldBox invalid={Boolean(problem)}>
        <Select aria-label={`Provider of model ${index + 1}`} value={provider} onChange={(e) => onChange({ provider: e.target.value as TargetProvider })}>
          {PROVIDERS.map((p) => (
            <option key={p} value={p}>
              {providerLabel(p)}
            </option>
          ))}
        </Select>
        <TextInput
          {...fieldControl(id, false, Boolean(problem))}
          ref={inputRef}
          data-autofocus={index === 0 ? true : undefined}
          role={found ? 'combobox' : undefined}
          aria-expanded={found ? showing : undefined}
          aria-controls={found ? listId : undefined}
          aria-autocomplete={found ? 'list' : undefined}
          aria-activedescendant={showing && options.length > 0 ? optionId(at) : undefined}
          aria-label={`Model ${index + 1}, as the provider spells it`}
          placeholder="Model id"
          value={model}
          onChange={(e) => {
            onChange({ model: e.target.value });
            setOpen(true);
            setActive(0);
          }}
          onFocus={() => model === '' && setOpen(true)}
          onMouseDown={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
          autoComplete="off"
          spellCheck={false}
        />
        {known && (
          <span className="price" title={priceOrigin(known)}>
            {perMillion(known)}
          </span>
        )}
        {removable && (
          <Button variant="quiet" icon aria-label={`Remove ${model.trim() || `model ${index + 1}`}`} onClick={onRemove}>
            <Icon name="x" />
          </Button>
        )}
      </FieldBox>
      {found && (
        <div className="sugg" id={listId} role="listbox" aria-label="Models" hidden={!showing}>
          {found.groups.map((group) => (
            <div key={group.provider} role="group" aria-label={providerLabel(group.provider)}>
              <div className="sg-h" role="presentation">
                <b>{providerLabel(group.provider)}</b>
                <span className="pr">per million tokens</span>
                <span className="dl" title={starter ? `This prompt’s calls at list price, against ${starter.model}` : undefined}>
                  {starter && tokens ? 'vs starter' : ''}
                </span>
              </div>
              {group.items.map((item) => row({ kind: 'model', item }))}
            </div>
          ))}
          {found.asTyped !== null && (
            <>
              {found.groups.length > 0 && <div className="sg-sep" role="presentation" />}
              {row({ kind: 'typed', text: found.asTyped })}
            </>
          )}
          {found.unpriced.length > 0 && (
            <>
              <div className="sg-sep" role="presentation" />
              <div className="sg-foot" role="presentation">
                <span>{found.unpriced.map(providerLabel).join(', ')}</span>
                <span className="sp" />
                <span>no prices bundled: type the id</span>
              </div>
            </>
          )}
        </div>
      )}
      {problem && (
        <span className="labelled__error" id={`${id}-error`}>
          {problem}
        </span>
      )}
    </div>
  );
}

/**
 * A key for one provider, with where its requests go beside it. It goes to POST
 * /api/keys only, is never shown again, and the field is emptied once it is saved. There
 * is no form element: a password field in a form that goes away after a save is what a
 * browser takes for a login, and it would offer to keep the key in its password store.
 * The data- attributes ask password managers to stay out. `blocking`: the estimate on screen
 * waits for this key, and the field says so, beside it.
 */
export function KeyField({ provider, host, blocking = false, onSaved }: { provider: TargetProvider; host: string; blocking?: boolean; onSaved: () => void }) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (saving || value === '') return;
    setSaving(true);
    try {
      await api.saveKey(provider, value);
      setValue('');
      setError('');
      onSaved();
    } catch (err) {
      // the focus goes back to the key, whose error is read out with it
      setError(errorText(err));
      input.current?.focus();
    } finally {
      setSaving(false);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    void save();
  };

  return (
    <div>
      <div className="keyrow">
        <FieldBox invalid={Boolean(error)}>
          <TextInput
            {...fieldControl(id, !error, Boolean(error))}
            ref={input}
            type="password"
            aria-label={`${providerLabel(provider)} API key`}
            placeholder={`${providerLabel(provider)} API key`}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={onKeyDown}
            autoComplete="off"
            data-1p-ignore
            data-lpignore="true"
            data-bwignore
            spellCheck={false}
          />
          {/* busy while saving: aria-disabled, so a click there keeps the focus on it (save() ignores it) */}
          <Button variant="quiet" disabled={value === ''} aria-disabled={saving} onClick={() => void save()}>
            {saving ? 'Saving…' : 'Save key'}
          </Button>
        </FieldBox>
        <span className="t3">Sent to {host || 'an unknown address'}</span>
      </div>
      {error ? (
        <span className="labelled__error" id={`${id}-error`} role="alert">
          {error}
        </span>
      ) : (
        <span className={blocking ? 'labelled__hint waits' : 'labelled__hint'} id={`${id}-hint`}>
          {blocking && `Run waits for this key. `}Kept in memory until Depth Chart stops: never on disk, never shown again.
        </span>
      )}
    </div>
  );
}

/** What each model would be sent and cost, where its requests go, and the total. The starter replayed on itself reads "again". */
export function EstimateTable({ estimate, upstreams, starter = null }: { estimate: Estimate; upstreams: Upstreams; starter?: StarterModel | null }) {
  const models = estimate.perTarget.length;
  const each = models === 0 ? 0 : estimate.requests / models;
  const named = sharedIds(null, estimate.perTarget.map((t) => t.target));
  return (
    <table className="est" aria-label="Estimate">
      <tbody>
        {estimate.perTarget.map((t, i) => (
          <tr key={t.target.id}>
            <td className="mono" title={t.target.model}>
              {t.target.model}
              {isAgain(t.target, starter) ? <span className="again">again</span> : named[i] && <span className="t3 prov">{providerLabel(t.target.provider)}</span>}
            </td>
            <td className="wide t3">to {destinationHost(t.target.provider, upstreams)}</td>
            <td className="r num">{plural(each, 'request')}</td>
            <td className={t.costUsd === null ? 'r t3' : 'r num'}>{estimateCost(t)}</td>
          </tr>
        ))}
        <tr className="total">
          <td colSpan={2}>Estimate</td>
          <td className="r num">{plural(estimate.requests, 'request')}</td>
          <td className="r num">{estimateTotal(estimate)}</td>
        </tr>
      </tbody>
    </table>
  );
}

/**
 * Under the estimate: the worst case and what must not be missed, in sight (estimateNotes), then
 * calls left out because the folder came with them (with the way to include them), calls that
 * cannot be replayed and a run over the cap; the rest of the fine print folded under "How this
 * is estimated", closed at first, worded as it always was.
 */
export function EstimateNotes({
  estimate,
  cap,
  canRaiseCap,
  onRaiseCap,
  onIncludeRepository = () => undefined,
  starter = null,
}: {
  estimate: Estimate;
  cap: number | null;
  canRaiseCap: boolean;
  onRaiseCap: (to: number) => void;
  /** Ticks "Include the calls that came with the folder" and estimates again. */
  onIncludeRepository?: () => void;
  starter?: StarterModel | null;
}) {
  // those left out only because the folder came with them are said apart, with how to include them
  const cannot = estimate.cannotReplay.filter((call) => call.fromRepository !== true);
  const leftOut = leftOutText(estimate);
  const skipped = cannot.length;
  const advice = capAdvice(estimate, cap);
  const { shown, folded } = estimateNotes(estimate, starter);
  return (
    <div className="est-notes">
      {shown.map((note) =>
        note.startsWith('Up to ') ? (
          <p key={note} className="worst">
            {note}
          </p>
        ) : (
          <p key={note} className="line t3">
            {note}
          </p>
        ),
      )}
      {leftOut && (
        <p className="line">
          {leftOut}
          <Button aria-disabled={!canRaiseCap} onClick={onIncludeRepository}>
            {estimate.cannotReplay.filter((call) => call.fromRepository === true).length === 1 ? 'Include it' : 'Include them'}
          </Button>
        </p>
      )}
      {skipped > 0 && (
        <p className="line">
          {plural(skipped, 'call')} cannot be replayed and will not be sent:{' '}
          {reasonsOf(cannot)
            .map((r) => `${plural(r.count, 'call')}, ${r.reason}`)
            .join('; ')}
          .
        </p>
      )}
      {advice && (
        <p className="line">
          This run would send {formatCount(estimate.requests)} requests, more than the cap of {formatCount(advice.cap)}.
          {advice.raiseTo !== null ? (
            <Button aria-disabled={!canRaiseCap} onClick={() => onRaiseCap(advice.raiseTo!)}>
              Raise the cap to {formatCount(advice.raiseTo)}
            </Button>
          ) : (
            ` That is more than ${formatCount(MAX_CAP)}, the most one run may send. Choose fewer calls or fewer models.`
          )}
        </p>
      )}
      {folded.length > 0 && (
        <details className="how">
          <summary>
            <Icon name="chevr" />
            How this is estimated
          </summary>
          {folded.map((note) => (
            <p key={note}>{note}</p>
          ))}
        </details>
      )}
    </div>
  );
}
