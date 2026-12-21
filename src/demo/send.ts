// Sends the sample app's calls (prompts.ts) through a Depth Chart, one after another, as
// `pnpm demo:calls` does with the official OpenAI and Anthropic SDKs, but with fetch alone: the
// package ships no SDK. Each request body is the one the SDK sends (test/demo/send.test.ts
// compares them), so the calls are recorded and grouped the same.
import { directFetch } from '../proxy/direct.js';
import { LOOKUP_ORDER_TOOL, PROMPTS, type Prompt } from './prompts.js';

/** How many calls the sample app makes: one for each input of each prompt. */
export const SAMPLE_CALLS = PROMPTS.reduce((n, prompt) => n + prompt.inputs.length, 0);

/** The model the sample app's calls are made on, at OpenAI and at Anthropic. */
export const SAMPLE_MODEL = 'fake-small';

interface SampleRequest {
  /** Under Depth Chart's address. */
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

/** The request the sample app's SDK sends for one input of a prompt, with `key` in the provider's own header. */
function sampleRequest(prompt: Prompt, input: string, key: string): SampleRequest {
  const user = { role: 'user', content: input };
  if (prompt.api === 'anthropic.messages') {
    const headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
    const body =
      prompt.mode === 'tool'
        ? // streamed, with one tool, as the sample app's messages.stream() sends it
          { model: SAMPLE_MODEL, max_tokens: 2048, system: prompt.system, tools: [LOOKUP_ORDER_TOOL], messages: [user], stream: true }
        : { model: SAMPLE_MODEL, max_tokens: 1024, system: prompt.system, messages: [user] };
    return { path: '/anthropic/v1/messages', headers, body };
  }
  const headers = { authorization: `Bearer ${key}` };
  if (prompt.api === 'openai.responses') {
    return { path: '/openai/v1/responses', headers, body: { model: SAMPLE_MODEL, instructions: prompt.system, input } };
  }
  const messages = [...(prompt.system ? [{ role: 'system', content: prompt.system }] : []), user];
  const body =
    prompt.mode === 'stream'
      ? { model: SAMPLE_MODEL, messages, stream: true }
      : prompt.mode === 'json'
        ? { model: SAMPLE_MODEL, messages, response_format: { type: 'json_object' } }
        : { model: SAMPLE_MODEL, messages };
  return { path: '/openai/v1/chat/completions', headers, body };
}

/** How many of the sample app's prompts are sent at once; each prompt's calls go one after another. */
export const SAMPLE_LANES = 3;

/**
 * Why a request got no answer, in a few words: fetch says only "fetch failed", and the reason is
 * its cause's (ECONNREFUSED, a reset, a timeout).
 */
export function whyNotSent(err: unknown): string {
  const cause = (err as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
  if (cause && typeof cause.code === 'string') return cause.code;
  if (cause && typeof cause.message === 'string' && cause.message !== '') return cause.message;
  return err instanceof Error ? err.message : String(err);
}

/**
 * Makes every sample call through the Depth Chart at `url` (http://127.0.0.1:<port>), reading
 * each answer to its end so that it is recorded, and resolves with how many it made. A few prompts
 * go at once (SAMPLE_LANES), each prompt's calls in order, so that every prompt is named after its
 * first call as the sample app's are. `onSent` hears the count after each call. Throws at the first
 * call that cannot be sent or is not answered with success, naming its prompt, and sends no more.
 */
export async function sendSampleCalls(url: string, opts: { key: string; signal?: AbortSignal; onSent?: (made: number) => void }): Promise<number> {
  let made = 0;
  const queue = [...PROMPTS];
  // the first failure stops the other lanes too, and is the one said
  const failed = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, failed.signal]) : failed.signal;
  let firstError: { error: unknown } | null = null;
  const lane = async () => {
    try {
      for (let prompt = queue.shift(); prompt && !signal.aborted; prompt = queue.shift()) {
        for (const input of prompt.inputs) {
          const { path, headers, body } = sampleRequest(prompt, input, opts.key);
          let res: Response;
          try {
            res = await directFetch(`${url}${path}`, {
              method: 'POST',
              headers: { ...headers, 'content-type': 'application/json' },
              body: JSON.stringify(body),
              signal,
            });
          } catch (err) {
            if (signal.aborted) throw err;
            throw new Error(`The ${prompt.name} call could not be sent: ${whyNotSent(err)}`);
          }
          // read to the end, a stream included: the call is recorded once its answer is whole
          await res.arrayBuffer();
          if (!res.ok) throw new Error(`The ${prompt.name} call was answered with ${res.status}.`);
          made += 1;
          opts.onSent?.(made);
        }
      }
    } catch (error) {
      if (firstError === null && !opts.signal?.aborted) {
        firstError = { error };
        failed.abort();
      }
    }
  };
  await Promise.all(Array.from({ length: SAMPLE_LANES }, lane));
  if (opts.signal?.aborted) throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('stopped');
  if (firstError !== null) throw (firstError as { error: unknown }).error;
  return made;
}
