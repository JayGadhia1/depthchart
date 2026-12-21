// Which failed answers stop a run from sending more to a model: those that say the key, the
// account or the region cannot be used with it, so that every further request would be refused
// the same way. Read from the provider's own error type, code or reason, never a bare status: a
// gateway's 403 for one call's content, say, stops nothing, and the other calls are still sent.

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Anthropic's error types for a key that is not accepted, or not allowed this model. */
const ANTHROPIC_TYPES = new Set(['authentication_error', 'permission_error']);

/** OpenAI's error codes (and types) for a key not accepted, an account out of quota, a region not served. */
const OPENAI_CODES = new Set(['invalid_api_key', 'insufficient_quota', 'unsupported_country_region_territory', 'account_deactivated']);

/** Google's reasons for a key not accepted or blocked, or an API not enabled for the key's project. */
const GOOGLE_REASONS = /^(API_KEY_[A-Z_]+|SERVICE_DISABLED|CONSUMER_SUSPENDED|CONSUMER_INVALID)$/;

function parse(text: string | undefined): unknown {
  if (typeof text !== 'string') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Whether a failed answer says this run's key or account cannot be used with the model. Any 401
 * does: the request was not authenticated, whatever it held. Otherwise only the provider's word:
 * Anthropic's `authentication_error` or `permission_error`, or its 400 for a credit balance too low; OpenAI's `invalid_api_key`,
 * `insufficient_quota` or `unsupported_country_region_territory`; Google's `UNAUTHENTICATED`, a
 * key reason such as `API_KEY_INVALID` (which Google sends with a 400), or a location it does not
 * serve.
 */
export function refusesKey(httpStatus: number, body: string | undefined): boolean {
  if (httpStatus === 401) return true;
  const parsed = parse(body);
  const error = isObject(parsed) && isObject(parsed.error) ? parsed.error : undefined;
  if (!error) return false;
  const { type, code, status, message } = error;
  if (typeof type === 'string' && (ANTHROPIC_TYPES.has(type) || OPENAI_CODES.has(type))) return true;
  if (typeof code === 'string' && OPENAI_CODES.has(code)) return true;
  if (status === 'UNAUTHENTICATED') return true;
  // Anthropic answers an account out of credit with a 400 that says so
  if (type === 'invalid_request_error' && typeof message === 'string' && /credit balance is too low/i.test(message)) return true;
  const reasons = (Array.isArray(error.details) ? error.details : []).flatMap((detail) => (isObject(detail) && typeof detail.reason === 'string' ? [detail.reason] : []));
  if ((status === 'INVALID_ARGUMENT' || status === 'PERMISSION_DENIED') && reasons.some((reason) => GOOGLE_REASONS.test(reason))) return true;
  return status === 'FAILED_PRECONDITION' && typeof message === 'string' && /location is not supported/i.test(message);
}
