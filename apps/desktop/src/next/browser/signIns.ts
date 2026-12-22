import { invoke } from '@tauri-apps/api/core';
import { useSyncExternalStore } from 'react';
import { NEXT_SIGN_INS_KEY } from '../../localHistory';

/** A profile of a browser on this computer; `sign_ins.rs` names it. */
export interface Source {
  id: string;
  browser: string;
  profile?: string;
}

/** Whose sign-ins the browser uses, as the user chose. Never a sign-in itself. */
export interface Link {
  source: string;
  /** What the user calls that browser. */
  name: string;
  /** The sites chosen; `null` for every one, those signed in to later included. */
  sites: string[] | null;
  /** When its sign-ins were last read, by the host's clock. */
  at: number;
}

interface Synced {
  at: number;
  cookies: number;
  reload: boolean;
}

const kindOf = (error: unknown) =>
  typeof error === 'object' && error !== null ? (error as { kind?: unknown }).kind : undefined;

/** Whether macOS, or the user when it asked, said no to the browser's key. */
export const isDenied = (error: unknown) => kindOf(error) === 'denied';
/** Whether the user must first let River Pilot into the browser's folder (`allowFolder`). */
export const needsFolder = (error: unknown) => kindOf(error) === 'access';

/** Sign-ins are looked at again no more often than this, but for Reload. */
const EVERY_MS = 30_000;

let link: Link | null = read();
/** Whether they can't be read until the user says yes to macOS again. */
let denied = false;
/** Whether this window has brought them over since it opened: a page then need not wait. */
let brought = false;
let looked = -Infinity;
let looking: Promise<boolean> | undefined;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

function read(): Link | null {
  try {
    const saved = JSON.parse(localStorage.getItem(NEXT_SIGN_INS_KEY) ?? 'null') as Link | null;
    const sites = saved?.sites;
    return typeof saved?.source === 'string' &&
      typeof saved.name === 'string' &&
      (sites === null || (Array.isArray(sites) && sites.every((site) => typeof site === 'string')))
      ? { ...saved, at: Number(saved.at) || 0 }
      : null;
  } catch {
    return null;
  }
}

function save(next: Link | null) {
  link = next;
  try {
    if (next) localStorage.setItem(NEXT_SIGN_INS_KEY, JSON.stringify(next));
    else localStorage.removeItem(NEXT_SIGN_INS_KEY);
  } catch {
    // Storage full or gone: the choice holds for this window.
  }
  changed();
}

export const findBrowsers = () => invoke<Source[]>('sign_in_browsers');
export const findSites = (source: string) => invoke<string[]>('sign_in_sites', { source });

/** Asks the user, in macOS's panel, for the folder `source` keeps cookies in; false if they won't. */
export const allowFolder = (source: string) => invoke<boolean>('sign_in_allow', { source });

const sync = (from: Pick<Link, 'source' | 'sites'>, since: number | null, url: string | null) =>
  invoke<Synced>('sign_in_sync', {
    source: from.source,
    sites: from.sites,
    since,
    asked: since === null,
    url,
  });

/** The sites `before` covers and `next` does not: `null` for every site, `[]` for none. */
function dropped(before: Link | null, next: Pick<Link, 'source' | 'sites'>): string[] | null {
  if (!before) return [];
  if (before.source !== next.source) return before.sites;
  const { sites } = next;
  if (sites === null) return [];
  return before.sites && before.sites.filter((site) => !sites.includes(site));
}

/**
 * Uses the sign-ins the user chose from now on. Rejects, changing nothing, when they can't be
 * read. The browser is signed out of the sites a choice before this one had and this one hasn't.
 */
export async function linkSignIns(next: Pick<Link, 'source' | 'name' | 'sites'>): Promise<void> {
  let { at } = await sync(next, null, null);
  const gone = dropped(link, next);
  if (gone === null || gone.length) {
    await invoke('sign_in_clear', { sites: gone });
    // Clearing every site took the new ones with it.
    ({ at } = await sync(next, null, null));
  }
  denied = false;
  brought = true;
  looked = performance.now();
  save({ source: next.source, name: next.name, sites: next.sites, at });
}

/** Stops using them, and signs the browser out of their sites. */
export async function stopUsing(): Promise<void> {
  const before = link;
  if (!before) return;
  await invoke('sign_in_clear', { sites: before.sites });
  denied = false;
  save(null);
}

/**
 * Brings over what changed since the last look, and says whether that includes the sign-in of the
 * page at `url`. Nothing is asked of the host when the user uses no sign-ins. It never rejects: a
 * page opens without them.
 */
export function keepInStep(url: string, now = false): Promise<boolean> {
  const from = link;
  if (!from) return Promise.resolve(false);
  if (looking) return looking;
  if (!now && performance.now() - looked < EVERY_MS) return Promise.resolve(false);
  looked = performance.now();
  looking = sync(from, from.at, url || null)
    .then(
      ({ at, reload }) => {
        // A choice made meanwhile has its own time.
        if (link === from) {
          denied = false;
          save({ ...from, at });
        }
        return reload;
      },
      (error: unknown) => {
        console.debug('keeping sign-ins in step:', error);
        const refused = isDenied(error) || needsFolder(error);
        if (link === from && denied !== refused) {
          denied = refused;
          changed();
        }
        return false;
      },
    )
    .finally(() => {
      looking = undefined;
      brought = true;
    });
  return looking;
}

/** Whether a page opened now would miss sign-ins that are still to come. */
export const awaitsSignIns = () => !!link && !brought;

export const useSignInLink = () => useSyncExternalStore(subscribe, () => link);
export const useSignInsDenied = () => useSyncExternalStore(subscribe, () => denied);

/** Starts over from what is stored, for tests. */
export function resetSignInsForTest() {
  link = read();
  denied = false;
  brought = false;
  looked = -Infinity;
  looking = undefined;
}
