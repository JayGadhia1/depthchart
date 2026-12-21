// A fake OpenAI + Anthropic + Google server. Every test and every automated
// worker talks to this instead of a real provider, so nothing here costs money.
// `depthchart demo` ships it: it listens on 127.0.0.1 only, and there keeps no request.
import { createHash } from 'node:crypto';
import http, { type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { constants as zlibConstants, createGzip, gzipSync } from 'node:zlib';
import { isAllowedHost, isFromBrowser } from '../server/security.js';
import type { EndpointKind } from '../shared/types.js';

/** Google is only ever a replay target, so it is a kind of the fake, not of a recording. */
export type FakeKind = EndpointKind | 'google.generateContent';

export interface FakeProviderOptions {
  /** Re-split the outgoing stream every N bytes. */
  chunkBytes?: number;
  /** Wait this long between stream writes. */
  chunkDelayMs?: number;
  /**
   * Answer each demo model in its own fixed time (demoLatencyMs), so that the demo's speeds
   * compare as real models' would. For the demo only: tests leave it off and stay fast.
   */
  demoLatency?: boolean;
  /** The port to listen on; a free one when left out. */
  port?: number;
  /**
   * Keep each request in `seen`, headers and all, for a test to read: on unless set to false.
   * The demo sets it to false, so the fake holds no key that reaches it.
   */
  remember?: boolean;
  /**
   * The behaviours only tests ask for, by a model's name: fake-hang never answers, fake-leak-key
   * quotes the key back, fake-fail-500 fails, and so on, and any name is answered. Tests set it
   * (test/fakes.ts); the demo never does, and then only the demo's own models are answered.
   */
  testSwitches?: boolean;
  /** The longest request body read; MAX_BODY_BYTES unless replaced (tests). */
  maxBodyBytes?: number;
}

export interface SeenRequest {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export interface FakeProvider {
  url: string;
  openaiBase: string;
  anthropicBase: string;
  /** Ends in /v1beta, like Google's own base URL. */
  googleBase: string;
  seen: SeenRequest[];
  close(): Promise<void>;
}

export interface FakeAnswer {
  text?: string;
  toolCall?: { name: string; arguments: Record<string, unknown> };
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && typeof part === 'object' && typeof part.text === 'string')
    .map((part) => part.text as string)
    .join('\n');
}

function lastUserText(body: any, kind: FakeKind): string {
  if (kind === 'openai.responses') {
    if (typeof body.input === 'string') return body.input;
    const items = Array.isArray(body.input) ? body.input : [];
    return textOf(items.findLast((item: any) => item?.role === 'user')?.content);
  }
  if (kind === 'google.generateContent') {
    const contents = Array.isArray(body.contents) ? body.contents : [];
    return textOf(contents.findLast((content: any) => content?.role === 'user')?.parts);
  }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return textOf(messages.findLast((message: any) => message?.role === 'user')?.content);
}

/** Google declares functions inside tool objects; the other APIs list one tool per entry. */
function toolNames(body: any, kind: FakeKind): string[] {
  if (!Array.isArray(body.tools)) return [];
  if (kind === 'google.generateContent') {
    return body.tools.flatMap((tool: any) =>
      Array.isArray(tool?.functionDeclarations) ? tool.functionDeclarations.map((f: any) => String(f?.name)) : [],
    );
  }
  return body.tools.map((tool: any) => String(tool?.function?.name ?? tool?.name ?? tool?.type ?? 'tool'));
}

function wantsJson(body: any): boolean {
  const type = body.response_format?.type ?? body.text?.format?.type;
  return type === 'json_object' || type === 'json_schema' || body.generationConfig?.responseMimeType === 'application/json';
}

/**
 * The demo's models: `fake-` and then any of these, as in `fake-terse-slow`, so that a
 * replay on them shows a difference with no real model. Only a name that starts with
 * `fake-` is read this way.
 */
export function demoSwitches(model: unknown) {
  const name = String(model);
  const rest = name.startsWith('fake-') ? `${name.slice(4)}-` : '';
  const has = (word: string) => rest.includes(`-${word}-`);
  return {
    terse: has('terse'),
    wordy: has('wordy'),
    jsonBroken: has('json-broken'),
    otherTool: has('other-tool'),
    slow: has('slow'),
    flaky: has('flaky'),
  };
}

/**
 * How long a demo model takes to answer, in milliseconds, when the fake runs with
 * `demoLatency`: fixed, so the demo's figures are the same every time. `fake-small` takes
 * about what the sample app's streamed recordings take; `fake-slow` adds its 300 ms on top.
 * Names that do not start with `fake-` take none.
 */
export function demoLatencyMs(model: unknown): number {
  if (!String(model).startsWith('fake-')) return 0;
  const demo = demoSwitches(model);
  if (demo.wordy) return 900;
  if (demo.otherTool) return 450;
  if (demo.jsonBroken) return 350;
  if (demo.terse) return 250;
  return 400;
}

/** Where the request handler puts the credential for `leak-key-ok` to quote; never a field a real request has. */
const ECHO = '__fakeCredential';

export function fakeAnswer(body: any, kind: FakeKind): FakeAnswer {
  if (typeof body[ECHO] === 'string') return { text: `Fake answer quoting your key: ${body[ECHO]}` };
  const last = lastUserText(body, kind);
  const tools = toolNames(body, kind);
  const demo = demoSwitches(body.model);
  // `ignore-tools`: a model that answers in words even when it was told to call a tool
  if (tools.length > 0 && !String(body.model).includes('ignore-tools')) {
    return { toolCall: { name: demo.otherTool ? 'other_tool' : tools[0], arguments: { query: last.slice(0, 20) } } };
  }
  if (String(body.model).includes('big')) return { text: 'x'.repeat(300000) };
  const json = kind !== 'anthropic.messages' && wantsJson(body);
  let text = json ? JSON.stringify({ ok: true, echo: last.slice(0, 40) }) : `Fake answer from ${body.model} to: ${last.slice(0, 60)}`;
  if (demo.terse) text = text.split(/\s+/).filter(Boolean).slice(0, 6).join(' ');
  if (demo.wordy) text = [text, text, text].join(' ');
  if (demo.jsonBroken && json) text = text.slice(0, -1);
  return { text };
}

function tokenCounts(body: any, answer: FakeAnswer): { input: number; output: number } {
  const answerText = answer.text ?? JSON.stringify(answer.toolCall!.arguments);
  return {
    input: Math.ceil(JSON.stringify(body).length / 4),
    output: Math.ceil(answerText.length / 4),
  };
}

/** Each word with the whitespace that follows it, so the pieces rejoin exactly. */
function wordPieces(text: string): string[] {
  return text.match(/\S+\s*|\s+/g) ?? [];
}

/** Pieces of about eight characters, never splitting a surrogate pair. */
function argumentPieces(json: string): string[] {
  const chars = Array.from(json);
  const pieces: string[] = [];
  for (let i = 0; i < chars.length; i += 8) pieces.push(chars.slice(i, i + 8).join(''));
  return pieces;
}

/** For Google, `body.model` is the model from the URL path: the API itself has no model field. */
export function fakeNonStreamBody(body: any, kind: FakeKind): unknown {
  const answer = fakeAnswer(body, kind);
  const tokens = tokenCounts(body, answer);
  const model = body.model;

  if (kind === 'google.generateContent') {
    const part = answer.toolCall
      ? { functionCall: { name: answer.toolCall.name, args: answer.toolCall.arguments } }
      : { text: answer.text };
    // Gemini reports STOP for function calls too.
    return {
      candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: {
        promptTokenCount: tokens.input,
        candidatesTokenCount: tokens.output,
        totalTokenCount: tokens.input + tokens.output,
      },
    };
  }

  if (kind === 'openai.chat') {
    const message = answer.toolCall
      ? {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_fake',
              type: 'function',
              function: { name: answer.toolCall.name, arguments: JSON.stringify(answer.toolCall.arguments) },
            },
          ],
        }
      : { role: 'assistant', content: answer.text };
    return {
      id: 'chatcmpl-fake',
      object: 'chat.completion',
      created: 0,
      model,
      choices: [{ index: 0, message, finish_reason: answer.toolCall ? 'tool_calls' : 'stop' }],
      usage: {
        prompt_tokens: tokens.input,
        completion_tokens: tokens.output,
        total_tokens: tokens.input + tokens.output,
      },
    };
  }

  if (kind === 'anthropic.messages') {
    return {
      id: 'msg_fake',
      type: 'message',
      role: 'assistant',
      model,
      content: answer.toolCall
        ? [{ type: 'tool_use', id: 'toolu_fake', name: answer.toolCall.name, input: answer.toolCall.arguments }]
        : [{ type: 'text', text: answer.text }],
      stop_reason: answer.toolCall ? 'tool_use' : 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: tokens.input, output_tokens: tokens.output },
    };
  }

  return {
    id: 'resp_fake',
    object: 'response',
    status: 'completed',
    model,
    output: answer.toolCall
      ? [
          {
            type: 'function_call',
            id: 'fc_fake',
            call_id: 'call_fake',
            name: answer.toolCall.name,
            arguments: JSON.stringify(answer.toolCall.arguments),
            status: 'completed',
          },
        ]
      : [
          {
            type: 'message',
            id: 'msg_fake',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: answer.text, annotations: [] }],
          },
        ],
    usage: {
      input_tokens: tokens.input,
      output_tokens: tokens.output,
      total_tokens: tokens.input + tokens.output,
    },
  };
}

function sse(data: unknown, event?: string): string {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  return `${event ? `event: ${event}\n` : ''}data: ${payload}\n\n`;
}

/** The stream as a list of events, one string each. */
export function fakeStreamEvents(body: any, kind: EndpointKind): string[] {
  const answer = fakeAnswer(body, kind);
  const tokens = tokenCounts(body, answer);
  const model = body.model;
  const events: string[] = [];

  if (kind === 'openai.chat') {
    const chunk = (delta: unknown, finish: string | null) => ({
      id: 'chatcmpl-fake',
      object: 'chat.completion.chunk',
      created: 0,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
    if (answer.toolCall) {
      events.push(
        sse(
          chunk(
            {
              role: 'assistant',
              content: null,
              tool_calls: [
                { index: 0, id: 'call_fake', type: 'function', function: { name: answer.toolCall.name, arguments: '' } },
              ],
            },
            null,
          ),
        ),
      );
      for (const piece of argumentPieces(JSON.stringify(answer.toolCall.arguments))) {
        events.push(sse(chunk({ tool_calls: [{ index: 0, function: { arguments: piece } }] }, null)));
      }
      events.push(sse(chunk({}, 'tool_calls')));
    } else {
      events.push(sse(chunk({ role: 'assistant', content: '' }, null)));
      for (const piece of wordPieces(answer.text!)) events.push(sse(chunk({ content: piece }, null)));
      events.push(sse(chunk({}, 'stop')));
    }
    if (body.stream_options?.include_usage === true) {
      events.push(
        sse({
          id: 'chatcmpl-fake',
          object: 'chat.completion.chunk',
          created: 0,
          model,
          choices: [],
          usage: {
            prompt_tokens: tokens.input,
            completion_tokens: tokens.output,
            total_tokens: tokens.input + tokens.output,
          },
        }),
      );
    }
    events.push(sse('[DONE]'));
    return events;
  }

  if (kind === 'anthropic.messages') {
    const event = (type: string, data: Record<string, unknown>) => sse({ type, ...data }, type);
    events.push(
      event('message_start', {
        message: {
          id: 'msg_fake',
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: tokens.input, output_tokens: 0 },
        },
      }),
    );
    if (answer.toolCall) {
      events.push(
        event('content_block_start', {
          index: 0,
          content_block: { type: 'tool_use', id: 'toolu_fake', name: answer.toolCall.name, input: {} },
        }),
      );
      events.push(event('ping', {}));
      for (const piece of argumentPieces(JSON.stringify(answer.toolCall.arguments))) {
        events.push(
          event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: piece } }),
        );
      }
    } else {
      events.push(event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }));
      events.push(event('ping', {}));
      for (const piece of wordPieces(answer.text!)) {
        events.push(event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: piece } }));
      }
    }
    events.push(event('content_block_stop', { index: 0 }));
    events.push(
      event('message_delta', {
        delta: { stop_reason: answer.toolCall ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: tokens.output },
      }),
    );
    events.push(event('message_stop', {}));
    return events;
  }

  let sequence = 0;
  const event = (type: string, data: Record<string, unknown>) =>
    sse({ type, sequence_number: sequence++, ...data }, type);
  events.push(
    event('response.created', {
      response: { id: 'resp_fake', object: 'response', status: 'in_progress', model, output: [] },
    }),
  );
  if (answer.toolCall) {
    for (const piece of argumentPieces(JSON.stringify(answer.toolCall.arguments))) {
      events.push(event('response.function_call_arguments.delta', { item_id: 'fc_fake', output_index: 0, delta: piece }));
    }
  } else {
    for (const piece of wordPieces(answer.text!)) {
      events.push(
        event('response.output_text.delta', { item_id: 'msg_fake', output_index: 0, content_index: 0, delta: piece }),
      );
    }
  }
  events.push(event('response.completed', { response: fakeNonStreamBody(body, kind) }));
  return events;
}

export function fakeStreamBytes(body: any, kind: EndpointKind): Buffer {
  return Buffer.from(fakeStreamEvents(body, kind).join(''), 'utf8');
}

const GOOGLE_PATH = /^\/v1beta\/models\/([^/]+):generateContent$/;

function kindForPath(pathname: string): FakeKind | null {
  if (pathname.endsWith('/chat/completions')) return 'openai.chat';
  if (pathname.endsWith('/responses')) return 'openai.responses';
  if (pathname.endsWith('/messages')) return 'anthropic.messages';
  if (GOOGLE_PATH.test(pathname)) return 'google.generateContent';
  return null;
}

function credentialFor(kind: FakeKind, headers: IncomingHttpHeaders): string | string[] | undefined {
  if (kind === 'google.generateContent') return headers['x-goog-api-key'];
  // Anthropic keys arrive as x-api-key, or as a Bearer token from newer SDKs.
  if (kind === 'anthropic.messages') return headers['x-api-key'] ?? headers.authorization;
  return headers.authorization;
}

const GOOGLE_STATUS: Record<number, string> = { 401: 'UNAUTHENTICATED', 429: 'RESOURCE_EXHAUSTED', 500: 'INTERNAL' };

/** `flaky-429-x`: the first request naming this exact model gets a 429, the rest succeed. */
const FLAKY = /flaky-(\d{3})/;

function errorBody(kind: FakeKind, status: number, message: string, type: string): unknown {
  if (kind === 'google.generateContent') return { error: { code: status, message, status: GOOGLE_STATUS[status] ?? 'UNKNOWN' } };
  return { error: { message, type } };
}

/** The most of a request body the fake reads: anything longer is answered 413, and not kept. */
export const MAX_BODY_BYTES = 25 * 1024 * 1024;

class TooLargeError extends Error {}

/** The request's body, or a TooLargeError once it passes `max` bytes: what comes after is not kept. */
function readBody(req: http.IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > max) {
        chunks.length = 0;
        req.pause();
        reject(new TooLargeError());
      } else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * The demo's models (see demoSwitches), one or several of their words after fake-, as in
 * fake-terse-slow. Without the tests' switches, the fake answers these alone.
 */
const DEMO_MODEL = /^fake-(?:small|terse|wordy|json-broken|other-tool|slow|flaky)(?:-(?:terse|wordy|json-broken|other-tool|slow|flaky))*$/;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A header on every answer of the fake, so a script can tell it from a real provider before sending a key. */
export const FAKE_MARK = 'x-depthchart-fake';

/** How long `fake-slow` waits before it answers. */
const SLOW_MS = 300;

export async function startFakeProvider(opts: FakeProviderOptions = {}): Promise<FakeProvider> {
  const seen: SeenRequest[] = [];
  const flakySeen = new Set<string>();
  /** Requests so far to each `fake-flaky` model, by provider: the same name at two providers is two models. */
  const flakyCount = new Map<string, number>();
  /** The calls `fake-flaky` has failed, by provider, model and request body: each fails once at most, so its retry gets through. */
  const flakyFailed = new Set<string>();

  const json = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    const bytes = Buffer.from(JSON.stringify(body), 'utf8');
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(bytes.length), ...headers });
    res.end(bytes);
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader(FAKE_MARK, '1');
    try {
      // addressed to this machine by name, and never from a web page: a page could reach a port on 127.0.0.1
      if (!isAllowedHost(req.headers.host, port) || isFromBrowser(req)) {
        res.setHeader('connection', 'close');
        return json(res, 403, { error: { message: 'forbidden' } });
      }
      let raw: Buffer;
      try {
        raw = await readBody(req, opts.maxBodyBytes ?? MAX_BODY_BYTES);
      } catch (err) {
        if (!(err instanceof TooLargeError)) throw err;
        res.setHeader('connection', 'close');
        json(res, 413, { error: { message: 'request body too large' } });
        return void res.once('finish', () => req.destroy());
      }
      const url = req.url ?? '/';
      const pathname = new URL(url, 'http://fake').pathname;
      if (opts.remember !== false) seen.push({ method: req.method ?? 'GET', url, headers: req.headers, body: raw });

      if (req.method === 'GET' && pathname === '/v1/models') {
        return json(res, 200, { object: 'list', data: [] });
      }
      const kind = req.method === 'POST' ? kindForPath(pathname) : null;
      if (!kind) return json(res, 404, { error: { message: `no fake route for ${req.method} ${pathname}` } });

      const credential = credentialFor(kind, req.headers);
      if (!credential) return json(res, 401, { error: { message: 'missing credentials' } });

      let body: any;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        return json(res, 400, { error: { message: 'request body is not JSON' } });
      }
      if (kind === 'google.generateContent') {
        body = { ...body, model: decodeURIComponent(GOOGLE_PATH.exec(pathname)![1]) };
      }
      const model = String(body?.model);
      if (!opts.testSwitches && !DEMO_MODEL.test(model)) {
        const message = `The Depth Chart demo's fake provider has no model named ${model}.`;
        return json(res, 404, errorBody(kind, 404, message, 'not_found_error'));
      }
      const demo = demoSwitches(model);

      if (demo.slow) await sleep(SLOW_MS);
      if (demo.flaky) {
        const provider = kind === 'google.generateContent' ? 'google' : kind === 'anthropic.messages' ? 'anthropic' : 'openai';
        const key = `${provider}:${model}`;
        const count = (flakyCount.get(key) ?? 0) + 1;
        flakyCount.set(key, count);
        const call = `${key}:${createHash('sha256').update(raw).digest('hex')}`;
        if (count % 3 === 0 && !flakyFailed.has(call)) {
          flakyFailed.add(call);
          return json(res, 500, errorBody(kind, 500, 'fake flaky failure', 'server_error'));
        }
      }
      if (model.includes('hang')) return; // never answered; the connection closes when the client gives up
      if (model.includes('leak-key-ok')) {
        // a gateway that quotes the credential inside a successful answer, streamed or not
        body = { ...body, [ECHO]: String(credential) };
      } else if (model.includes('leak-key')) {
        // some providers quote the credential back in their error text
        return json(res, 401, errorBody(kind, 401, `Incorrect API key provided: ${String(credential)}`, 'invalid_request_error'));
      }
      const flaky = FLAKY.exec(model);
      if (flaky && !flakySeen.has(model)) {
        flakySeen.add(model);
        const status = Number(flaky[1]);
        return json(res, status, errorBody(kind, status, 'fake flaky failure', 'server_error'), status === 429 ? { 'retry-after': '1' } : {});
      }
      if (model.includes('misdirected')) {
        // Node's fetch sends a request again by itself after a 421
        return json(res, 421, errorBody(kind, 421, 'fake misdirected request', 'misdirected_request'));
      }
      if (model.includes('forbidden')) {
        return json(res, 403, errorBody(kind, 403, 'fake permission error', 'permission_error'));
      }
      if (model.includes('fail-500')) {
        return json(res, 500, errorBody(kind, 500, 'fake failure', 'server_error'));
      }
      if (model.includes('fail-429')) {
        return json(res, 429, errorBody(kind, 429, 'fake rate limit', 'rate_limit_error'), { 'retry-after': '1' });
      }
      if (model.includes('html')) {
        res.writeHead(502, { 'content-type': 'text/html' });
        return void res.end('<html>bad gateway</html>');
      }

      if (model.includes('vanish')) {
        // the whole request was read, then the connection closes with no answer at all: the
        // provider has the request and may be working on it (and billing it)
        return void res.socket?.destroy();
      }
      if (model.includes('drop')) {
        if (kind === 'google.generateContent') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.write(JSON.stringify(fakeNonStreamBody(body, kind)).slice(0, 20), () => res.socket?.destroy());
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(fakeStreamEvents(body, kind)[0], () => res.socket?.destroy());
        return;
      }

      const acceptsGzip = String(req.headers['accept-encoding'] ?? '').includes('gzip');
      /** The demo's time to answer, in all: a stream's pauses between writes count toward it. */
      const latency = opts.demoLatency ? demoLatencyMs(model) : 0;

      if (body.stream === true && kind !== 'google.generateContent') {
        let writes: Buffer[] = fakeStreamEvents(body, kind).map((event) => Buffer.from(event, 'utf8'));
        if (opts.chunkBytes) {
          const all = Buffer.concat(writes);
          writes = [];
          for (let i = 0; i < all.length; i += opts.chunkBytes) writes.push(all.subarray(i, i + opts.chunkBytes));
        }
        if (latency > 0) await sleep(Math.max(0, latency - (opts.chunkDelayMs ?? 0) * writes.length));
        if (model.includes('gzip') && acceptsGzip) {
          // a compressed stream: each event is flushed as it is written, the gzip trailer comes last
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'content-encoding': 'gzip' });
          const gzip = createGzip();
          gzip.pipe(res);
          for (const write of writes) {
            if (res.destroyed) return void gzip.destroy();
            gzip.write(write);
            await new Promise<void>((resolve) => gzip.flush(zlibConstants.Z_SYNC_FLUSH, () => resolve()));
            if (opts.chunkDelayMs) await sleep(opts.chunkDelayMs);
          }
          return void gzip.end();
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        for (const write of writes) {
          if (res.destroyed) return;
          res.write(write);
          if (opts.chunkDelayMs) await sleep(opts.chunkDelayMs);
        }
        return void res.end();
      }

      const payload = Buffer.from(JSON.stringify(fakeNonStreamBody(body, kind)), 'utf8');
      if (latency > 0) await sleep(latency);
      if (model.includes('gzip') && acceptsGzip) {
        const zipped = gzipSync(payload);
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          'content-length': String(zipped.length),
        });
        return void res.end(zipped);
      }
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(payload.length) });
      res.end(payload);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', resolve);
  });
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;

  return {
    url,
    openaiBase: `${url}/v1`,
    anthropicBase: url,
    googleBase: `${url}/v1beta`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
