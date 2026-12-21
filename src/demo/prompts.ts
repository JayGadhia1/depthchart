// Six mocked prompts for trying Depth Chart. Everything here is made up: the
// company, the tickets, the invoices. Together they make 19 model calls.
// `depthchart demo` sends them (send.ts), and so does the sample app in
// examples/support-bot, through the official SDKs.

export type PromptApi = 'openai.chat' | 'openai.responses' | 'anthropic.messages';

export interface Prompt {
  name: string;
  api: PromptApi;
  /** The system prompt or instructions. The translate prompt has none on purpose. */
  system?: string;
  /** How the call is made, beyond the plain default. */
  mode?: 'stream' | 'json' | 'tool';
  /** One model call per input. */
  inputs: string[];
}

export const LOOKUP_ORDER_TOOL = {
  name: 'lookup_order',
  description: 'Look up the current status of a customer order by its order number.',
  input_schema: {
    type: 'object' as const,
    properties: {
      query: { type: 'string', description: 'The order number, or the words the customer used to describe the order.' },
    },
    required: ['query'],
  },
};

export const PROMPTS: Prompt[] = [
  {
    name: 'summarize-ticket',
    api: 'openai.chat',
    mode: 'stream',
    system:
      'You are a support assistant for Acme Outdoor Gear. Read the customer ticket carefully and write a two-sentence summary that a busy agent can scan in seconds. Mention the product, the problem and what the customer wants. Do not apologise and do not add advice.',
    inputs: [
      'Hi, I bought the TrailLite 2 tent three weeks ago and the main zipper split on the second night out. I have the receipt. I would like a replacement, not a repair, because I have another trip planned for the 14th.',
      'Your site charged my card twice for order 48213 (one pair of Ridge boots, size 10). The second charge appeared a day later. Please refund the duplicate and confirm by email.',
      'The headlamp I ordered arrived with a cracked lens and no charging cable in the box. Honestly the lamp itself still works, so I only need the cable and maybe a new lens if you sell them separately.',
      'I have been trying to log in since yesterday and the reset link sends me back to the login page every time. I am on an iPhone using Safari. I need to change the delivery address on an order that ships tomorrow.',
    ],
  },
  {
    name: 'extract-invoice',
    api: 'openai.chat',
    mode: 'json',
    system:
      'Extract the invoice fields from the text the user sends and answer with one strict JSON object using exactly these keys: vendor, invoice_number, total, currency, due_date. Use null for anything that is missing, never guess a value, and write dates as YYYY-MM-DD.',
    inputs: [
      'INVOICE 2026-0417 from Northwind Fabrics Ltd. Bill to: Acme Outdoor Gear. 400 m ripstop nylon at 3.20 = 1,280.00. Shipping 95.00. Total due: 1,375.00 EUR. Payment due 30 November 2026.',
      'Bright Bolt Hardware. Invoice no. BB-99812. Tent pole sections x 2,000. Amount payable USD 6,430.50. Terms: net 45 from invoice date of 2026-10-02.',
      'Statement from Peakline Logistics for October freight. Reference PL/10/2026. Balance 2,118.40 GBP. Please remit promptly.',
    ],
  },
  {
    name: 'classify-intent',
    api: 'anthropic.messages',
    system:
      'Classify the customer message into exactly one intent from this list: refund, replacement, order_status, account_access, product_question, other. Reply with the intent label on the first line and a one-sentence reason on the second line. Do not write anything else.',
    inputs: [
      'Where is my order? It was supposed to arrive on Friday.',
      'Can I use the StormShell jacket for skiing, or is it only for rain?',
      'I want my money back for the boots, they fell apart after a month.',
      'I cannot sign in. It says my email is not recognised but I have ordered from you before.',
    ],
  },
  {
    name: 'lookup-order',
    api: 'anthropic.messages',
    mode: 'tool',
    system:
      'You help customers of Acme Outdoor Gear with questions about their orders. Whenever a message refers to a specific order, call the lookup_order tool with the order number before you answer. If no order is mentioned, ask the customer for the order number in one short sentence.',
    inputs: [
      'Order 48213 still says processing. Has it shipped?',
      'Can you check on 51077 for me? I need it before the weekend.',
      'My order 49960 arrived but one item is missing from the box.',
    ],
  },
  {
    name: 'translate',
    api: 'openai.chat',
    inputs: [
      'Translate to French: Your order has shipped and should arrive within three working days.',
      'Translate to French: We are sorry, this item is out of stock until next month.',
      'Translate to French: Please reply to this email with a photo of the damaged part.',
    ],
  },
  {
    name: 'release-note',
    api: 'openai.responses',
    system:
      'Turn the engineering change description into one customer-facing release note of at most two sentences. Write in plain language for people who are not engineers, say what changed for them, and leave out ticket numbers, internal names and anything about how it was built.',
    inputs: [
      'PLAT-2291: checkout-service now retries the payment-provider webhook with exponential backoff; fixes double-charge when the first webhook timed out (root cause of incident 2026-10-19).',
      'WEB-880: password reset tokens were being invalidated by the Safari ITP cookie purge; moved token to URL fragment and extended validity from 10 to 30 minutes.',
    ],
  },
];
