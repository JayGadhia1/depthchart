import { useEffect, useState, type ReactNode } from 'react';
import type { AppState, StatusInfo, TargetProvider } from '../../../src/shared/types';
import { api, ApiError, type TrustOffer } from '../api';
import { Button } from '../components/Button';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { cx } from '../components/cx';
import { Notice } from '../components/Notice';
import { Prop, Props } from '../components/Props';
import { Table } from '../components/Table';
import { TopBar } from '../components/TopBar';
import { destinationHost, formatBytes, formatCount, formatTime, providerLabel, timeAgo } from '../format';
import { formatUptime, keySource } from '../status';
import { isFromRepositoryNotice, keyLine, sealedText, trustMeaning, trustNotice, trustRefusalText } from '../trust';
import { useStatus } from '../useStatus';

const KEY_PROVIDERS: TargetProvider[] = ['openai', 'anthropic', 'google'];

/**
 * What Depth Chart has seen since it started: the server, where calls go and how they
 * went, where each key comes from (never the key), what is stored, and recent notices.
 * It tests nothing and sends nothing. `changes` refetches it; it also refreshes on its own.
 */
export function Status({ state, changes, now }: { state: AppState | null; changes: string; now: Date }) {
  const { status, error } = useStatus(changes);
  const { offer, reload } = useTrustOffer(changes);
  /** The count the person was shown when they asked to trust: what the request says, and the server checks. */
  const [asking, setAsking] = useState<number | null>(null);
  const [sealed, setSealed] = useState<string | null>(null);
  return (
    <>
      {/* the recordings the folder came with are said in Storage, with Trust them */}
      <TopBar title="Status" hideNotice={isFromRepositoryNotice} />
      {error && <Notice level="error">{error}</Notice>}
      {sealed && (
        <Notice level="info" onDismiss={() => setSealed(null)}>
          {sealed}
        </Notice>
      )}
      <div className="body">
        <div className="pane">
          {status ? (
            <StatusSections status={status} state={state} now={now} trust={offer} onTrust={() => offer && setAsking(offer.recordings)} />
          ) : (
            !error && <p className="status-line">Loading…</p>
          )}
        </div>
      </div>
      {asking !== null && (
        <TrustDialog
          recordings={asking}
          current={offer}
          onTrusted={(count) => {
            setSealed(sealedText(count));
            reload();
          }}
          onRefused={reload}
          onClose={() => setAsking(null)}
        />
      )}
    </>
  );
}

/**
 * GET /api/trust, again whenever `changes` does: once recordings are sealed, the server groups
 * them again and says so, and the count goes. Null until it is read, and when it cannot be.
 */
function useTrustOffer(changes: string): { offer: TrustOffer | null; reload: () => void } {
  const [offer, setOffer] = useState<TrustOffer | null>(null);
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    let current = true;
    api.trustOffer().then(
      (next) => current && setOffer(next),
      // the notice is left out; the rest of the page says what it can
      () => current && setOffer(null),
    );
    return () => {
      current = false;
    };
  }, [changes, asked]);
  return { offer, reload: () => setAsked((n) => n + 1) };
}

/**
 * The recordings the folder came with that this machine did not seal, in one notice with their
 * count: with "Trust them", which asks first, or with why they cannot be trusted. Nothing when
 * there are none. `keyProblem`: the page already says it, so a refusal for it is not said twice.
 */
export function TrustNotice({ offer, keyProblem, onTrust }: { offer: TrustOffer | null; keyProblem: string | null; onTrust: () => void }) {
  if (!offer || offer.recordings === 0) return null;
  const words = trustNotice(offer.recordings);
  return offer.refused !== null ? (
    <Notice level="info" announce={false}>
      {`${words} ${trustRefusalText(offer.refused, keyProblem)}`}
    </Notice>
  ) : (
    <Notice
      level="info"
      announce={false}
      action={
        <Button variant="quiet" onClick={onTrust}>
          {offer.recordings === 1 ? 'Trust it' : 'Trust them'}
        </Button>
      }
    >
      {words}
    </Notice>
  );
}

/**
 * What the trust dialog shows once the server refused (409: the count changed, as when they were
 * trusted from another tab, or trusting is refused now): the count as it is now, read again, and
 * no button to press; the dialog is opened again on the new count.
 */
export function afterRefusal(asked: number, current: TrustOffer | null): { recordings: number; disabled: true } {
  return { recordings: current?.recordings ?? asked, disabled: true };
}

/**
 * Asks before trusting, in the app's own dialog, saying what it means as `depthchart trust` does;
 * then seals the `recordings` it named. The server refuses (and the dialog says why) when that is
 * not the count now: `onRefused` reads the count again, which `current` then gives.
 */
export function TrustDialog({
  recordings,
  current = null,
  onTrusted,
  onRefused = () => undefined,
  onClose,
}: {
  recordings: number;
  current?: TrustOffer | null;
  onTrusted: (sealed: number) => void;
  onRefused?: () => void;
  onClose: () => void;
}) {
  const [refused, setRefused] = useState(false);
  const trust = async () => {
    try {
      const { sealed } = await api.trust(recordings);
      onTrusted(sealed);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setRefused(true);
        onRefused();
      }
      throw err;
    }
  };
  const shown = refused ? afterRefusal(recordings, current) : { recordings, disabled: false };
  return (
    <ConfirmDialog title="Trust recordings" action="Trust" onConfirm={trust} onClose={onClose} disabled={shown.disabled}>
      <TrustQuestion recordings={shown.recordings} />
    </ConfirmDialog>
  );
}

/** What the trust dialog says: how many, and what trusting them means; that nothing is left, once nothing is. */
export function TrustQuestion({ recordings }: { recordings: number }) {
  if (recordings === 0) return <p>Nothing is left to trust: every recording here is sealed as made on this machine.</p>;
  return (
    <>
      <p>{trustNotice(recordings)}</p>
      <p>{trustMeaning(recordings)}</p>
    </>
  );
}

/** One part of the page: a quiet heading, then its rows or facts. */
function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section className="status-section" aria-labelledby={`status-${id}`}>
      <h2 className="status-head" id={`status-${id}`}>
        {title}
      </h2>
      {children}
    </section>
  );
}

/** A time as "2 min ago", with the full date in its title; a dash when there is none. */
function Ago({ at, now, className }: { at: string | null; now: Date; className?: string }) {
  if (at === null) return <span className="t3">–</span>;
  return (
    <span className={className} title={formatTime(at)}>
      {timeAgo(at, now)}
    </span>
  );
}

/**
 * The page's sections, for what the server reported. `trust`: the recordings the folder came with
 * that may be trusted (GET /api/trust), offered in the storage section with `onTrust`.
 */
export function StatusSections({
  status,
  state,
  now,
  trust = null,
  onTrust = () => undefined,
}: {
  status: StatusInfo;
  state: AppState | null;
  now: Date;
  trust?: TrustOffer | null;
  onTrust?: () => void;
}) {
  const { storage } = status;
  // the recordings the folder came with are said once, in Storage, with Trust them; once trusted, not at all
  const notices = status.notices.filter((notice) => !isFromRepositoryNotice(notice.message));
  return (
    <>
      <Section id="server" title="Server">
        <Props>
          <Prop label="Version" className="num">
            {status.version}
          </Prop>
          <Prop label="Running for">
            <span title={`since ${formatTime(status.startedAt)}`}>{formatUptime(status.uptimeSeconds)}</span>
          </Prop>
          <Prop label="Folder" className="mono">
            <span title={status.dir}>{status.dir}</span>
          </Prop>
          <Prop label="Address" className="mono">
            {status.url}
          </Prop>
          <Prop label="Node">
            {status.node} on {status.platform}
          </Prop>
        </Props>
      </Section>

      <Section id="upstreams" title="Where calls go">
        <Table label="Where calls go">
          <thead>
            <tr>
              <th>Provider</th>
              <th>Address</th>
              <th className="r">Calls since start</th>
              <th className="r">Errors since start</th>
              <th className="r">Last call</th>
              <th>Last error</th>
            </tr>
          </thead>
          <tbody>
            {status.upstreams.map((upstream) => (
              <tr key={upstream.provider}>
                <td>{providerLabel(upstream.provider)}</td>
                <td className="mono">{upstream.url}</td>
                <td className="r num">{formatCount(upstream.calls)}</td>
                <td className={cx('r', 'num', upstream.errors > 0 && 'bad')}>{formatCount(upstream.errors)}</td>
                <td className="r t3">
                  <Ago at={upstream.lastCallAt} now={now} />
                </td>
                <td className="wide" title={upstream.lastError ?? undefined}>
                  {upstream.lastError === null ? (
                    <span className="t3">–</span>
                  ) : (
                    <>
                      {upstream.lastError}{' '}
                      {upstream.lastErrorAt !== null && <Ago at={upstream.lastErrorAt} now={now} className="t3" />}
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Section>

      <Section id="keys" title="Keys">
        <Table label="Keys">
          <thead>
            <tr>
              <th>Provider</th>
              <th>Key</th>
              <th className="wide">Replays sent to</th>
            </tr>
          </thead>
          <tbody>
            {KEY_PROVIDERS.map((provider) => (
              <tr key={provider}>
                <td>{providerLabel(provider)}</td>
                <td className={status.keys[provider] === null ? 't3' : undefined}>{keySource(provider, status.keys[provider])}</td>
                <td className="wide mono">{state ? destinationHost(provider, state.upstreams) : ''}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Section>

      <Section id="storage" title="Storage">
        <Props>
          <Prop label="Recordings" className="num">
            {formatCount(storage.recordings)}
          </Prop>
          <Prop label="Kept cases" className="num">
            {formatCount(storage.kept)}
          </Prop>
          <Prop label="Prompts" className="num">
            {formatCount(storage.groups)}
          </Prop>
          <Prop label="Runs" className="num">
            {formatCount(storage.runs)}
          </Prop>
          <Prop label="Size on disk" className="num">
            {formatBytes(storage.bytes)}
          </Prop>
        </Props>
        {/* "Key: for this session only", as `depthchart status` says it, with why */}
        {status.keyProblem && <p className="status-note">{keyLine(status.keyProblem)}</p>}
        <TrustNotice offer={trust} keyProblem={status.keyProblem ?? null} onTrust={onTrust} />
      </Section>

      <Section id="notices" title="Recent notices">
        {notices.length === 0 ? (
          <p className="status-line">None</p>
        ) : (
          <ul className="notices">
            {notices.map((notice, index) => (
              <li key={`${notice.at}-${index}`}>
                <Notice level={notice.level} announce={false}>
                  {notice.message} <span className="t3" title={formatTime(notice.at)}>{timeAgo(notice.at, now)}</span>
                </Notice>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  );
}
