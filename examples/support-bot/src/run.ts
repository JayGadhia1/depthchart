import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { LOOKUP_ORDER_TOOL, PROMPTS, type Prompt } from './prompts.js';

export interface DemoConfig {
  /** Where the OpenAI SDK sends requests: Depth Chart's /openai/v1 address. */
  openaiBaseUrl: string;
  /** Where the Anthropic SDK sends requests: Depth Chart's /anthropic address. */
  anthropicBaseUrl: string;
  openaiKey: string;
  anthropicKey: string;
  /** null skips the prompts that use that provider. */
  openaiModel: string | null;
  anthropicModel: string | null;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 100);

async function callOpenAI(client: OpenAI, model: string, prompt: Prompt, input: string): Promise<string> {
  if (prompt.api === 'openai.responses') {
    const response = await client.responses.create({ model, instructions: prompt.system, input });
    return response.output_text;
  }

  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
    ...(prompt.system ? [{ role: 'system' as const, content: prompt.system }] : []),
    { role: 'user', content: input },
  ];
  if (prompt.mode === 'stream') {
    const stream = await client.chat.completions.create({ model, messages, stream: true });
    let text = '';
    for await (const chunk of stream) text += chunk.choices[0]?.delta?.content ?? '';
    return text;
  }
  const completion = await client.chat.completions.create({
    model,
    messages,
    ...(prompt.mode === 'json' ? { response_format: { type: 'json_object' as const } } : {}),
  });
  return completion.choices[0]?.message.content ?? '';
}

/** Text and tool calls from a finished message, on one line. */
function describe(message: Anthropic.Message): string {
  if (message.stop_reason === 'refusal') return '(the model declined to answer)';
  return message.content
    .map((block) => {
      if (block.type === 'text') return block.text;
      if (block.type === 'tool_use') return `[tool ${block.name} ${JSON.stringify(block.input)}]`;
      return '';
    })
    .join(' ');
}

async function callAnthropic(client: Anthropic, model: string, prompt: Prompt, input: string): Promise<string> {
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: input }];
  if (prompt.mode === 'tool') {
    // Streamed, with one tool. The demo stops at the tool call; it has no orders to look up.
    const stream = client.messages.stream({
      model,
      max_tokens: 2048,
      system: prompt.system,
      tools: [LOOKUP_ORDER_TOOL],
      messages,
    });
    return describe(await stream.finalMessage());
  }
  return describe(await client.messages.create({ model, max_tokens: 1024, system: prompt.system, messages }));
}

/**
 * Makes every sample call, one after another, and returns how many it made.
 * With both models set that is 19.
 */
export async function runAll(cfg: DemoConfig, log: (line: string) => void = console.log): Promise<number> {
  const openai = new OpenAI({ apiKey: cfg.openaiKey, baseURL: cfg.openaiBaseUrl });
  const anthropic = new Anthropic({ apiKey: cfg.anthropicKey, baseURL: cfg.anthropicBaseUrl });

  let made = 0;
  for (const prompt of PROMPTS) {
    const isAnthropic = prompt.api === 'anthropic.messages';
    const model = isAnthropic ? cfg.anthropicModel : cfg.openaiModel;
    if (!model) continue;
    for (const input of prompt.inputs) {
      const answer = isAnthropic
        ? await callAnthropic(anthropic, model, prompt, input)
        : await callOpenAI(openai, model, prompt, input);
      made += 1;
      log(`${String(made).padStart(2)}. ${prompt.name}: ${oneLine(answer)}`);
    }
  }
  return made;
}
