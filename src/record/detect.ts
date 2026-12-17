import type { EndpointKind, Provider } from '../shared/types.js';

/**
 * Which recorded endpoint a request is, or null for everything Depth Chart only
 * forwards (embeddings, model lists, token counting, file uploads, …).
 */
export function detectKind(provider: Provider, method: string, pathname: string): EndpointKind | null {
  if (method !== 'POST') return null;
  if (provider === 'openai') {
    // nested paths too, for example Azure's /deployments/<name>/chat/completions
    if (pathname.endsWith('/chat/completions')) return 'openai.chat';
    if (pathname.endsWith('/responses')) return 'openai.responses';
    return null;
  }
  return pathname.endsWith('/v1/messages') ? 'anthropic.messages' : null;
}
