import { useSyncExternalStore } from 'react';
import { browserCall } from '../../BrowserPage';
import { backend } from '../../api';
import { NEXT_BROWSER_KEY } from '../../localHistory';
import { reportUnscoped } from '../../report';
import { browserTab, type WorkspaceTab } from '../../workspace';
import { besideOf, BROWSER, closeBeside, openBeside } from '../artifacts/beside';
import { isFolded, setFolded } from '../data/panels';

/**
 * The page is another computer's own, a server on its `localhost`. The host carries it over the
 * link between the two (`crates/core/src/page_tunnel.rs`), to a port here.
 */
export interface Elsewhere {
  /** The computer's host id. */
  host: string;
  /** The server's origin there: `http://localhost:5173`. */
  there: string;
  /** The origin that leads to it here, once it is open: the same one when its port is free. */
  here?: string;
}

export type Tab = Extract<WorkspaceTab, { kind: 'browser' }> & { on?: Elsewhere };
type Tabs = Readonly<Record<string, Tab>>;

/**
 * The page open beside each conversation, by its thread's id: one each. It lasts the session, and
 * stays where it was while another thread, or an artifact, has the pane.
 */
let tabs: Tabs = read();
const listeners = new Set<() => void>();

function read(): Tabs {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(NEXT_BROWSER_KEY) ?? '{}');
    if (!saved || typeof saved !== 'object') return {};
    return Object.fromEntries(
      Object.entries(saved as Record<string, Partial<Tab> | null>).flatMap(([thread, tab]) =>
        typeof tab?.id === 'string' && typeof tab.url === 'string'
          ? [
              [
                thread,
                {
                  id: tab.id,
                  kind: 'browser',
                  url: tab.url,
                  title: tab.title,
                  ...(typeof tab.on?.host === 'string' &&
                    typeof tab.on.there === 'string' && { on: tab.on }),
                },
              ],
            ]
          : [],
      ),
    );
  } catch {
    return {};
  }
}

function save(next: Tabs) {
  tabs = next;
  try {
    sessionStorage.setItem(NEXT_BROWSER_KEY, JSON.stringify(next));
  } catch {
    // Storage full or gone: the page still shows for this window.
  }
  listeners.forEach((listener) => listener());
}

const swap = (url: string, from: string | undefined, to: string | undefined) =>
  from && to && (url === from || url.startsWith(`${from}/`)) ? to + url.slice(from.length) : url;

/** Whether `tab` shows the other computer's page now, and hasn't gone on to another site. */
export const isElsewhere = (tab: Tab): boolean =>
  !!tab.on && (!tab.on.here || swap(tab.url, tab.on.here, '#') !== tab.url);

/** An address of `tab`'s as it reads on the computer it comes from. */
export const thereUrl = (tab: Tab, url = tab.url) => swap(url, tab.on?.here, tab.on?.there);

/** An address on that computer, as it is reached here. */
export const hereUrl = (tab: Tab, url: string) => swap(url, tab.on?.there, tab.on?.here);

/** The port of an origin, which leaves it out when it is its scheme's own. */
export const portOf = (origin: string) => {
  const { port, protocol } = new URL(origin);
  return Number(port) || (protocol === 'https:' ? 443 : 80);
};

const way = ({ host, there }: Elsewhere) => `${host} ${portOf(there)}`;
/** Pages also opened in the user's own browser: their way stays open when the pane closes. */
const outside = new Set<string>();
/** The tabs whose page was reached in this window: one shown again doesn't wait for that. */
const reached = new Set<string>();

export const wasReached = (tab: Tab) => reached.has(tab.id);
export const keepOutside = (on: Elsewhere) => void outside.add(way(on));

/** Closes a tab's page, and the way to it from another computer once no other tab uses it. */
function closePage(tab: Tab) {
  reached.delete(tab.id);
  void browserCall('browser_close', tab.id).catch(reportUnscoped);
  const { on } = tab;
  if (!on || outside.has(way(on))) return;
  if (Object.values(tabs).some((each) => each.id !== tab.id && each.on && way(each.on) === way(on)))
    return;
  backend('host_page_close', { host: on.host, port: portOf(on.there) }).catch((error: unknown) =>
    // The host closes one nobody uses by itself.
    console.debug('closing the way to a page:', error),
  );
}

/** `thread`'s page `id` is reached at `here`: it opens there. */
export function reach(thread: string, id: string, here: string) {
  const tab = tabs[thread];
  if (tab?.id !== id || !tab.on) return;
  // A page loaded through a port that has since changed starts over at the new one.
  const moved = tab.on.here && tab.on.here !== here && reached.has(id);
  if (moved) void browserCall('browser_close', id).catch(reportUnscoped);
  const next = moved ? browserTab().id : id;
  reached.delete(id);
  reached.add(next);
  const url = swap(thereUrl(tab), tab.on.there, here);
  save({ ...tabs, [thread]: { ...tab, id: next, url, on: { ...tab.on, here } } });
}

/**
 * Opens the browser beside `thread`'s conversation, at `url` or where it was. `host` names the
 * computer whose own page `url` is, when that is not this one.
 */
export function openBrowser(thread: string, url?: string, host?: string) {
  const open = tabs[thread];
  if (
    !open ||
    (url && (thereUrl(open) !== url || (isElsewhere(open) ? open.on?.host : undefined) !== host))
  ) {
    const tab: Tab = browserTab(url);
    if (url && host) tab.on = { host, there: new URL(url).origin };
    save({ ...tabs, [thread]: tab });
    if (open) closePage(open);
  }
  openBeside(thread, BROWSER);
  setFolded('artifact', false);
}

/** Closes the browser beside `thread`'s conversation, and its page with it. */
export function closeBrowser(thread: string) {
  const open = tabs[thread];
  if (open) {
    const next = { ...tabs };
    delete next[thread];
    save(next);
    closePage(open);
  }
  if (besideOf(thread) === BROWSER) closeBeside(thread);
}

/** Opens the browser beside `thread`, or closes the one in view there. */
export function toggleBrowser(thread: string) {
  if (besideOf(thread) === BROWSER && !isFolded('artifact')) closeBrowser(thread);
  else openBrowser(thread);
}

/** Keeps `thread`'s tab in step with its page `id`. */
export function patchTab(thread: string, id: string, patch: { url?: string; title?: string }) {
  const tab = tabs[thread];
  if (tab?.id !== id) return;
  const next = { ...tab, url: patch.url ?? tab.url, title: patch.title ?? tab.title };
  if (next.url !== tab.url || next.title !== tab.title) save({ ...tabs, [thread]: next });
}

export function useTab(thread: string): Tab | undefined {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => tabs[thread],
  );
}

/** Forgets every page, for tests. */
export function resetBrowserForTest() {
  tabs = {};
  outside.clear();
  reached.clear();
}
