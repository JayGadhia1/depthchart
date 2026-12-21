import { useEffect, useId, useReducer, useRef, useState, type KeyboardEvent } from 'react';
import type { CallSummary, EndpointKind, Estimate, KeySources, TargetProvider } from '../../../src/shared/types';
import { api, ApiError } from '../api';
import { destinationHost, errorText, formatCount, plural, providerLabel, runHref, sharedIds } from '../format';
import {
  callChoices,
  capAdvice,
  DEFAULT_CAP,
  estimateCost,
  estimateNotes,
  estimateRequest,
  estimateTotal,
  flowReducer,
  flowView,
  initialFlow,
  keysToAsk,
  MAX_CAP,
  MAX_TARGETS,
  PROVIDERS,
  reasonsOf,
  refusedText,
  replayTitle,
  runClickCounts,
  selectionKey,
  targetErrors,
  type Selection,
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
 * Replays a prompt's calls on up to three other models. Nothing is sent to a model
 * until an estimate for exactly the current choices is on screen and Run is pressed:
 * whether Run may be pressed, and with which confirmation code, is decided in
 * ../replay.ts (tested); this dialog only shows it and dispatches to it.
 */
export function ReplayDialog({
  groupId,
  kind,
  calls,
  upstreams,
  onClose,
}: {
  groupId: string;
  kind: EndpointKind;
  calls: CallSummary[];
  /** Where OpenAI and Anthropic requests go, from the server's state. */
  upstreams: Upstreams;
  onClose: () => void;
}) {
  const nextUid = useRef(1);
  const [drafts, setDrafts] = useState<Draft[]>(() => [{ uid: 0, provider: kind === 'anthropic.messages' ? 'anthropic' : 'openai', model: '' }]);
  const [callChoice, setCallChoice] = useState('all');
  const [cap, setCap] = useState<number | null>(null);
  const [keys, setKeys] = useState<KeySources | null>(null);
  const [keysError, setKeysError] = useState('');
  const [checked, setChecked] = useState(false);
  const [flow, dispatch] = useReducer(flowReducer, initialFlow);
  const tickets = useRef(0);
  /** When the estimate on screen arrived: Run ignores clicks for a moment after (runClickCounts). */
  const arrivedAt = useRef(0);

  const loadKeys = () =>
    api.keys().then(
      (status) => (setKeys(status), setKeysError('')),
      (err) => setKeysError(errorText(err)),
    );
  useEffect(() => {
    void loadKeys();
  }, []);

  const selection: Selection = { targets: drafts, calls: callChoice === 'all' ? 'all' : Number(callChoice), cap };
  const key = selectionKey(selection);
  const errors = targetErrors(drafts);
  const { current, stale, estimating, ready, blockers, canEstimate, canRaiseCap, confirm } = flowView(flow, key, keys);

  useEffect(() => {
    if (current) arrivedAt.current = Date.now();
  }, [current]);

  const update = (uid: number, change: Partial<TargetDraft>) => setDrafts((list) => list.map((d) => (d.uid === uid ? { ...d, ...change } : d)));

  const estimate = async (capForRun: number | null = cap) => {
    setChecked(true);
    if (errors.some(Boolean) || !canEstimate) return;
    const request = estimateRequest(groupId, calls, { ...selection, cap: capForRun });
    const ticket = ++tickets.current;
    dispatch({ type: 'estimate-sent', ticket });
    try {
      const result = await api.estimate(request.body);
      dispatch({ type: 'estimate-received', ticket, estimated: { key: request.key, estimate: result, cap: capForRun } });
    } catch (err) {
      dispatch({ type: 'estimate-failed', ticket, error: errorText(err) });
    }
  };

  const raiseCap = (to: number) => {
    if (!canRaiseCap) return;
    setCap(to);
    void estimate(to);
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
  const error = flow.error || keysError;

  const chosenProviders = PROVIDERS.filter((p) => drafts.some((d) => d.provider === p));
  // if the key status could not be read, the estimate still says which keys are missing
  const asked = keys ? keysToAsk(drafts, keys) : (current?.estimate.missingKeys ?? []);
  const sources = keys ? chosenProviders.filter((p) => keys[p] !== null) : [];

  return (
    <Dialog title={replayTitle(calls.length, selection.calls)} sub="Each call is sent again to the models below, with your own keys." onClose={onClose}>
      <div className="rows">
        {drafts.map((draft, index) => (
          <TargetRow
            key={draft.uid}
            index={index}
            provider={draft.provider}
            model={draft.model}
            problem={checked ? errors[index] : undefined}
            removable={drafts.length > 1}
            onChange={(change) => update(draft.uid, change)}
            onRemove={() => setDrafts((list) => list.filter((d) => d.uid !== draft.uid))}
          />
        ))}
        {drafts.length < MAX_TARGETS && (
          <Button variant="quiet" onClick={() => setDrafts((list) => [...list, { uid: nextUid.current++, provider: list[list.length - 1].provider, model: '' }])}>
            <Icon name="plus" />
            Add a model
          </Button>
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
        {sources.length > 0 && (
          <p className="t3 keys">{sources.map((p) => `${providerLabel(p)} key ${SOURCE[keys![p]!]}, sent to ${destinationHost(p, upstreams)}.`).join(' ')}</p>
        )}
        {asked.map((provider) => (
          <KeyField key={provider} provider={provider} host={destinationHost(provider, upstreams)} onSaved={loadKeys} />
        ))}
      </div>

      {current && <EstimateTable estimate={current.estimate} upstreams={upstreams} />}
      {current && <EstimateNotes estimate={current.estimate} cap={current.cap} canRaiseCap={canRaiseCap} onRaiseCap={raiseCap} />}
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
        <span className="note">Billed to your provider accounts. Nothing is sent until you press Run.</span>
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

/** One model to replay on: its provider and its id in one frame, with its error, if any, read out with the id. */
export function TargetRow({
  index,
  provider,
  model,
  problem,
  removable,
  onChange,
  onRemove,
}: {
  index: number;
  provider: TargetProvider;
  model: string;
  problem: string | undefined;
  removable: boolean;
  onChange: (change: Partial<TargetDraft>) => void;
  onRemove: () => void;
}) {
  const id = useId();
  return (
    <div>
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
          data-autofocus={index === 0 ? true : undefined}
          aria-label={`Model ${index + 1}, as the provider spells it`}
          placeholder="Model id"
          value={model}
          onChange={(e) => onChange({ model: e.target.value })}
          autoComplete="off"
          spellCheck={false}
        />
        {removable && (
          <Button variant="quiet" icon aria-label={`Remove ${model.trim() || `model ${index + 1}`}`} onClick={onRemove}>
            <Icon name="x" />
          </Button>
        )}
      </FieldBox>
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
 * The data- attributes ask password managers to stay out.
 */
export function KeyField({ provider, host, onSaved }: { provider: TargetProvider; host: string; onSaved: () => void }) {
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
        <span className="labelled__hint" id={`${id}-hint`}>
          Kept in memory until Depth Chart stops: never on disk, never shown again.
        </span>
      )}
    </div>
  );
}

/** What each model would be sent and cost, where its requests go, and the total. */
export function EstimateTable({ estimate, upstreams }: { estimate: Estimate; upstreams: Upstreams }) {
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
              {named[i] && <span className="t3 prov">{providerLabel(t.target.provider)}</span>}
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
 * Under the estimate, a quiet line for each fact that applies (estimateNotes: where the
 * prices came from, the worst case, retries, what ~ means, what was assumed), then calls
 * left out and a run over the cap.
 */
export function EstimateNotes({
  estimate,
  cap,
  canRaiseCap,
  onRaiseCap,
}: {
  estimate: Estimate;
  cap: number | null;
  canRaiseCap: boolean;
  onRaiseCap: (to: number) => void;
}) {
  const skipped = estimate.cannotReplay.length;
  const advice = capAdvice(estimate, cap);
  return (
    <div className="est-notes">
      {estimateNotes(estimate).map((note) => (
        <p key={note} className="line t3">
          {note}
        </p>
      ))}
      {skipped > 0 && (
        <p className="line">
          {plural(skipped, 'call')} cannot be replayed and will not be sent:{' '}
          {reasonsOf(estimate.cannotReplay)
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
    </div>
  );
}
