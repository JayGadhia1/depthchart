import { expect, it } from 'vitest';
import { createSecrets, credentialsIn, redactBody, redactPath, safeUpstream, scrubSecrets } from '../../src/record/redact.js';

it('keeps only query values known to be harmless and blanks every other one', () => {
  expect(redactPath('/chat/completions?api-version=2026-01-01&api-key=sk-SECRET&sig=abc123')).toBe(
    '/chat/completions?api-version=2026-01-01&api-key=REDACTED&sig=REDACTED',
  );
  expect(redactPath('/v1/messages?beta=true')).toBe('/v1/messages?beta=true');
  // names nobody would guess, a bare value, and a second pair hidden behind a semicolon
  for (const name of ['key', 'code', 'sas', 'jwt', 'pwd', 'ak', 'client_assertion', 'x-goog-credential', 'anything']) {
    expect(redactPath(`/x?${name}=hunter2`)).toBe(`/x?${name}=REDACTED`);
  }
  expect(redactPath('/x?hunter2')).toBe('/x?REDACTED');
  expect(redactPath('/x?a=1;api_key=hunter2')).toBe('/x?a=REDACTED');
  expect(redactPath('/x?api-version=1&&empty=')).toBe('/x?api-version=1&&empty=');
});

it('leaves a path with no query alone', () => {
  expect(redactPath('/v1/messages')).toBe('/v1/messages');
  expect(redactPath('/x?')).toBe('/x?');
});

it('reads percent-encoded names', () => {
  expect(redactPath('/x?api%2Dversion=2026-01-01&api%2Dkey=hunter2')).toBe('/x?api%2Dversion=2026-01-01&api%2Dkey=REDACTED');
});

it('reduces an upstream URL to origin and path', () => {
  expect(safeUpstream(new URL('https://user:hunter2@example.test/v1/?key=zzz#frag'))).toBe('https://example.test/v1');
  expect(safeUpstream(new URL('https://api.anthropic.com'))).toBe('https://api.anthropic.com');
});

it('blanks credentials an app put in the request body, and nothing else', () => {
  const body = {
    model: 'm',
    api_key: 'TOP-SECRET-1',
    extra_headers: { Authorization: 'Bearer TOP-SECRET-2', 'x-trace': 'abc' },
    mcp_servers: [{ type: 'url', url: 'https://mcp.example/sse', name: 'crm', authorization_token: 'MCP-SECRET-3' }],
    tools: [
      {
        type: 'mcp',
        server_label: 'crm',
        server_url: 'https://mcp.example/mcp',
        authorization: 'OAUTH-SECRET-4',
        headers: { Authorization: 'Bearer HDR-SECRET-5' },
      },
      {
        type: 'function',
        function: {
          name: 'login',
          description: 'takes a password and a token',
          parameters: { type: 'object', properties: { password: { type: 'string' }, token: { type: 'string', default: 'x' } } },
        },
      },
    ],
    messages: [
      { role: 'user', content: 'my password is swordfish and my token is abc' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'login', input: { password: 'swordfish', token: 'abc' } }] },
    ],
  };
  const { body: clean, redacted } = redactBody(body);
  expect(redacted).toBe(true);
  const text = JSON.stringify(clean);
  for (const n of [1, 2, 3, 4, 5]) expect(text).not.toMatch(new RegExp(`SECRET-${n}`));
  expect(clean).toMatchObject({
    model: 'm',
    api_key: 'REDACTED',
    extra_headers: { Authorization: 'REDACTED', 'x-trace': 'REDACTED' },
    mcp_servers: [{ type: 'url', url: 'https://mcp.example/sse', name: 'crm', authorization_token: 'REDACTED' }],
    tools: [{ type: 'mcp', server_label: 'crm', authorization: 'REDACTED', headers: { Authorization: 'REDACTED' } }, body.tools[1]],
    // the conversation is the thing being recorded: it is never altered
    messages: body.messages,
  });
  // the original object is untouched
  expect(body.api_key).toBe('TOP-SECRET-1');
});

it('blanks the tokens an MCP server URL carries: user info, query values, and path segments that look like tokens', () => {
  const S = 'SECRET0123456789abcdef';
  const url = (body: unknown) => JSON.stringify(redactBody(body).body);
  const cases: Array<[string, unknown, string]> = [
    ['query', { mcp_servers: [{ type: 'url', name: 'x', url: `https://mcp.example.com/sse?token=${S}&v=2` }] }, 'https://mcp.example.com/sse?token=REDACTED&v=REDACTED'],
    ['a bare query value', { mcp_servers: [{ type: 'url', name: 'x', url: `https://mcp.example.com/sse?${S}` }] }, 'https://mcp.example.com/sse?REDACTED'],
    // Zapier-style: the secret is a path segment
    ['path', { tools: [{ type: 'mcp', server_label: 'z', server_url: `https://mcp.zapier.example/api/mcp/s/${S}/mcp` }] }, 'https://mcp.zapier.example/api/mcp/s/REDACTED/mcp'],
    ['a uuid in the path', { tools: [{ type: 'mcp', server_label: 'z', server_url: 'https://mcp.example.com/servers/123e4567-e89b-12d3-a456-426614174000/sse' }] }, 'https://mcp.example.com/servers/REDACTED/sse'],
    ['user info', { tools: [{ type: 'mcp', server_label: 'z', server_url: `https://user:${S}@mcp.example.com/` }] }, 'https://REDACTED@mcp.example.com/'],
    ['a token as the user', { mcp_servers: [{ type: 'url', name: 'x', url: `https://${S}@mcp.example.com/sse` }] }, 'https://REDACTED@mcp.example.com/sse'],
    ['a fragment', { mcp_servers: [{ type: 'url', name: 'x', url: `https://mcp.example.com/sse#access_token=${S}` }] }, 'https://mcp.example.com/sse#REDACTED'],
  ];
  for (const [form, body, expected] of cases) {
    const out = redactBody(body);
    expect(out.redacted, form).toBe(true);
    expect(url(body), form).not.toContain(S.slice(0, 16));
    expect(url(body), form).toContain(JSON.stringify(expected));
  }
  // an address with nothing secret in it is stored exactly as sent: short and wordy segments are not tokens
  for (const address of ['https://mcp.example/sse', 'https://x', 'https://mcp.example.com/v1/customer-relationship-manager/sse', 'https://mcp.example.com/v2/s/abc123/mcp']) {
    const body = { mcp_servers: [{ type: 'url', name: 'crm', url: address }], tools: [{ type: 'mcp', server_label: 'crm', server_url: address }] };
    expect(redactBody(body), address).toEqual({ body, redacted: false, removed: [] });
  }
  // a URL outside an MCP server definition is the conversation's business, and stays
  const message = { messages: [{ role: 'user', content: `https://user:${S}@example.com/?k=${S}` }], tools: [{ type: 'function', function: { name: 'f', description: `https://example.com/?k=${S}` } }] };
  expect(redactBody(message)).toEqual({ body: message, redacted: false, removed: [] });
});

it('blanks credential-named fields inside MCP server definitions, whatever their case or spelling', () => {
  const S = 'SECRET-0123456789abcdef';
  const body = {
    mcp_servers: [{ type: 'url', name: 'a', url: 'https://mcp.example/sse', Authorization: S, 'X-API-Key': S, api_key: S, apiKey: S, TOKEN: S, refresh_token: S, client_secret: S, Password: S, credentials: { user: 'me', key: S } }],
    tools: [
      { type: 'mcp', server_label: 'b', server_url: 'https://mcp.example/mcp', 'x-goog-api-key': S, secret: S, credentials: { nested: { value: S } } },
      // not an MCP entry: a field named like a header key still holds a key
      { type: 'function', 'x-api-key': S, function: { name: 'f', parameters: { type: 'object', properties: { password: { type: 'string' } } } } },
    ],
    // at the top of the body as well
    credentials: { key: S },
  };
  const { body: clean, redacted } = redactBody(body);
  expect(redacted).toBe(true);
  expect(JSON.stringify(clean)).not.toContain(S);
  expect(clean).toMatchObject({
    mcp_servers: [{ name: 'a', url: 'https://mcp.example/sse', Authorization: 'REDACTED', 'X-API-Key': 'REDACTED', credentials: { user: 'REDACTED', key: 'REDACTED' } }],
    tools: [{ server_label: 'b', 'x-goog-api-key': 'REDACTED', credentials: { nested: { value: 'REDACTED' } } }, { 'x-api-key': 'REDACTED', function: body.tools[1].function }],
    credentials: { key: 'REDACTED' },
  });
  // a field that only mentions tokens is not a credential
  const limits = { tools: [{ type: 'mcp', server_label: 'c', server_url: 'https://mcp.example/mcp', max_tokens: 'many', allowed_tools: ['a'] }] };
  expect(redactBody(limits)).toEqual({ body: limits, redacted: false, removed: [] });
});

it('blanks credential names written as one word as well as with separators, and every name it blanked before', () => {
  const S = 'SECRET-0123456789abcdef';
  const compound = ['apikey', 'accesstoken', 'authtoken', 'clientsecret', 'bearertoken', 'refreshtoken', 'passwd', 'credentials', 'APIKEY', 'Accesstoken'];
  const separated = ['api_key', 'access-token', 'AuthToken', 'client.secret', 'Bearer_Token', 'refresh token', 'x-api-key', 'X_Goog_Api_Key'];
  // the names the first pattern knew
  const before = ['authorization', 'authorization_token', 'authorization-token', 'api-key', 'access_token', 'auth-token', 'bearer_token', 'token', 'password', 'secret', 'client_secret'];
  for (const name of [...compound, ...separated, ...before]) {
    const mcp = { tools: [{ type: 'mcp', server_label: 'a', server_url: 'https://mcp.example/mcp', [name]: S }] };
    const tool = { tools: [{ type: 'function', name: 'f', [name]: S }] };
    const top = { [name]: S };
    for (const [where, body] of [['mcp', mcp], ['tool', tool], ['top', top]] as const) {
      const out = redactBody(body);
      expect(out.redacted, `${name} (${where})`).toBe(true);
      expect(JSON.stringify(out.body), `${name} (${where})`).not.toContain(S);
    }
  }
});

it('fails closed on an MCP server URL it cannot parse: only the scheme is kept', () => {
  const S = 'SECRET0123456789abcdef';
  const unparsed = [
    `https://user:${S}@mcp.exa mple.com/sse`,
    `https://mcp.example.com:99999/api/mcp/s/${S}/mcp`,
    `https://[bad/sse?token=${S}`,
    `https://mcp.example.com:port/sse#${S}`,
    `https://${S}@[bad/sse`,
    // a backslash as a separator, an @ after a slash, and a token that is a plain word
    `https://mcp.exa mple.com\\s\\${S}\\mcp`,
    `http://mcp.example.com:bad/x@${S}/sse`,
    `https://mcp.example.com:99999/plainsecretpassword/mcp`,
  ];
  for (const sent of unparsed) {
    expect(() => new URL(sent), sent).toThrow();
    const out = redactBody({ mcp_servers: [{ type: 'url', name: 'x', url: sent }] });
    expect(out.redacted, sent).toBe(true);
    expect((out.body as any).mcp_servers[0].url, sent).toBe(`${sent.slice(0, sent.indexOf('://') + 3)}REDACTED`);
  }
  // one that parses keeps its host and path, and loses only what looks like a token
  const parsed = redactBody({ mcp_servers: [{ type: 'url', name: 'x', url: `https://mcp.example.com\\api\\s\\${S}\\sse` }] });
  expect((parsed.body as any).mcp_servers[0].url).toBe('https://mcp.example.com/api/s/REDACTED/sse');
});

it('cleans an MCP server URL with spaces or line breaks around it', () => {
  const S = 'SECRET0123456789abcdef';
  for (const padded of [`  https://user:${S}@mcp.example.com/sse?token=${S}  `, `\nhttps://mcp.example.com/s/${S}/mcp\t`]) {
    const out = redactBody({ mcp_servers: [{ type: 'url', name: 'x', url: padded }], tools: [{ type: 'mcp', server_label: 'y', server_url: padded }] });
    expect(out.redacted, padded).toBe(true);
    expect(JSON.stringify(out.body), padded).not.toContain(S);
  }
});

it('cleans an MCP server URL in every form a URL parser accepts: control characters around it, line breaks inside, few slashes', () => {
  const S = 'SECRET0123456789abcdef';
  for (const sent of [
    `\u0001https://user:${S}@mcp.example.com/sse`,
    `https://user:${S}@mcp.example.com/sse\u0000\u001f`,
    `ht\ntps://user:${S}@mcp.example.com/sse`,
    `https:\t//mcp.example.com/s/${S}/mcp`,
    `https:user:${S}@mcp.example.com/sse`,
    `HTTPS:/mcp.example.com/sse?token=${S}`,
  ]) {
    expect(new URL(sent).href, JSON.stringify(sent)).toContain(S.slice(0, 10));
    const out = redactBody({ mcp_servers: [{ type: 'url', name: 'x', url: sent }] });
    expect(out.redacted, JSON.stringify(sent)).toBe(true);
    expect(JSON.stringify(out.body), JSON.stringify(sent)).not.toContain(S.slice(0, 10));
  }
  // Unicode whitespace, which the URL parser refuses but other readers strip before use
  for (const sent of [
    `\u00a0https://user:${S}@mcp.example.com/sse`,
    `\ufeffhttps://mcp.example.com/s/${S}/mcp\u2028`,
    `\u0001\u00a0https://user:${S}@host.example/`,
    // a next-line, a zero-width space, a Mongolian vowel separator and C1 controls, which other readers strip too
    `\u0085https://user:${S}@host.example/`,
    `\u200bhttps://user:${S}@host.example/\u200b`,
    `\u180ehttps://user:${S}@host.example/`,
    `\u0080\u009fhttps://mcp.example.com/s/${S}/mcp\u0090`,
  ]) {
    // as a reader that strips controls and Unicode whitespace would use it
    expect(new URL(sent.replace(/^[\s\u0000-\u001f\u0080-\u009f\u200b\u180e]+|[\s\u0000-\u001f\u0080-\u009f\u200b\u180e]+$/g, '')).href, JSON.stringify(sent)).toContain(S.slice(0, 10));
    const out = redactBody({ mcp_servers: [{ type: 'url', name: 'x', url: sent }] });
    expect(out.redacted, JSON.stringify(sent)).toBe(true);
    expect(JSON.stringify(out.body), JSON.stringify(sent)).not.toContain(S.slice(0, 10));
  }
});

it('reports every value it blanked, so the same values can be scrubbed from the answer', () => {
  const body = {
    api_key: 'top-level-key-0123',
    credentials: { key: 'credentials-object-0123' },
    extra_headers: { 'X-Key': 'header-bag-value-0123' },
    mcp_servers: [{ type: 'url', name: 'x', url: 'https://user:userinfo-pass-0123@mcp.example.com/s/PathToken0123456789/sse?token=query-value-0123#frag-value-0123', authorization_token: 'mcp-auth-token-0123' }],
    tools: [{ type: 'mcp', server_label: 'b', server_url: 'https://mcp.example.com:99999/s/BadUrlToken0123456789/x?k=bad-url-query-0123' }],
  };
  const { removed } = redactBody(body);
  expect(removed).toEqual(
    expect.arrayContaining([
      'top-level-key-0123',
      'credentials-object-0123',
      'header-bag-value-0123',
      'userinfo-pass-0123',
      'PathToken0123456789',
      'query-value-0123',
      'frag-value-0123',
      'mcp-auth-token-0123',
      'BadUrlToken0123456789',
      'bad-url-query-0123',
    ]),
  );
  expect(redactBody({ model: 'm' }).removed).toEqual([]);
});

it('reports when there was nothing to blank, and survives bodies that are not objects', () => {
  const plain = { model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 't', input_schema: {} }] };
  expect(redactBody(plain)).toEqual({ body: plain, redacted: false, removed: [] });
  for (const odd of [null, 'text', 42, [1, 2]]) expect(redactBody(odd)).toEqual({ body: odd, redacted: false, removed: [] });
});

it('collects every credential value a request carried: bearer and other schemes, key headers, cookies and query values', () => {
  const found = credentialsIn(
    {
      authorization: 'Bearer sk-bearer-0123456789',
      'proxy-authorization': 'Basic dXNlcjpwYXNzd29yZA==',
      'x-api-key': 'sk-ant-0123456789',
      'api-key': 'azure-0123456789',
      'x-goog-api-key': 'AIza-0123456789',
      cookie: 'session=cookie-0123456789; theme=dark',
      'content-type': 'application/json',
    },
    '/chat/completions?api-version=2026-01-01&key=query-0123456789&sig=a%2Bb%3D0123456789',
  );
  expect(found).toEqual(
    expect.arrayContaining([
      'sk-bearer-0123456789',
      'dXNlcjpwYXNzd29yZA==',
      'sk-ant-0123456789',
      'azure-0123456789',
      'AIza-0123456789',
      'cookie-0123456789',
      'query-0123456789',
      'a%2Bb%3D0123456789',
      'a+b=0123456789',
    ]),
  );
  // harmless values, and values too short to be a key, are not collected
  for (const value of ['2026-01-01', 'dark', 'application/json', 'Bearer']) expect(found).not.toContain(value);
  expect(credentialsIn({ authorization: 'Bearer short', 'x-api-key': 'tiny' }, '/x?k=abc')).toEqual([]);
});

it('collects the value of every header but the few known to hold no secret: a gateway’s own credential headers too (review L-3)', () => {
  const found = credentialsIn(
    {
      'helicone-auth': 'Bearer sk-helicone-abcdef123456',
      'cf-aig-authorization': 'Bearer cfaig-token-123456789',
      'x-portkey-api-key': 'pk-1234567890abcdef',
      'openai-organization': 'org-ABCDEFGH12345678',
      'x-some-new-gateway': 'gw-secret-0123456789',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'accept-encoding': 'gzip, deflate, br, zstd',
      'user-agent': 'OpenAI/JS 6.10.0 node/26.12.0',
      'x-stainless-package-version': '6.10.0-beta',
      'x-stainless-runtime-version': 'v26.12.0-xyz',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'prompt-caching-2024-07-31',
      'x-depthchart-prompt': 'Summarise tickets',
    },
    '/chat/completions',
  );
  expect(found).toEqual(
    expect.arrayContaining(['Bearer sk-helicone-abcdef123456', 'sk-helicone-abcdef123456', 'cfaig-token-123456789', 'pk-1234567890abcdef', 'org-ABCDEFGH12345678', 'gw-secret-0123456789']),
  );
  for (const value of [
    'application/json',
    'application/json, text/event-stream',
    'gzip, deflate, br, zstd',
    'OpenAI/JS 6.10.0 node/26.12.0',
    '6.10.0-beta',
    'v26.12.0-xyz',
    '2023-06-01',
    'prompt-caching-2024-07-31',
    'Summarise tickets',
  ]) {
    expect(found).not.toContain(value);
  }
});

it('scrubs each secret wherever it appears, raw or as it reads inside a JSON string, and says whether it did', () => {
  const key = 'sk-has"quote\\and-slash-0123';
  const escaped = JSON.stringify(key).slice(1, -1);
  const value = {
    status: 401,
    body: { error: { message: `bad key ${key}` }, [key]: 'as a field name' },
    text: `data: {"error":"bad key ${escaped}"}`,
    list: ['clean', `${key}${key}`],
    n: 3,
  };
  const { value: out, scrubbed } = scrubSecrets(value, [key]);
  expect(scrubbed).toBe(true);
  const text = JSON.stringify(out);
  expect(text).not.toContain(escaped);
  expect(JSON.stringify(out)).toBe(
    JSON.stringify({
      status: 401,
      body: { error: { message: 'bad key REDACTED' }, REDACTED: 'as a field name' },
      text: 'data: {"error":"bad key REDACTED"}',
      list: ['clean', 'REDACTEDREDACTED'],
      n: 3,
    }),
  );
  // nothing found: the same value back
  expect(scrubSecrets(value, ['not-in-there-0123'])).toEqual({ value, scrubbed: false });
  expect(scrubSecrets(value, [])).toEqual({ value, scrubbed: false });
  // the longer of two overlapping secrets goes first, so no tail of it survives
  expect(scrubSecrets('x sk-abc-0123456789-tail', ['sk-abc-0123456789', 'sk-abc-0123456789-tail']).value).toBe('x REDACTED');
});

it('remembers the credentials it is given, in memory and up to a limit, with the extra values it is built with', () => {
  const secrets = createSecrets(() => ['replay-key-0123456789'], 3);
  secrets.remember(['app-a-0123456789', 'app-b-0123456789']);
  secrets.remember(['app-a-0123456789', 'app-c-0123456789', 'app-d-0123456789']);
  expect(secrets.values().sort()).toEqual(['app-a-0123456789', 'app-c-0123456789', 'app-d-0123456789', 'replay-key-0123456789']);
});

// ---- keys echoed in pieces (0.3.0, test F M1) ----------------------------------------

/** Test F's key: split in two halves, the first holds only 11 characters after its prefix. */
const SPLIT_KEY = 'sk-ant-APPKEYfake0123456789ABCDEFGHIJ';
const SPLIT_PROJ = 'sk-proj-APPKEYfake0123456789ABCDEFGHIJ';
const halves = (key: string) => [key.slice(0, Math.floor(key.length / 2)), key.slice(Math.floor(key.length / 2))];
/** Every run of 12 characters of a key after its prefix, none of which may be left. */
const runsOf = (body: string) => Array.from({ length: body.length - 11 }, (_, i) => body.slice(i, i + 12));

it('scrubs any run of 12 or more characters of a key’s body, and leaves the prefixes many keys share', () => {
  const key = 'sk-ant-api03-Zq7Lm2Xp9Rt4Vb8Nc1Hd6Kf3Js5Wg0Ya';
  const body = key.slice('sk-ant-api03-'.length);
  const value = {
    start: `invalid key ${key.slice(0, 13 + 15)}…`,
    middle: `…${body.slice(5, 22)}…`,
    end: `ends ${body.slice(-12)}`,
    short: `${body.slice(0, 11)} alone`,
  };
  const { value: out, scrubbed } = scrubSecrets(value, [key]);
  expect(scrubbed).toBe(true);
  expect(out.start).toBe('invalid key sk-ant-api03-REDACTED…');
  expect(out.middle).toBe('…REDACTED…');
  expect(out.end).toBe('ends REDACTED');
  // fewer than 12 characters of a body, with nothing next to them elsewhere: not a key
  expect(out.short).toBe(`${body.slice(0, 11)} alone`);
  for (const run of runsOf(body)) expect(JSON.stringify(out)).not.toContain(run);
});

it('scrubs a key split where neither piece reaches 12 characters of its body: two content blocks, two choices', () => {
  const [a, b] = halves(SPLIT_KEY);
  const anthropic = { content: [{ type: 'text', text: a }, { type: 'text', text: b }] };
  const [c, d] = halves(SPLIT_PROJ);
  const openai = { choices: [{ index: 0, message: { content: `A:${c}` } }, { index: 1, message: { content: `${d}:Z` } }] };
  for (const [value, key] of [
    [anthropic, SPLIT_KEY],
    [openai, SPLIT_PROJ],
  ] as const) {
    const { value: out, scrubbed } = scrubSecrets(value, [key]);
    expect(scrubbed).toBe(true);
    const text = JSON.stringify(out);
    // not even the first half's 11 characters after the prefix
    expect(text).not.toContain('APPKEYfake0');
    expect(text).not.toContain('123456789ABCDEFGHIJ');
    for (const run of runsOf(key.slice(key.indexOf('APP')))) expect(text).not.toContain(run);
  }
});

it('scrubs a key split across two events of a stream stored as raw text, and keeps the text around it', () => {
  const [a, b] = halves(SPLIT_PROJ);
  const raw = `data: {"choices":[{"delta":{"content":"${a}"}}]}\n\ndata: {"choices":[{"delta":{"content":"${b}"}}]}\n\ndata: {not json at all\n\n`;
  const { value: out } = scrubSecrets({ text: raw }, [SPLIT_PROJ]);
  expect(out.text).not.toContain('APPKEYfake0');
  expect(out.text).not.toContain('123456789ABCDEFGHIJ');
  expect(out.text).toContain('data: {"choices":[{"delta":{"content":"sk-proj-REDACTED"}}]}');
  expect(out.text).toContain('data: {not json at all');
});

it('leaves text that only shares short runs with a key, as the made-up keys of tests do', () => {
  const key = 'sk-openai-test-4f1d9a7c2b55';
  const value = { target: { provider: 'openai', model: 'fake-small' }, text: 'the openai-test suite ran on 4f1d9 machines' };
  expect(scrubSecrets(value, [key])).toEqual({ value, scrubbed: false });
});

// ---- round 2: floods a hostile upstream or a planted recording can hold (review M-2) ----

const FLOOD_KEY = 'sk-ant-APPKEYfake0123456789ABCDEFGHIJ';

it('scrubs a text that repeats one 12-character piece of a key 150,000 times in well under a second (review M-2)', () => {
  const text = 'APPKEYfake01 '.repeat(150_000);
  const started = performance.now();
  const { value, scrubbed } = scrubSecrets({ content: [{ type: 'text', text }] }, [FLOOD_KEY]);
  const ms = performance.now() - started;
  expect(scrubbed).toBe(true);
  expect(value.content[0].text).toBe('REDACTED '.repeat(150_000));
  expect(ms).toBeLessThan(1000);
});

it('scrubs 12,000 pairs of pieces that each want the other, quickly and in bounded memory, leaving neither (review M-2)', () => {
  const text = 'APPKEYfake0 1234567 '.repeat(12_000);
  const before = process.memoryUsage().heapUsed;
  const started = performance.now();
  const { value, scrubbed } = scrubSecrets({ content: [{ type: 'text', text }] }, [FLOOD_KEY]);
  const ms = performance.now() - started;
  const grew = process.memoryUsage().heapUsed - before;
  expect(scrubbed).toBe(true);
  expect(value.content[0].text).not.toMatch(/APPKEYfake0|1234567/);
  expect(ms).toBeLessThan(1000);
  expect(grew).toBeLessThan(300 * 1024 * 1024);
});

it('still pairs the two pieces of one key split in two, past many other anchors', () => {
  const noise = Array.from({ length: 200 }, (_, i) => `zz${String(i).padStart(4, '0')}qq`).join(' ');
  const { value } = scrubSecrets({ a: `${noise} sk-ant-APPKEYfake0`, b: '123456789ABCDEFGHIJ tail' }, [FLOOD_KEY]);
  expect(value.a).not.toContain('APPKEYfake0');
  expect(value.b).not.toContain('123456789ABCDEFGHIJ');
  expect(value.b).toContain('tail');
});

// ---- round 3, N-2: header values that are no secret --------------------------------

/** OpenRouter's and Helicone's own headers: a site, a title, an environment. */
const PLAIN_HEADERS = {
  'http-referer': 'https://www.mysite.example',
  'x-title': 'Customer Support Assistant',
  'helicone-property-environment': 'production',
};

it('takes a header’s value for a secret only when its name says so or the value looks like a key (round 3, N-2)', () => {
  const found = credentialsIn(
    {
      ...PLAIN_HEADERS,
      'helicone-auth': 'Bearer sk-helicone-abcdef123456',
      'cf-aig-authorization': 'Bearer cfaig-token-123456789',
      'x-portkey-api-key': 'pk-1234567890abcdef',
      'x-session-id': 'sess-01HV5Z',
      'x-request-trace': '8f3c2a1b9d7e6f5a4b3c',
      'x-app-name': 'my-long-app-name-without-digits',
    },
    '/chat/completions',
  );
  for (const value of Object.values(PLAIN_HEADERS)) expect(found).not.toContain(value);
  expect(found).not.toContain('my-long-app-name-without-digits');
  expect(found).toEqual(expect.arrayContaining(['sk-helicone-abcdef123456', 'cfaig-token-123456789', 'pk-1234567890abcdef', 'sess-01HV5Z', '8f3c2a1b9d7e6f5a4b3c']));
});

it('never looks for pieces of a secret that is no random key: a 5,000-line answer is left as it is (round 3, N-2)', () => {
  const lines = Array.from(
    { length: 5000 },
    (_, i) => `Line ${i}: as the Customer Support Assistant of our production store at www.mysite.example, see https://docs.python.org/3/ for more.`,
  );
  const answer = { content: [{ type: 'text', text: lines.join('\n') }] };
  // low-entropy values someone might still pass as secrets: no 12-character run of them is a piece of anything
  const { value, scrubbed } = scrubSecrets(answer, ['https://www.mysite.example/support', 'Customer Support Assistant team', 'production-environment']);
  expect(scrubbed).toBe(false);
  expect(value).toBe(answer);
});

// the integration re-check of N-2, as revised by the security review: credential stems anywhere in
// a name still count (deny by default), apart from a few known harmless names, which, like every
// other header, count only when their value looks like a key
const REVIEWER_HEADERS = {
  'helicone-session-name': 'Customer Support Chat',
  'helicone-session-path': '/support/billing',
  'x-api-version': '2024-10-21',
  'idempotency-key': 'retry-of-order-1234',
};
const REVIEWER_PROMPT = 'Customer Support Chat for /support/billing as of 2024-10-21. Handle retry-of-order-1234 carefully.';

it('takes a header for a credential by a credential stem in its name, but a few harmless names only by a value that looks like a key (integration)', () => {
  const found = credentialsIn(
    {
      ...REVIEWER_HEADERS,
      'openai-organization': 'org-team-analytics',
      // a credential stem anywhere in the name
      'helicone-auth': 'Bearer sk-helicone-abcdef123456',
      'cf-aig-authorization': 'Bearer cfaig-token-123456789',
      'x-portkey-api-key': 'pk-1234567890abcdef',
      'x-authtoken-v2': 'short-tok-1',
      'x-session-token': 'sess-tok-01',
      'x-session-token-id': 'sess-tok-02',
      'x-session-id': 'sess-01HV5Z',
      'x-bearer': 'bearer-value-1',
      'x-my-api-key': 'my-api-value',
      'x-apikey': 'plainvalue1',
      'x-client-key': 'client-k-1',
      my_client_secret: 'hunter-two-x',
      'x-db-password': 'swordfish!',
      'x-upstream-signature': 'sig-abcd-1',
      'x-tenant-credential': 'cred-abc',
      // any other header, and a harmless name, counts when its value looks like a key
      'x-request-trace': '8f3c2a1b9d7e6f5a4b3c',
    },
    '/chat/completions',
  );
  for (const value of [...Object.values(REVIEWER_HEADERS), 'org-team-analytics']) expect(found, value).not.toContain(value);
  expect(found).toEqual(
    expect.arrayContaining([
      'sk-helicone-abcdef123456',
      'cfaig-token-123456789',
      'pk-1234567890abcdef',
      'short-tok-1',
      'sess-tok-01',
      'sess-tok-02',
      'sess-01HV5Z',
      'bearer-value-1',
      'my-api-value',
      'plainvalue1',
      'client-k-1',
      'hunter-two-x',
      'swordfish!',
      'sig-abcd-1',
      'cred-abc',
      '8f3c2a1b9d7e6f5a4b3c',
    ]),
  );
  // words and short numbers pass for no key only in those harmless headers: anywhere else a long
  // value of letters and digits is a key, however readable its fragments
  const unlisted = credentialsIn({ 'x-custom': 'sk-live-orderdata-202412', 'x-trace-note': 'order-data-2024-live' }, '/x');
  expect(unlisted).toEqual(expect.arrayContaining(['sk-live-orderdata-202412', 'order-data-2024-live']));
  // an idempotency key or a Helicone session id that is random is a secret by its value
  const random = credentialsIn({ 'idempotency-key': '3f2a6c1e-9b7d-4e21-8a5f-0c6d2b9e1a74', 'helicone-session-id': '9b7d4e21-8a5f-4c6d-a2b9-e1a743f2a6c1' }, '/x');
  expect(random).toEqual(expect.arrayContaining(['3f2a6c1e-9b7d-4e21-8a5f-0c6d2b9e1a74', '9b7d4e21-8a5f-4c6d-a2b9-e1a743f2a6c1']));
  // the reviewer's prompt, with the app's key known too, is left as it is
  const secrets = credentialsIn({ ...REVIEWER_HEADERS, authorization: 'Bearer sk-proj-APPKEYfakeOPENAI0123456789abcdefgh' }, '/chat/completions');
  const prompt = { messages: [{ role: 'user', content: REVIEWER_PROMPT }] };
  expect(scrubSecrets(prompt, secrets)).toMatchObject({ value: prompt, scrubbed: false });
});
