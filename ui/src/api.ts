import type {
  AppState,
  BoardRow,
  CallSummary,
  CompareInfo,
  CompareMode,
  Estimate,
  GroupSummary,
  KeySources,
  ListedRun,
  PricedModel,
  Recording,
  RunFile,
  RunView,
  ServerEvent,
  StatusInfo,
  TargetProvider,
} from '../../src/shared/types';
import { messageForStatus, RESTARTED, STOPPED } from './format';

// The server writes the session token into the page; every API request sends it back.
// Read when first needed rather than when this file loads, so the components that import
// this file can be drawn outside a page (test/ui-render.test.ts).
let token: string | undefined;
const sessionToken = () => (token ??= document.querySelector('meta[name="depthchart-token"]')?.getAttribute('content') ?? '');

export interface CallDetail {
  recording: Recording;
  groupId: string;
  kept: boolean;
  /** It came with the folder and was not recorded on this machine: it cannot be kept as a test case. */
  fromRepository: boolean;
}

/** GET /api/trust: how many recordings this machine did not seal, and why they cannot be trusted, if they cannot. */
export interface TrustOffer {
  recordings: number;
  refused: string | null;
}

/** A request the server answered with an error. `status` lets a page tell "gone" (404) from other failures. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export const isNotFound = (err: unknown) => err instanceof ApiError && err.status === 404;

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: { 'x-depthchart-token': sessionToken(), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    // the browser's own words ("Failed to fetch") say nothing of why: nothing answers, so it has stopped
    throw new ApiError(STOPPED, 0);
  }
  if (!res.ok) {
    let serverMessage: string | undefined;
    try {
      const parsed = await res.json();
      if (typeof parsed?.error === 'string') serverMessage = parsed.error;
    } catch {
      // keep the generic message
    }
    throw new ApiError(messageForStatus(res.status, serverMessage), res.status);
  }
  return res.json() as Promise<T>;
}

const enc = encodeURIComponent;

export const api = {
  state: () => request<AppState>('GET', '/api/state'),
  groups: () => request<GroupSummary[]>('GET', '/api/groups'),
  /** One prompt; for one merged into another, that other one, with `mergedInto`. */
  group: (id: string) => request<GroupSummary>('GET', `/api/groups/${enc(id)}`),
  calls: (groupId: string) => request<CallSummary[]>('GET', `/api/groups/${enc(groupId)}/calls`),
  call: (id: string) => request<CallDetail>('GET', `/api/calls/${enc(id)}`),
  setRecording: (on: boolean) => request<AppState>('POST', '/api/recording', { on }),
  rename: (groupId: string, name: string) => request<GroupSummary>('PATCH', `/api/groups/${enc(groupId)}`, { name }),
  keep: (id: string) => request<{ ok: true }>('POST', `/api/calls/${enc(id)}/keep`),
  deleteGroupCalls: (groupId: string) => request<{ deleted: number }>('DELETE', `/api/groups/${enc(groupId)}/calls`),

  keys: () => request<KeySources>('GET', '/api/keys'),
  /** The one request that carries an API key: in its body, to this server only, which holds it in memory. */
  saveKey: (provider: TargetProvider, key: string) => request<{ ok: true }>('POST', '/api/keys', { provider, key }),
  estimate: (body: { groupId: string; callIds: string[]; targets: Array<{ provider: TargetProvider; model: string }>; cap?: number; includeRepository?: boolean }) =>
    request<Estimate>('POST', '/api/runs/estimate', body),
  /** Starts the run an estimate described. The confirmation code is the only way to start one. */
  startRun: (confirm: string) => request<RunFile>('POST', '/api/runs', { confirm }),
  /** Each run, with the prompt that holds its calls now. */
  runs: () => request<ListedRun[]>('GET', '/api/runs'),
  /** Each prompt with the model it uses and the models it was replayed on, closest answers first. */
  board: () => request<{ rows: BoardRow[] }>('GET', '/api/board'),
  run: (id: string) => request<RunView>('GET', `/api/runs/${enc(id)}`),
  cancelRun: (id: string) => request<{ ok: true }>('POST', `/api/runs/${enc(id)}/cancel`),
  /** What Depth Chart has observed since it started. Reading it sends nothing to any provider. */
  status: () => request<StatusInfo>('GET', '/api/status'),
  /** The recordings the folder came with that this machine did not seal, and whether they may be trusted. */
  trustOffer: () => request<TrustOffer>('GET', '/api/trust'),
  /**
   * Seals them as recorded on this machine. `recordings` is the count the person was shown: the
   * server refuses (409) when it is not the count now, so nothing unseen is trusted.
   */
  trust: (recordings: number) => request<{ sealed: number }>('POST', '/api/trust', { recordings }),
  /** The models with a price, from Depth Chart's table and depthchart/prices.json. Nothing is asked of a provider. */
  models: () => request<{ models: PricedModel[] }>('GET', '/api/models'),
  /** What a prompt's answers are compared on, and what each choice gives, from stored answers. */
  compare: (groupId: string) => request<CompareInfo>('GET', `/api/groups/${enc(groupId)}/compare`),
  /** Sets what a prompt's answers are compared on; null for the usual rule. Nothing is sent to a provider. */
  setCompare: (groupId: string, mode: CompareMode | null) => request<CompareInfo>('PUT', `/api/groups/${enc(groupId)}/compare`, { mode }),
};

/**
 * Live events from the server. Read with fetch rather than EventSource so the
 * token travels in a header, never in a URL. Reconnects after a second.
 */
/**
 * Follows /api/events, reconnecting after a second when the stream drops. `onConnected` hears
 * true once the stream is open, and false when a reconnect fails: nothing answers, so Depth Chart
 * has stopped (or is stopping). A stream that drops and comes straight back says nothing.
 */
export function subscribe(onEvent: (event: ServerEvent) => void, onConnected: (connected: boolean) => void = () => undefined): () => void {
  const controller = new AbortController();
  let stopped = false;

  const run = async () => {
    while (!stopped) {
      try {
        const res = await fetch('/api/events', { headers: { 'x-depthchart-token': sessionToken() }, signal: controller.signal });
        if (res.status === 401) {
          // this tab's token is from an earlier run; retrying cannot help
          onEvent({ type: 'notice', level: 'error', message: RESTARTED });
          return;
        }
        if (!res.ok || !res.body) throw new Error(`events answered ${res.status}`);
        onConnected(true);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let end = buffer.indexOf('\n\n');
          while (end !== -1) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            for (const line of block.split('\n')) {
              if (!line.startsWith('data: ')) continue;
              try {
                onEvent(JSON.parse(line.slice(6)) as ServerEvent);
              } catch {
                // a malformed event is skipped
              }
            }
            end = buffer.indexOf('\n\n');
          }
        }
      } catch {
        // nothing answered, or it is shutting down (503): stopped, until a reconnect says otherwise
        if (!stopped) onConnected(false);
      }
      if (!stopped) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  };
  void run();

  return () => {
    stopped = true;
    controller.abort();
  };
}
