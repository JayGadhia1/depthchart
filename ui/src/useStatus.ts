import { useEffect, useRef, useState } from 'react';
import type { StatusInfo } from '../../src/shared/types';
import { api } from './api';
import { errorText } from './format';
import { createRefetcher, type Refetcher } from './run';

/** Fetched at least this often while nothing happens. */
const QUIET_MS = 10_000;

/**
 * GET /api/status, fetched again whenever `changes` changes (a call arriving, a run
 * starting or ending, a notice), and every 10 seconds while nothing does; at most once a
 * second and never two at once. The server only reports what it counted: asking sends
 * nothing on.
 */
export function useStatus(changes: string): { status: StatusInfo | null; error: string } {
  const [status, setStatus] = useState<StatusInfo | null>(null);
  const [error, setError] = useState('');
  const refetcher = useRef<Refetcher | null>(null);
  const first = useRef(true);

  useEffect(() => {
    let current = true;
    const refetch = createRefetcher(
      () =>
        api.status().then(
          (next) => {
            if (current) (setStatus(next), setError(''));
          },
          (err) => {
            if (current) setError(errorText(err));
          },
        ),
      1000,
      QUIET_MS,
    );
    refetcher.current = refetch;
    refetch.load();
    refetch.watch(true);
    return () => {
      current = false;
      refetch.stop();
    };
  }, []);

  useEffect(() => {
    // the first fetch is the one above
    if (first.current) {
      first.current = false;
      return;
    }
    refetcher.current?.poke();
  }, [changes]);

  return { status, error };
}
