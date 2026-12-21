import { invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import { BrowserPage } from '../../BrowserPage';
import { devServerUrl } from '../../devServer';
import { isLocal, useHostDirectory } from '../../hosts';
import { isMac } from '../../keys';
import { loopbackUrl } from '../../loopback';
import { openWebUrl } from '../../openLink';
import { reportUnscoped } from '../../report';
import type { Item, Thread } from '../../types';
import { SideFrame } from '../artifacts/SideFrame';
import { setFolded } from '../data/panels';
import { transcripts } from '../data/store';
import { Icon } from '../ui/icons';
import { closeBrowser, openBrowser, patchTab, useTab, type Tab } from './tab';

/** Whether a server on this computer answers at `url`; one that can't be asked is taken to. */
const answers = (url: string) =>
  invoke<boolean>('local_page_answers', { url }).catch((error: unknown) => {
    console.debug('asking a local server:', error);
    return true;
  });

/** How many of a thread's newest items are looked at for a server it started. */
const LOOKED_AT = 200;
const OFFERED = 3;

/** The local servers a thread's newest finished commands announced, the latest first. */
export function serversOf(items: readonly Item[]): string[] {
  const urls = new Set<string>();
  for (const item of items.slice(-LOOKED_AT).reverse()) {
    const url = devServerUrl(item);
    if (url) urls.add(url);
    if (urls.size === OFFERED) break;
  }
  return [...urls];
}

/** An address as it reads without its scheme: `localhost:5173/about`. */
const short = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/$/, '');

/**
 * The classic app's browser, beside a conversation in the place an artifact opens: one page, its
 * address, and the way out to the user's own browser.
 */
export function BrowserPane({ thread }: { thread: Thread }) {
  const tab = useTab(thread.id);
  // The pane was left on the browser, but its page is gone: it opens on an empty one.
  useEffect(() => {
    if (!tab) openBrowser(thread.id);
  }, [tab, thread.id]);
  return (
    <SideFrame
      label={tab?.title || (tab?.url && short(tab.url)) || 'Browser'}
      noun="browser"
      onClose={() => closeBrowser(thread.id)}
    >
      {tab && <Web key={tab.id} thread={thread} tab={tab} />}
    </SideFrame>
  );
}

function Web({ thread, tab }: { thread: Thread; tab: Tab }) {
  const local = loopbackUrl(tab.url);
  const origin = local && new URL(local).origin;
  /** The local server that did not answer: the web view would show only a blank page for it. */
  const [silent, setSilent] = useState<string>();
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!origin) return;
    let left = false;
    void answers(origin).then((there) => {
      if (!left) setSilent(there ? undefined : origin);
    });
    return () => {
      left = true;
    };
  }, [origin]);
  const stopped = !!origin && silent === origin;
  const retry = () => {
    if (!origin || asking) return;
    setAsking(true);
    void answers(origin).then((there) => {
      setAsking(false);
      // A new page, as the one that found no server has nothing in it to load again.
      if (there) {
        const { url } = tab;
        closeBrowser(thread.id);
        openBrowser(thread.id, url);
      }
    });
  };
  return (
    <BrowserPage
      tab={tab}
      active={!stopped}
      update={(patch) => patchTab(thread.id, tab.id, patch)}
      fail={reportUnscoped}
      actions={
        <span className="rec-acts">
          <button
            className="sq-btn"
            type="button"
            aria-label="Open in your default browser"
            title="Open in your default browser"
            disabled={!tab.url}
            onClick={() => void openWebUrl(tab.url).catch(reportUnscoped)}
          >
            <Icon name="external" size={15} />
          </button>
          <button
            className="sq-btn"
            type="button"
            aria-label="Fold the browser away"
            title={`Fold away (${isMac() ? '⌘⌥B' : 'Ctrl Alt B'})`}
            data-fold
            onClick={() => setFolded('artifact', true)}
          >
            <Icon name="panelRightClose" size={16} />
          </button>
          <button
            className="sq-btn"
            type="button"
            aria-label="Close the browser"
            title="Close"
            onClick={() => closeBrowser(thread.id)}
          >
            <Icon name="x" size={16} stroke={2} />
          </button>
        </span>
      }
    >
      {stopped ? (
        <div className="web-note" role="status">
          <b>Nothing is running at {short(origin)}</b>
          <p>Its server may have stopped. Ask this thread to start it again.</p>
          <button
            className="btn sm ring"
            type="button"
            aria-disabled={asking || undefined}
            onClick={retry}
          >
            <Icon name="refresh" size={14} />
            {asking ? 'Trying…' : 'Try again'}
          </button>
        </div>
      ) : tab.url ? undefined : (
        <Blank thread={thread} />
      )}
    </BrowserPage>
  );
}

/** A browser with no page yet: the local servers this thread started that still answer. */
function Blank({ thread }: { thread: Thread }) {
  const here = useHostDirectory((hosts) => isLocal(thread, hosts));
  const [servers, setServers] = useState<string[]>([]);
  useEffect(() => {
    if (!here) return;
    let left = false;
    const urls = serversOf(transcripts.get(thread.id).items);
    void Promise.all(urls.map(answers)).then((there) => {
      if (!left) setServers(urls.filter((_, index) => there[index]));
    });
    return () => {
      left = true;
    };
  }, [here, thread.id]);
  return (
    <div className="web-note">
      <p>
        {servers.length
          ? 'Type an address, or open what this thread has running.'
          : 'Type an address to open it here, beside the conversation.'}
      </p>
      {servers.map((url) => (
        <button
          key={url}
          className="btn sm ring"
          type="button"
          onClick={() => openBrowser(thread.id, url)}
        >
          <Icon name="globe" size={14} />
          {short(url)}
        </button>
      ))}
    </div>
  );
}
