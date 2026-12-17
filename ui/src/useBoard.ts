import { useEffect, useRef, useState } from 'react';
import type { BoardRow } from '../../src/shared/types';
import { api } from './api';
import { errorText } from './format';
import { createRefetcher, type Refetcher } from './run';

/**
 * GET /api/board, fetched again whenever `changes` changes (a recording arrived, a run
 * started or ended), at most once a second and never two at once. `rows` is null until
 * the first answer.
 */
export function useBoard(changes: string): { rows: BoardRow[] | null; error: string } {
  const [rows, setRows] = useState<BoardRow[] | null>(null);
  const [error, setError] = useState('');
  const refetcher = useRef<Refetcher | null>(null);
  const first = useRef(true);

  useEffect(() => {
    let current = true;
    const refetch = createRefetcher(() =>
      api.board().then(
        (board) => {
          if (current) (setRows(board.rows), setError(''));
        },
        (err) => {
          if (current) setError(errorText(err));
        },
      ),
    );
    refetcher.current = refetch;
    refetch.load();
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

  return { rows, error };
}
