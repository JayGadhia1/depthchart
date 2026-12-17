import type { ServerEvent } from '../shared/types.js';

export interface EventHub {
  emit(e: ServerEvent): void;
  /** Returns a function that stops the subscription. */
  subscribe(fn: (e: ServerEvent) => void): () => void;
}

export function createEventHub(): EventHub {
  const listeners = new Set<(e: ServerEvent) => void>();
  return {
    emit(e) {
      for (const listener of listeners) {
        try {
          listener(e);
        } catch {
          // one broken listener must not stop the others
        }
      }
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
  };
}
