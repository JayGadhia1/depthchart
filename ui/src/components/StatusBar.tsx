import type { AppState } from '../../../src/shared/types';
import { feedbackHref, formatBytes, hostOf, plural } from '../format';
import { cx } from './cx';

/**
 * The status bar along the bottom. Its first item is the recording state, and is also
 * the Pause/Resume control; the state's word is read out when it changes. Then where
 * Depth Chart listens, what it holds, where each provider's calls are sent, the version,
 * and Feedback: GitHub's bug form in a new tab, told nothing of this page.
 */
export function StatusBar({ state, stopped = false, onToggleRecording }: { state: AppState | null; stopped?: boolean; onToggleRecording: () => void }) {
  if (!state) return <footer className="status" />;
  const { recording } = state;
  // the server has stopped: nothing is recorded, and nothing here may look live
  if (stopped) {
    return (
      <footer className="status">
        <span className="rec-toggle">
          <span className="dot paused" aria-hidden="true" />
          <b aria-live="polite">Stopped</b>
        </span>
        <span>127.0.0.1:{state.port} is not answering</span>
        <span className="sp" />
        <span>Depth Chart {state.version}</span>
      </footer>
    );
  }
  const openai = hostOf(state.upstreams.openai);
  const anthropic = hostOf(state.upstreams.anthropic);
  return (
    <footer className="status">
      <button type="button" className="rec-toggle" onClick={onToggleRecording} title={recording ? 'Pause recording' : 'Resume recording'}>
        <span className={cx('dot', recording ? 'rec' : 'paused')} aria-hidden="true" />
        <b aria-live="polite">{recording ? 'Recording' : 'Paused'}</b>
        <span className="visually-hidden">{recording ? ', press to pause' : ', press to resume'}</span>
      </button>
      <span>127.0.0.1:{state.port}</span>
      <span>{plural(state.calls, 'call')}</span>
      <span>{formatBytes(state.bytes)} on disk</span>
      <span className="sp" />
      {openai && <span>OpenAI to {openai}</span>}
      {anthropic && <span>Anthropic to {anthropic}</span>}
      <span>Depth Chart {state.version}</span>
      <a href={feedbackHref(state.version)} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" title="Report a bug on GitHub (opens a new tab)">
        Feedback
      </a>
    </footer>
  );
}
