import { useEffect, useRef, useState } from 'react';
import { browserCall, BrowserPage } from '../../BrowserPage';
import { devServerUrl } from '../../devServer';
import { fileHost, useHostDirectory } from '../../hosts';
import { isMac } from '../../keys';
import { loopbackUrl } from '../../loopback';
import { openWebUrl } from '../../openLink';
import { reportUnscoped } from '../../report';
import type { Item, Thread } from '../../types';
import { SideFrame } from '../artifacts/SideFrame';
import { setFolded } from '../data/panels';
import { transcripts } from '../data/store';
import { Item as MenuItem } from '../pages/ThreadMenu';
import { useDismiss } from '../ui/dismiss';
import { Icon } from '../ui/icons';
import { useWhere } from '../ui/ThreadHost';
import { answers, answersOn, useElsewhere, type Standing } from './elsewhere';
import {
  awaitsSignIns,
  findBrowsers,
  keepInStep,
  useSignInLink,
  useSignInsDenied,
} from './signIns';
import { SignInsSheet } from './SignInsSheet';
import {
  closeBrowser,
  hereUrl,
  isElsewhere,
  keepOutside,
  openBrowser,
  patchTab,
  thereUrl,
  useTab,
  type Tab,
} from './tab';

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

/** How long a page waits for sign-ins before it opens, or loads again, without them. */
const WAIT_MS = 1500;

const within = <T,>(work: Promise<T>) =>
  Promise.race([
    work,
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), WAIT_MS)),
  ]);

const loadAgain = (id: string) =>
  void browserCall('browser_step', id, { steps: 0 }).catch(reportUnscoped);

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
      label={tab?.title || (tab?.url && short(thereUrl(tab))) || 'Browser'}
      noun="browser"
      onClose={() => closeBrowser(thread.id)}
    >
      {tab && <Web key={tab.id} thread={thread} tab={tab} />}
    </SideFrame>
  );
}

function Web({ thread, tab }: { thread: Thread; tab: Tab }) {
  const local = loopbackUrl(tab.url);
  const away = isElsewhere(tab);
  /** The computer the thread runs on, when that is not this one: `localhost` means its own. */
  const host = useHostDirectory((hosts) => fileHost(thread, hosts));
  const { standing, retry: reachAgain } = useElsewhere(thread.id, tab);
  const where = useWhere(thread);
  // Another computer's page is asked after there: the way to it always answers here.
  const origin = away ? undefined : local && new URL(local).origin;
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
  const [waiting, setWaiting] = useState(awaitsSignIns);
  const [choosing, setChoosing] = useState(false);
  const link = useSignInLink();
  const url = useRef(tab.url);
  useEffect(() => {
    url.current = tab.url;
  });
  useEffect(() => {
    let left = false;
    const work = keepInStep(url.current);
    void within(work).then((came) => {
      if (left) return;
      setWaiting(false);
      // The page opened without them: it loads again once they are here.
      if (came === undefined)
        void work.then((reload) => {
          if (reload && !left) loadAgain(tab.id);
        });
    });
    // Back from the user's browser, perhaps from signing in there. The page is left as it is.
    const onFocus = () => void keepInStep(url.current);
    window.addEventListener('focus', onFocus);
    return () => {
      left = true;
      window.removeEventListener('focus', onFocus);
    };
  }, [tab.id]);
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
  // A local page needs no sign-in of the user's.
  const held = waiting && !local && !!tab.url;
  return (
    <>
      <BrowserPage
        tab={tab}
        active={!stopped && !held && !(away && standing !== 'open')}
        names={
          away ? { show: (url) => thereUrl(tab, url), read: (url) => hereUrl(tab, url) } : undefined
        }
        takes={(url) => {
          const typed = host && loopbackUrl(url);
          // Another address of the page on show is gone to in it.
          if (!typed || (away && standing === 'open' && hereUrl(tab, typed) !== typed))
            return false;
          openBrowser(thread.id, typed, host);
          return true;
        }}
        beforeReload={link && !local ? () => within(keepInStep(url.current, true)) : undefined}
        update={(patch) => patchTab(thread.id, tab.id, patch)}
        fail={reportUnscoped}
        actions={
          <span className="rec-acts">
            {away && (
              <span className="web-on" title={`This page runs on ${where.name}`}>
                <Icon name={where.mark} size={14} />
                <span>{where.name}</span>
              </span>
            )}
            <More
              url={away && standing !== 'open' ? '' : tab.url}
              opened={() => tab.on && away && keepOutside(tab.on)}
              choose={() => setChoosing(true)}
            />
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
        {away && standing !== 'open' ? (
          <Unreached
            standing={standing}
            address={short(tab.on!.there)}
            name={where.name}
            retry={reachAgain}
          />
        ) : stopped ? (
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
        ) : held ? (
          <div className="web-note is-late" role="status">
            <p>Bringing your sign-ins from {link?.name}…</p>
          </div>
        ) : tab.url ? undefined : (
          <Blank thread={thread} choose={() => setChoosing(true)} />
        )}
      </BrowserPage>
      {choosing && (
        <SignInsSheet
          close={() => setChoosing(false)}
          used={() => {
            if (tab.url && !local) loadAgain(tab.id);
          }}
        />
      )}
    </>
  );
}

/** Another computer's page that isn't on show: on its way, or what keeps it. */
function Unreached({
  standing,
  address,
  name,
  retry,
}: {
  standing: Exclude<Standing, 'open'>;
  address: string;
  name: string;
  retry(): void;
}) {
  if (standing === 'opening')
    return (
      <div className="web-note is-late" role="status">
        <p>
          Opening {address} from {name}…
        </p>
      </div>
    );
  const [title, words] = {
    stopped: [
      `Nothing is running at ${address} on ${name}`,
      'Its server may have stopped. Ask this thread to start it again.',
    ],
    away: [`${name} isn’t answering`, 'The page opens once it is back.'],
    old: [
      `${name} needs a newer River Pilot`,
      'Update it there, and its pages open here beside the chat.',
    ],
    refused: [
      `${name} didn’t open this page`,
      'A computer opens its pages only for one of yours that links to it.',
    ],
  }[standing];
  return (
    <div className="web-note" role="status">
      <b>{title}</b>
      <p>{words}</p>
      {(standing === 'stopped' || standing === 'refused') && (
        <button className="btn sm ring" type="button" onClick={retry}>
          <Icon name="refresh" size={14} />
          Try again
        </button>
      )}
    </div>
  );
}

/** The rest of what the browser does: the way out to the user's own, and their sign-ins. */
function More({ url, opened, choose }: { url: string; opened(): void; choose(): void }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  useDismiss(wrap, open, () => setOpen(false));
  const link = useSignInLink();
  const denied = useSignInsDenied();
  const run = (work: () => void) => {
    setOpen(false);
    work();
  };
  return (
    <span className="th-mn" ref={wrap}>
      <button
        className={`sq-btn${open ? ' is-on' : ''}`}
        type="button"
        aria-label="More for the browser"
        title="More"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((now) => !now)}
      >
        <Icon name="more" size={16} />
      </button>
      {open && (
        <div className="menu-pop" role="menu" aria-label="More for the browser">
          <MenuItem
            icon="external"
            disabled={!url}
            onClick={() =>
              run(() => {
                opened();
                void openWebUrl(url).catch(reportUnscoped);
              })
            }
          >
            Open in your default browser
          </MenuItem>
          <MenuItem
            icon="key"
            note={
              link ? (denied ? `${link.name} needs your OK again` : `From ${link.name}`) : undefined
            }
            onClick={() => run(choose)}
          >
            {link ? 'Your sign-ins…' : 'Use your sign-ins…'}
          </MenuItem>
        </div>
      )}
    </span>
  );
}

/** A browser with no page yet: the local servers this thread started that still answer. */
function Blank({ thread, choose }: { thread: Thread; choose(): void }) {
  const link = useSignInLink();
  /** The user's browser, while its sign-ins are not used here. */
  const [browser, setBrowser] = useState<string>();
  useEffect(() => {
    if (link) return;
    let left = false;
    findBrowsers().then(
      (found) => {
        if (!left) setBrowser(found[0]?.browser);
      },
      (error: unknown) => console.debug('finding browsers:', error),
    );
    return () => {
      left = true;
    };
  }, [link]);
  /** The computer the thread runs on, when that is not this one. */
  const host = useHostDirectory((hosts) => fileHost(thread, hosts));
  const where = useWhere(thread);
  const [servers, setServers] = useState<string[]>([]);
  useEffect(() => {
    let left = false;
    const urls = serversOf(transcripts.get(thread.id).items);
    void Promise.all(urls.map((url) => (host ? answersOn(host, url) : answers(url)))).then(
      (there) => {
        if (!left) setServers(urls.filter((_, index) => there[index]));
      },
    );
    return () => {
      left = true;
    };
  }, [host, thread.id]);
  return (
    <div className="web-note">
      <p>
        {servers.length
          ? `Type an address, or open what this thread has running${host ? ` on ${where.name}` : ''}.`
          : 'Type an address to open it here, beside the conversation.'}
      </p>
      {servers.map((url) => (
        <button
          key={url}
          className="btn sm ring"
          type="button"
          onClick={() => openBrowser(thread.id, url, host)}
        >
          <Icon name="globe" size={14} />
          {short(url)}
        </button>
      ))}
      {browser && !link && (
        <button className="web-ask" type="button" onClick={choose}>
          Use your sign-ins from {browser}…
        </button>
      )}
    </div>
  );
}
