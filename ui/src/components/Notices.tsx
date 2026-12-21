import { createContext, useContext } from 'react';
import { isFromRepositoryNotice } from '../trust';
import { Notice } from './Notice';

export interface NoticeItem {
  id: number;
  level: 'error' | 'info';
  message: string;
}

/** What the server reported while the page was open, and how to dismiss one. The app provides it; the top bar shows it. */
export const NoticesContext = createContext<{ notices: NoticeItem[]; dismiss: (id: number) => void }>({
  notices: [],
  dismiss: () => undefined,
});

/**
 * The notices, newest last, each a quiet line under the top bar. `hide`: the ones a screen says
 * itself (the Status page, the recordings the folder came with). That one links to the Status page.
 */
export function Notices({ hide }: { hide?: (message: string) => boolean }) {
  const { notices: all, dismiss } = useContext(NoticesContext);
  const notices = hide ? all.filter((notice) => !hide(notice.message)) : all;
  if (notices.length === 0) return null;
  return (
    <ul className="notices" aria-live="polite">
      {notices.map((notice) => (
        <li key={notice.id}>
          <Notice
            level={notice.level}
            announce={false}
            onDismiss={() => dismiss(notice.id)}
            action={isFromRepositoryNotice(notice.message) ? <a href="#/status">Status page</a> : undefined}
          >
            {notice.message}
          </Notice>
        </li>
      ))}
    </ul>
  );
}
