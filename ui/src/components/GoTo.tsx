import { useEffect, useId, useState, type KeyboardEvent } from 'react';
import type { GroupSummary, RunFile } from '../../../src/shared/types';
import { goToResults, type GoToItem } from '../goto';
import { Dialog } from './Dialog';
import { Icon } from './Icon';

/**
 * "Go to prompt or run": type to narrow the list, arrow keys to move, Enter to go,
 * Escape to close. What matches and in what order is decided in goto.ts.
 */
export function GoTo({ prompts, runs, onClose }: { prompts: readonly GroupSummary[]; runs: readonly RunFile[]; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();
  const results = goToResults(prompts, runs, query, new Date());
  const at = Math.min(active, Math.max(0, results.length - 1));

  useEffect(() => {
    document.getElementById(`${listId}-${at}`)?.scrollIntoView({ block: 'nearest' });
  }, [at, listId]);

  const go = (item: GoToItem | undefined) => {
    if (!item) return;
    window.location.hash = item.href;
    onClose();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (results.length === 0) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((at + step + results.length) % results.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      go(results[at]);
    }
  };

  return (
    <Dialog label="Go to prompt or run" className="goto" closeOnScrim onClose={onClose}>
      <div className="goto-input">
        <Icon name="search" />
        <input
          data-autofocus
          role="combobox"
          aria-label="Go to prompt or run"
          aria-expanded={results.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={results.length > 0 ? `${listId}-${at}` : undefined}
          placeholder="Go to prompt or run"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      {results.length > 0 ? (
        <ul id={listId} className="goto-list" role="listbox" aria-label="Prompts and runs">
          {results.map((item, index) => (
            <li
              key={`${item.kind}:${item.id}`}
              id={`${listId}-${index}`}
              className="row"
              role="option"
              aria-selected={index === at}
              // keep the focus in the input; the click still goes
              onMouseDown={(event) => event.preventDefault()}
              onMouseMove={() => setActive(index)}
              onClick={() => go(item)}
            >
              <span className="kind">{item.kind === 'prompt' ? 'Prompt' : 'Run'}</span>
              <span className="n">{item.name}</span>
              {item.notHere && <span className="not-here">not recorded here</span>}
              <span className="c">{item.meta}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="goto-empty">{query.trim() ? `Nothing matches “${query.trim()}”.` : 'Nothing recorded yet.'}</p>
      )}
    </Dialog>
  );
}
