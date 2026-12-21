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

/**
 * Makes every sample call through the Depth Chart at `url` (http://127.0.0.1:<port>), reading
 * each answer to its end so that it is recorded, and resolves with how many it made. Throws at
 * the first call that cannot be sent or is not answered with success, naming its prompt.
 */
export async function sendSampleCalls(url: string, opts: { key: string; signal?: AbortSignal }): Promise<number> {
  let made = 0;
  for (const prompt of PROMPTS) {
    for (const input of prompt.inputs) {
      const { path, headers, body } = sampleRequest(prompt, input, opts.key);
      let res: Response;
      try {
        res = await directFetch(`${url}${path}`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: opts.signal,
        });
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        throw new Error(`The ${prompt.name} call could not be sent: ${err instanceof Error ? err.message : String(err)}`);
      }
      // read to the end, a stream included: the call is recorded once its answer is whole
      await res.arrayBuffer();
      if (!res.ok) throw new Error(`The ${prompt.name} call was answered with ${res.status}.`);
      made += 1;
    }
  }
  return made;
}
