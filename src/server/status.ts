import type { Exchange } from '../proxy/forward.js';
import type { Route } from '../proxy/upstream.js';
import { safeUpstream } from '../record/redact.js';
import type { StatusInfo } from '../shared/types.js';

const MAX_NOTICES = 20;

type Upstream = StatusInfo['upstreams'][number];

export interface StatusDeps {
  routes: Route[];
  version: string;
  startedAt: Date;
  dir: string;
  /** Known once the server listens. */
  address(): { port: number; url: string };
  recording(): boolean;
  keys(): StatusInfo['keys'];
  storage(): Promise<StatusInfo['storage']>;
  now?: () => Date;
}

export interface Status {
  /** Counts one call the proxy forwarded. Reads its route, outcome, status and times: never a header or a body. */
  forwarded(e: Exchange): void;
  /** Remembers a notice with the time it was raised. */
  noticed(notice: { level: 'error' | 'info'; message: string }): void;
  /** What it counted; GET /api/status adds `keyProblem`, which the sealer knows. */
  report(): Promise<Omit<StatusInfo, 'keyProblem'>>;
}

/** Short, and made only from what Depth Chart saw: a provider's error body can quote the app's key back. */
function errorText(e: Exchange): string {
  const origin = e.route.upstream.origin;
  if (e.outcome !== 'upstream-error') return `${origin} answered ${e.status}`;
  const neverAnswered = e.firstByteAt === null && Object.keys(e.responseHeaders).length === 0;
  return neverAnswered ? `could not reach ${origin}` : `the connection to ${origin} broke mid-response`;
}

export function createStatus(deps: StatusDeps): Status {
  const now = deps.now ?? (() => new Date());
  const upstreams = new Map<Route['provider'], Upstream>(
    deps.routes.map((route) => [
      route.provider,
      { provider: route.provider, url: safeUpstream(route.upstream), calls: 0, errors: 0, lastCallAt: null, lastStatus: null, lastError: null, lastErrorAt: null },
    ]),
  );
  /** Newest first. */
  const notices: StatusInfo['notices'] = [];

  return {
    forwarded(e) {
      const upstream = upstreams.get(e.route.provider);
      if (!upstream) return;
      const failed = e.outcome === 'upstream-error' || e.status >= 500;
      upstream.calls += 1;
      if (failed) upstream.errors += 1;
      upstream.lastCallAt = new Date(e.endedAt).toISOString();
      // 0 when the app hung up before any answer came
      upstream.lastStatus = e.status > 0 ? e.status : null;
      // kept until a newer error, so a count of errors always has its last one beside it
      if (failed) {
        upstream.lastError = errorText(e);
        upstream.lastErrorAt = upstream.lastCallAt;
      }
    },

    noticed({ level, message }) {
      notices.unshift({ at: now().toISOString(), level, message });
      if (notices.length > MAX_NOTICES) notices.length = MAX_NOTICES;
    },

    async report() {
      const { port, url } = deps.address();
      return {
        version: deps.version,
        node: process.version,
        platform: process.platform,
        startedAt: deps.startedAt.toISOString(),
        uptimeSeconds: Math.max(0, Math.floor((now().getTime() - deps.startedAt.getTime()) / 1000)),
        recording: deps.recording(),
        dir: deps.dir,
        port,
        url,
        upstreams: [...upstreams.values()].map((upstream) => ({ ...upstream })),
        keys: deps.keys(),
        storage: await deps.storage(),
        notices: notices.map((notice) => ({ ...notice })),
      };
    },
  };
}
