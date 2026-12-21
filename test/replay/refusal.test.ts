import { expect, it } from 'vitest';
import { refusesKey } from '../../src/replay/refusal.js';

// Which answers stop a run from sending more to a model: the key, the account or the region is
// refused, by the provider's own error type, never a bare status (round 2, L4 and L5).

const body = (value: unknown) => JSON.stringify(value);

it('stops on any 401: the request was not authenticated, whatever it held', () => {
  expect(refusesKey(401, undefined)).toBe(true);
  expect(refusesKey(401, '<html>Unauthorized</html>')).toBe(true);
});

it('stops on Anthropic’s authentication and permission errors', () => {
  expect(refusesKey(403, body({ type: 'error', error: { type: 'permission_error', message: 'Your API key does not have permission to use the specified resource.' } }))).toBe(true);
  expect(refusesKey(401, body({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }))).toBe(true);
});

it('stops on Anthropic’s credit balance too low: every further request is refused the same way (round 3)', () => {
  const low = { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.' } };
  expect(refusesKey(400, body(low))).toBe(true);
});

it('stops on OpenAI’s invalid key, used-up quota and unsupported region', () => {
  expect(refusesKey(429, body({ error: { message: 'You exceeded your current quota', type: 'insufficient_quota', code: 'insufficient_quota' } }))).toBe(true);
  expect(refusesKey(403, body({ error: { message: 'Country, region, or territory not supported', type: 'request_forbidden', code: 'unsupported_country_region_territory' } }))).toBe(true);
  expect(refusesKey(400, body({ error: { message: 'Incorrect API key provided', type: 'invalid_request_error', code: 'invalid_api_key' } }))).toBe(true);
});

it('stops on Google’s invalid key (a 400), a blocked key and an unsupported location', () => {
  const invalid = { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID', domain: 'googleapis.com' }] } };
  expect(refusesKey(400, body(invalid))).toBe(true);
  expect(refusesKey(403, body({ error: { code: 403, message: 'blocked', status: 'PERMISSION_DENIED', details: [{ reason: 'API_KEY_SERVICE_BLOCKED' }] } }))).toBe(true);
  expect(refusesKey(403, body({ error: { code: 403, message: 'disabled', status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } }))).toBe(true);
  expect(refusesKey(400, body({ error: { code: 400, message: 'User location is not supported for the API use.', status: 'FAILED_PRECONDITION' } }))).toBe(true);
});

it('does not stop for what one call held: a content policy, a bad argument, a 429 for the rate, a bare 403', () => {
  expect(refusesKey(403, body({ error: { message: 'Request blocked by content policy' } }))).toBe(false);
  expect(refusesKey(403, undefined)).toBe(false);
  expect(refusesKey(400, body({ error: { code: 400, message: 'Invalid JSON payload', status: 'INVALID_ARGUMENT', details: [{ reason: 'BAD_REQUEST' }] } }))).toBe(false);
  expect(refusesKey(400, body({ error: { message: 'max_tokens is too large', type: 'invalid_request_error', code: null } }))).toBe(false);
  expect(refusesKey(429, body({ error: { message: 'Rate limit reached', type: 'requests', code: 'rate_limit_exceeded' } }))).toBe(false);
  expect(refusesKey(403, body({ error: { code: 403, message: 'not allowed', status: 'PERMISSION_DENIED' } }))).toBe(false);
  expect(refusesKey(500, 'not json')).toBe(false);
});
