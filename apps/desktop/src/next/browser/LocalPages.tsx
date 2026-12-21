import { useCallback, type ReactNode } from 'react';
import { OpenLocalPage } from '../../hooks';
import { isLocal, useHostDirectory } from '../../hosts';
import type { Thread } from '../../types';
import { useApp } from '../data/store';
import { openBrowser } from './tab';

/**
 * Opens the `localhost` links of `thread`'s conversation beside it. Not those of a thread on
 * another computer, whose `localhost` is not this one, nor where Settings sends every web link to
 * the default browser.
 */
export function LocalPages({ thread, children }: { thread: Thread; children: ReactNode }) {
  const here = useHostDirectory((hosts) => isLocal(thread, hosts));
  const outside = useApp((state) => state.config.webLinks?.defaultBrowser === true);
  const id = thread.id;
  const open = useCallback((url: string) => openBrowser(id, url), [id]);
  return <OpenLocalPage value={here && !outside ? open : undefined}>{children}</OpenLocalPage>;
}
