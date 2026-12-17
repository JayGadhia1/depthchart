import { createContext, useContext } from 'react';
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

/** The notices, newest last, each a quiet line under the top bar. */
export function Notices() {
  const { notices, dismiss } = useContext(NoticesContext);
  if (notices.length === 0) return null;
  return (
    <ul className="notices" aria-live="polite">
      {notices.map((notice) => (
        <li key={notice.id}>
          <Notice level={notice.level} announce={false} onDismiss={() => dismiss(notice.id)}>
            {notice.message}
          </Notice>
        </li>
      ))}
    </ul>
  );
}
