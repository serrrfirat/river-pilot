/**
 * Which face the River Pilot window wears: the classic app (`index.html`) or
 * the new one (`next.html`). Both run on the same host, daemon and threads;
 * only the page differs, so switching is a reload into the other page after
 * the composer's drafts are on disk.
 *
 * The choice is this machine's, kept in the window's storage. A development
 * build can start on the new app with `VITE_RIVER_PILOT_SURFACE=next` until a
 * choice is made.
 */
export type Surface = 'classic' | 'next';

export const SURFACE_KEY = 'river-pilot-surface';

const PAGES: Record<Surface, string> = { classic: 'index.html', next: 'next.html' };

/** The face chosen on this machine, or the build's default. */
export function chosenSurface(storage: Pick<Storage, 'getItem'> = localStorage): Surface {
  const saved = storage.getItem(SURFACE_KEY);
  if (saved === 'next' || saved === 'classic') return saved;
  return import.meta.env.VITE_RIVER_PILOT_SURFACE === 'next' ? 'next' : 'classic';
}

/** The address of `surface`'s page beside the one open now. */
export function surfaceUrl(surface: Surface, from: string = location.href): string {
  return new URL(PAGES[surface], from).href;
}

/**
 * Called first thing on `page`'s load: when this machine chose the other
 * face, starts loading it and says so, and the caller runs nothing else.
 * Desktop tests always stay where the runner opened them.
 */
export function leaveForChosenSurface(page: Surface): boolean {
  if (import.meta.env.VITE_DESKTOP_TEST === '1') return false;
  let chosen: Surface;
  try {
    chosen = chosenSurface();
  } catch {
    return false;
  }
  if (chosen === page) return false;
  location.replace(surfaceUrl(chosen));
  return true;
}

/**
 * Remembers `surface` and opens it once drafts are saved. A save that fails
 * throws and the window stays as it is, as Reload Window does.
 */
export async function openSurface(surface: Surface): Promise<void> {
  const before = localStorage.getItem(SURFACE_KEY);
  localStorage.setItem(SURFACE_KEY, surface);
  const [{ reloadAfterSaving }, { anyBrowserPage, hideBrowserPages }] = await Promise.all([
    import('../reload'),
    import('../BrowserPage'),
  ]);
  const leave = () => location.replace(surfaceUrl(surface));
  try {
    await reloadAfterSaving(() => {
      if (anyBrowserPage()) void hideBrowserPages().then(leave);
      else leave();
    });
  } catch (error) {
    if (before === null) localStorage.removeItem(SURFACE_KEY);
    else localStorage.setItem(SURFACE_KEY, before);
    throw error;
  }
}
