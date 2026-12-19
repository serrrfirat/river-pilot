import { useEffect } from 'react';
import { speak, stopSpeaking, useCanSpeak, useSpeaking } from './speech';

/**
 * Reads an artifact aloud with the computer's voices, or the text selected
 * in it; pressed again, or while the artifact's page is speaking, it stops.
 * Absent where the computer has no voice. Leaving the artifact stops it.
 */
export function ReadAloudButton({
  owner,
  lines,
  selection,
  language,
}: {
  /** The artifact's id: the reading this button starts and stops. */
  owner: string;
  /** The artifact's words, asked for only when the reading starts. */
  lines(): string[];
  /** Text selected in the artifact, read instead of the whole of it. */
  selection?: string;
  language?: string;
}) {
  const available = useCanSpeak();
  const speaking = useSpeaking(owner);
  useEffect(() => () => void stopSpeaking(owner), [owner]);
  if (!available) return null;
  const chosen = selection?.trim();
  const label = speaking ? 'Stop reading' : chosen ? 'Read the selection aloud' : 'Read aloud';
  return (
    <button
      type="button"
      className={`brief-bar-icon read-aloud${speaking ? ' active' : ''}`}
      aria-label={label}
      aria-pressed={speaking}
      title={label}
      onClick={() => {
        if (speaking) {
          stopSpeaking(owner);
          return;
        }
        speak(owner, chosen ? [chosen] : lines(), { language }).catch((error: unknown) =>
          console.debug('reading an artifact aloud', error),
        );
      }}
    >
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <path
          d="M2.5 6.2h2.2L8 3.4v9.2L4.7 9.8H2.5Z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
        <path
          className="read-aloud-wave"
          d="M10.4 6.1a2.6 2.6 0 0 1 0 3.8"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
        <path
          className="read-aloud-wave read-aloud-wave-far"
          d="M12.2 4.3a5.2 5.2 0 0 1 0 7.4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>
    </button>
  );
}
