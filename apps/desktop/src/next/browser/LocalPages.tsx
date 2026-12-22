import { useCallback, type ReactNode } from 'react';
import { OpenLocalPage } from '../../hooks';
import { fileHost, isLocal, useHostDirectory } from '../../hosts';
import { openWebUrl } from '../../openLink';
import { reportUnscoped } from '../../report';
import type { Thread } from '../../types';
import { useApp } from '../data/store';
import { wayTo } from './elsewhere';
import { openBrowser } from './tab';

/**
 * Opens the `localhost` links of `thread`'s conversation beside it, those of a thread on another
 * computer among them: its `localhost` is that computer's, and the page comes over the link.
 * Where Settings sends every web link to the default browser, so do these.
 */
export function LocalPages({ thread, children }: { thread: Thread; children: ReactNode }) {
  const here = useHostDirectory((hosts) => isLocal(thread, hosts));
  const host = useHostDirectory((hosts) => fileHost(thread, hosts));
  const outside = useApp((state) => state.config.webLinks?.defaultBrowser === true);
  const id = thread.id;
  const open = useCallback(
    (url: string) => {
      if (!outside || !host) return openBrowser(id, url, host);
      const { origin } = new URL(url);
      void wayTo(host, origin)
        .then((way) =>
          // One that can't be opened there says why beside the chat.
          way ? openWebUrl(way + url.slice(origin.length)) : openBrowser(id, url, host),
        )
        .catch((error: unknown) => {
          openBrowser(id, url, host);
          reportUnscoped(error);
        });
    },
    [id, host, outside],
  );
  return <OpenLocalPage value={outside && here ? undefined : open}>{children}</OpenLocalPage>;
}
