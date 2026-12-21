import type { Thread } from '../../types';
import { supportsInternalBrowser } from '../../workspace';
import { BROWSER, useBeside } from '../artifacts/beside';
import { useFolded } from '../data/panels';
import { Icon } from '../ui/icons';
import { toggleBrowser } from './tab';

/** Opens and closes the browser beside a thread, from its header. */
export function BrowserButton({ thread }: { thread: Thread }) {
  const beside = useBeside(thread.id) === BROWSER;
  const folded = useFolded('artifact');
  if (!supportsInternalBrowser()) return null;
  const on = beside && !folded;
  const label = on ? 'Close the browser' : 'Open the browser';
  return (
    <button
      className={`sq-btn web-btn${on ? ' is-on' : ''}`}
      type="button"
      aria-label={label}
      aria-pressed={on}
      title={label}
      onClick={() => toggleBrowser(thread.id)}
    >
      <Icon name="globe" size={16} />
    </button>
  );
}
