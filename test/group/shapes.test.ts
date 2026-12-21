import { beforeEach, expect, it } from 'vitest';
import { CATCH_ALL_NAME, createGrouper, type Grouper } from '../../src/group/grouper.js';
import type { Recording } from '../../src/shared/types.js';
import { newRecordingId } from '../../src/store/paths.js';
import { createStore } from '../../src/store/store.js';
import { tmpDir } from '../helpers.js';

// The app shapes from the Plan 1 bug hunt, each with the groups a person would expect.

let clock = Date.parse('2026-12-16T09:00:00.000Z');
const chatRec = (system: string, user: string): Recording => {
  clock += 1000;
  return {
    version: 1,
    id: newRecordingId(new Date(clock)),
    recordedAt: new Date(clock).toISOString(),
    provider: 'openai',
    kind: 'openai.chat',
    upstream: 'http://fake',
    path: '/x',
    model: 'm',
    request: {
      headers: {},
      body: { model: 'm', messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: user }] },
    },
    response: { status: 200, streamed: false, body: {} },
    timing: { firstByteMs: 1, totalMs: 2 },
    usage: null,
  };
};

let g: Grouper;
beforeEach(async () => {
  const store = createStore(await tmpDir());
  await store.init();
  g = createGrouper(store);
  await g.load([]);
});

/** Assigns the calls in order and returns how many calls each group ended with, largest first. */
const groupSizes = async (calls: Array<[system: string, user: string]>) => {
  for (const [system, user] of calls) await g.assign(chatRec(system, user));
  return g
    .groups()
    .map((group) => group.calls)
    .sort((a, b) => b - a);
};

it('retrieved context after 40 words of instructions: one group', async () => {
  const instructions =
    "You are the help desk assistant for Acme Outdoor Gear. Answer the customer's question using only the policy documents below. If the documents do not contain the answer, say that you do not know and offer a human agent instead.";
  const documents = [
    'Returns: unused items can be returned within 60 days of delivery for a full refund to the original payment method. Items used outdoors can be exchanged within 30 days if they are clean. Sale items are final. Return shipping is free for Trail Club members and costs 6.95 for everyone else.',
    'Warranty: tents, packs and sleeping bags carry a lifetime warranty against defects in materials and workmanship. Normal wear, accidents and damage from animals or fire are not covered. To claim, customers send a photo of the fault and the order number. Approved claims are repaired first and replaced only when a repair is impossible.',
    'Shipping: orders placed before 2 pm ship the same working day from the Denver warehouse. Standard delivery takes three to five working days and is free above 75. Express delivery takes one to two days and costs 14.50. We ship to the United States and Canada only.',
    'Accounts: customers reset their password from the sign-in page, and the emailed link is valid for 30 minutes. Accounts lock for one hour after five failed attempts. Order history, saved addresses and Trail Club points are on the account page. Deleting an account removes order history after 90 days.',
  ];
  const questions = ['Can I return worn boots?', 'Is a torn tent covered?', 'Do you ship to Mexico?', 'Why is my account locked?'];
  const sizes = await groupSizes(documents.map((doc, i) => [`${instructions}\n\nPolicy documents:\n${doc}`, questions[i]]));
  expect(sizes).toEqual([4]);
});

it('a chatbot with an 11-word system prompt: one group named after it, no question promoted', async () => {
  const bot = 'You are the Acme Outdoor help bot. Answer briefly and politely.';
  const questions = [
    'How do I track my order?',
    'How do I return a pair of boots?',
    'Do you ship to Canada?',
    'What is the warranty on tents?',
    'Is the StormShell jacket waterproof?',
    'Can I change my delivery address?',
  ];
  expect(await groupSizes(questions.map((q) => [bot, q]))).toEqual([6]);
  expect(g.groups()[0].name).toBe('You are the Acme Outdoor help bot.');
});

it('a Japanese system prompt with the date in front: one group', async () => {
  const instructions =
    'あなたはアクメ・アウトドア社のカスタマーサポート担当者です。お客様からの問い合わせを丁寧に読み、問題の要点を二文で簡潔にまとめてください。製品名、問題、お客様の希望を必ず含めてください。';
  const sizes = await groupSizes([
    [`今日は2026年12月14日です。${instructions}`, 'テントのファスナーが壊れました。'],
    [`今日は2026年12月15日です。${instructions}`, '注文が二重に請求されました。'],
    [`今日は2026年12月16日です。${instructions}`, 'ログインできません。'],
  ]);
  expect(sizes).toEqual([3]);
});

it('no system prompt, three summarize templates: three groups of two', async () => {
  const sizes = await groupSizes([
    ['', 'Summarize the following support ticket in two sentences:\nThe TrailLite tent zipper split on the second night. The customer wants a replacement.'],
    ['', 'Summarize the following release notes for a customer newsletter:\nCheckout now retries failed payments. Password reset links last 30 minutes.'],
    ['', 'Summarize: the meeting moved the winter sale to January and added two tent colours.'],
    ['', 'Summarize the following support ticket in two sentences:\nCustomer was charged twice for order 48213 and wants the duplicate refunded.'],
    ['', 'Summarize the following release notes for a customer newsletter:\nThe store locator shows opening hours. Gift cards now work online.'],
    ['', 'Summarize: shipping to Canada now includes customs fees at checkout.'],
  ]);
  expect(sizes).toEqual([2, 2, 2]);
  expect(g.groups().map((group) => group.name)).not.toContain(CATCH_ALL_NAME);
});

it('translate requests with a colon: one group', async () => {
  const sizes = await groupSizes([
    ['', 'Translate to French: Your order has shipped.'],
    ['', 'Translate to French: This item is out of stock until next month.'],
    ['', 'Translate to French: Please send a photo of the damaged part.'],
  ]);
  expect(sizes).toEqual([3]);
});

it('instructions on the last line: one group', async () => {
  const sizes = await groupSizes([
    ['', 'The tent zipper split on the second night and the customer wants a replacement.\n\nSummarize the above.'],
    ['', 'Customer was charged twice for order 48213.\n\nSummarize the above.'],
  ]);
  expect(sizes).toEqual([2]);
});

it('two different long prompts: two groups', async () => {
  const support =
    'You are a support assistant for Acme Corp. Read the customer ticket carefully and write a short, friendly summary that a busy agent can scan quickly.';
  const invoices =
    'Extract every invoice field from the document below and return strict JSON with keys vendor, total, currency and due date. Never invent values that are missing.';
  const sizes = await groupSizes([
    [support, 'The printer is on fire.'],
    [invoices, 'INVOICE 2026-0417 from Northwind Fabrics, total 1,375.00 EUR.'],
    [support, 'I cannot log in.'],
    [invoices, 'Bright Bolt Hardware, invoice BB-99812, USD 6,430.50.'],
  ]);
  expect(sizes).toEqual([2, 2]);
});
