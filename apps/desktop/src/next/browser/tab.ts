import { useSyncExternalStore } from 'react';
import { browserCall } from '../../BrowserPage';
import { NEXT_BROWSER_KEY } from '../../localHistory';
import { reportUnscoped } from '../../report';
import { browserTab, type WorkspaceTab } from '../../workspace';
import { besideOf, BROWSER, closeBeside, openBeside } from '../artifacts/beside';
import { isFolded, setFolded } from '../data/panels';

export type Tab = Extract<WorkspaceTab, { kind: 'browser' }>;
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
          ? [[thread, { id: tab.id, kind: 'browser', url: tab.url, title: tab.title }]]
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

const closePage = (tab: Tab) => void browserCall('browser_close', tab.id).catch(reportUnscoped);

/** Opens the browser beside `thread`'s conversation, at `url` or where it was. */
export function openBrowser(thread: string, url?: string) {
  const open = tabs[thread];
  if (!open || (url && open.url !== url)) {
    if (open) closePage(open);
    save({ ...tabs, [thread]: browserTab(url) });
  }
  openBeside(thread, BROWSER);
  setFolded('artifact', false);
}

/** Closes the browser beside `thread`'s conversation, and its page with it. */
export function closeBrowser(thread: string) {
  const open = tabs[thread];
  if (open) {
    closePage(open);
    const next = { ...tabs };
    delete next[thread];
    save(next);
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
}
