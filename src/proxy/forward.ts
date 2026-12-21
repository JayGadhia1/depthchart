import http, { type ClientRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import {
  requestHeadersForUpstream,
  resolveUpstream,
  responseHeadersForClient,
  type Route,
} from './upstream.js';

/** One request through the proxy, as the recorder sees it. */
export interface Exchange {
  route: Route;
  method: string;
  /** Path and query after the route prefix. */
  path: string;
  /** As received, including x-depthchart-prompt and credentials. Never stored as is. */
  requestHeaders: IncomingHttpHeaders;
  requestBody: Buffer;
  status: number;
  responseHeaders: IncomingHttpHeaders;
  /** Raw bytes as received from upstream, possibly incomplete after a client disconnect; null when over the capture cap. */
  responseBody: Buffer | null;
  /** The capture cap: an answer larger than this is passed on to the app, and not recorded. */
  maxCaptureBytes: number;
  /** Milliseconds since the epoch. */
  startedAt: number;
  firstByteAt: number | null;
  endedAt: number;
  outcome: 'complete' | 'client-aborted' | 'upstream-error';
}

export interface ForwardOptions {
  maxCaptureBytes: number;
  onExchange(e: Exchange): void;
  /**
   * Asked once the whole request is in, before anything is sent: an answer to give the app in
   * place of the provider's. Such a call is neither sent nor recorded. The demo's, for an app
   * pointed at it by mistake.
   */
  refuse?(request: { headers: IncomingHttpHeaders; body: Buffer }): { status: number; body: unknown } | null;
}

// node:http, not fetch: fetch decompresses bodies, and the app must receive
// exactly the bytes the provider sent.
const httpAgent = new http.Agent({ keepAlive: true });
const httpsAgent = new https.Agent({ keepAlive: true });

/**
 * Forwards one request upstream and pipes the response back as it arrives,
 * keeping a copy for the recorder. Throws UpstreamEscapeError, before doing
 * anything, when the path would leave the upstream.
 */
export function forward(
  req: IncomingMessage,
  res: ServerResponse,
  target: { route: Route; rest: string; search: string },
  opts: ForwardOptions,
): void {
  const url = resolveUpstream(target.route, target.rest, target.search);
  const startedAt = Date.now();
  const method = req.method ?? 'GET';

  let requestBody: Buffer = Buffer.alloc(0);
  let status = 0;
  let responseHeaders: IncomingHttpHeaders = {};
  let captured: Buffer[] | null = [];
  let capturedBytes = 0;
  let firstByteAt: number | null = null;
  let upstreamRequest: ClientRequest | null = null;
  let done = false;

  // The outcome is decided once; later socket events are ignored.
  const finish = (outcome: Exchange['outcome']) => {
    if (done) return;
    done = true;
    const exchange: Exchange = {
      route: target.route,
      method,
      path: target.rest + target.search,
      requestHeaders: req.headers,
      requestBody,
      status,
      responseHeaders,
      // On a client disconnect this is what had arrived so far; the recorder judges whether it is whole.
      responseBody: outcome !== 'upstream-error' && captured ? Buffer.concat(captured) : null,
      maxCaptureBytes: opts.maxCaptureBytes,
      startedAt,
      firstByteAt,
      endedAt: Date.now(),
      outcome,
    };
    captured = null;
    setImmediate(() => {
      try {
        opts.onExchange(exchange);
      } catch {
        // Recording must never affect the app's request.
      }
    });
  };

  /** Answers the app with Depth Chart's own 502, or drops the connection if a response has already started. */
  const fail = (kind: 'unreachable' | 'invalid-response', message: string) => {
    status = 502;
    if (!res.headersSent) {
      const body = JSON.stringify({ error: { type: `depthchart_upstream_${kind.replace('-', '_')}`, message } });
      res.writeHead(502, {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
        'x-depthchart-error': `upstream-${kind}`,
      });
      res.end(body);
    } else {
      res.destroy();
    }
    finish('upstream-error');
  };

  const send = () => {
    const headers = requestHeadersForUpstream(req.headers, url);
    if (requestBody.length > 0 || !['GET', 'HEAD'].includes(method)) {
      headers['content-length'] = String(requestBody.length);
    } else {
      delete headers['content-length'];
    }

    const client = url.protocol === 'https:' ? https : http;
    const upstream = client.request(url, {
      method,
      headers,
      agent: url.protocol === 'https:' ? httpsAgent : httpAgent,
    });
    upstreamRequest = upstream;

    upstream.on('response', (upstreamResponse) => {
      status = upstreamResponse.statusCode ?? 0;
      responseHeaders = upstreamResponse.headers;
      // Relay the status line and headers as they came, reason phrase included. If
      // Node refuses to write them (a status below 100, say), fail this one call:
      // an exception here would otherwise take the whole process down.
      try {
        res.writeHead(status, upstreamResponse.statusMessage, responseHeadersForClient(upstreamResponse.headers));
        // Send the status line and headers now, so a slow stream still starts.
        res.flushHeaders();
      } catch (err) {
        responseHeaders = {};
        upstreamResponse.destroy();
        fail('invalid-response', `${url.origin} sent a response Depth Chart could not relay: ${(err as Error).message}`);
        return;
      }

      upstreamResponse.on('data', (chunk: Buffer) => {
        firstByteAt ??= Date.now();
        if (captured) {
          capturedBytes += chunk.length;
          if (capturedBytes > opts.maxCaptureBytes) captured = null;
          else captured.push(chunk);
        }
        if (!res.write(chunk)) {
          upstreamResponse.pause();
          res.once('drain', () => upstreamResponse.resume());
        }
      });
      upstreamResponse.on('end', () => {
        firstByteAt ??= Date.now();
        res.end();
        finish('complete');
      });
      const broken = () => {
        if (done) return;
        res.destroy();
        finish('upstream-error');
      };
      upstreamResponse.on('error', broken);
      upstreamResponse.on('close', () => {
        if (!upstreamResponse.complete) broken();
      });
    });

    // No retry here, ever. A reset on a kept-alive connection can mean the
    // provider already has the request, and sending it again could bill the
    // call twice. The app sees the failure, as it would calling directly, and
    // its SDK decides whether to try again.
    upstream.on('error', (err: NodeJS.ErrnoException) => {
      if (done) return;
      fail('unreachable', `Depth Chart could not reach ${url.origin}: ${err.code ?? err.message}`);
    });

    upstream.end(requestBody);
  };

  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    requestBody = Buffer.concat(chunks);
    if (done) return;
    const refused = opts.refuse?.({ headers: req.headers, body: requestBody }) ?? null;
    if (refused) {
      // answered here: nothing sent, and no exchange to record
      done = true;
      const body = Buffer.from(JSON.stringify(refused.body), 'utf8');
      res.writeHead(refused.status, { 'content-type': 'application/json', 'content-length': String(body.length) });
      res.end(body);
      return;
    }
    send();
  });
  req.on('error', () => {
    // The 'close' handler below settles the outcome.
  });
  res.on('error', () => {
    // Same.
  });

  // The app went away before the response finished.
  res.on('close', () => {
    if (done || res.writableFinished) return;
    upstreamRequest?.destroy();
    finish('client-aborted');
  });
}
