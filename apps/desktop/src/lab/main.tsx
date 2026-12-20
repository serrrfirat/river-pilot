import { emit } from '@tauri-apps/api/event';
import { applyPalette, currentPalette } from '../colorTheme';
import { NAVIGATION_KEY, type NavigationState } from '../navigation';
import { runAction } from '../keys';
import { startFlight } from './flightSim';
import type { Batch } from '../rows';
import { installHost } from './host';
import { scenes, type Scene, type SceneName } from './scenes';

/**
 * The UI lab: the real window on a fake host, with no daemon and no model.
 * `lab.html` lists the scenes; `lab.html?scene=threads&theme=light&palette=mac`
 * opens one in a mode and a theme, and `&app=next` in the new app (`src/next`).
 * `&artifact=<id>` shows one of the scene's artifacts in its own window instead.
 * `&accent=violet` wears another accent in the new app (green, sky, violet, pink, ink).
 * `&call=listening` shows a voice call with the Chief in the new app (`LAB_CALLS`).
 * `&width=900` lays it out as a window that wide would, whatever the browser's
 * width: 900 has the workspace pane as a sheet, 480 the thread list too.
 */
const params = new URLSearchParams(location.search);
const name = params.get('scene');

async function open(scene: SceneName) {
  document.title = `River Pilot UI lab: ${scene}`;
  const theme = params.get('theme') === 'light' ? 'light' : 'dark';
  const { selected, settingsPage, runs, destination, simulates }: Scene = scenes[scene];
  // A scene starts from nothing the last one left behind, then from the two
  // things the window reads before its first render: theme and open thread.
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('river-pilot-theme', theme);
  // Leave the sidebar unobstructed unless the hint itself is under review.
  if (scene !== 'chief-hint') localStorage.setItem('river-pilot-chief-hint', 'seen');
  const palette = params.get('palette');
  if (palette) localStorage.setItem('river-pilot-palette', palette);
  const accent = params.get('accent');
  if (accent) localStorage.setItem('river-pilot-accent', accent);
  // `&version=calm` opens a version of the Sortie theme, and the address follows the version
  // chosen from then on, so a reload keeps it.
  const version = params.get('version');
  if (version) localStorage.setItem('river-pilot-sortie-version', version);
  new MutationObserver(() => {
    const worn = document.documentElement.dataset.sortieVersion;
    if (!worn || worn === params.get('version')) return;
    params.set('version', worn);
    history.replaceState(null, '', `?${params}`);
  }).observe(document.documentElement, { attributeFilter: ['data-sortie-version'] });
  if (selected) localStorage.setItem('river-pilot-selected', selected);
  if (destination)
    sessionStorage.setItem(
      NAVIGATION_KEY,
      JSON.stringify({
        back: [],
        current: { location: { thread: selected ?? undefined, destination } },
        forward: [],
      } satisfies NavigationState),
    );
  const width = Number(params.get('width'));
  if (width > 0) {
    // The window reads its layout from its own width, so the lab answers for it.
    Object.defineProperty(window, 'innerWidth', { configurable: true, get: () => width });
    document.body.style.overflowX = 'auto';
    root.style.cssText = `width: ${width}px; margin: 0 auto`;
  }
  document.documentElement.dataset.theme = theme;
  applyPalette(currentPalette());
  const report = installHost(scenes[scene]);
  // For the console and for scripts: what went unanswered, and a way to send
  // the window an event a host or the menu bar would (`river-pilot-open-settings`).
  const lab = { ...report, emit };
  Object.assign(window, { __riverPilotLab: lab });
  // `&artifact=<id>` opens that artifact in its own window (`artifact.html`) instead.
  const artifact = params.get('artifact');
  if (artifact) {
    const [{ invoke }, { mountArtifactWindow }] = await Promise.all([
      import('@tauri-apps/api/core'),
      import('../artifactWindow/mount'),
    ]);
    const found = await invoke<{ threadId: string } | null>('workflow', {
      threadId: '',
      operation: 'plan',
      input: { id: artifact },
    });
    const thread = found?.threadId ?? '';
    // The thread's title, as the main window names it to the window it opens.
    const rows = (scenes[scene].commands as { rows?: Batch }).rows;
    const row = rows?.entries.find((entry) => entry.tbl === 'threads' && entry.key === thread);
    const from = (row?.row?.body as { title?: string } | undefined)?.title;
    const owner = new URLSearchParams({ artifact, thread, ...(from ? { from } : {}) });
    mountArtifactWindow(`?${owner}`);
    return;
  }
  // `&app=next` opens the scene in the new app (src/next) instead of the classic window.
  const next = params.get('app') === 'next';
  if (next) document.documentElement.dataset.surface = 'next';
  const [{ mount }, { loadCompose }] = await Promise.all([
    next ? import('../next/mount') : import('../mount'),
    import('../compose'),
  ]);
  await loadCompose();
  mount();
  const call = params.get('call');
  if (next && call) {
    const { LAB_CALLS, showLabCall } = await import('./voiceCall');
    const state = LAB_CALLS.find((known) => known === call);
    if (state) showLabCall(state);
  }
  // A scene that simulates changes by itself from here on; `__riverPilotLab.flight`
  // stops it, starts it again, and makes several things happen at once.
  if (simulates) startFlight(scenes[scene], lab);
  if (settingsPage) {
    const { SETTINGS_PAGES } = await import('../Settings');
    // The window starts listening some frames after it mounts, and an event
    // sent before then is lost: send it until a dialog shows.
    const send = () => {
      const pages = document.querySelectorAll<HTMLButtonElement>('.settings-nav button');
      if (pages.length) {
        pages[SETTINGS_PAGES.indexOf(settingsPage)]?.click();
        return;
      }
      void emit('river-pilot-open-settings');
      requestAnimationFrame(send);
    };
    send();
  }
  // The window takes the action once its shortcut listener is up.
  const press = (action: NonNullable<Scene['runs']>) => {
    if (!runAction(action)) requestAnimationFrame(() => press(action));
  };
  if (runs) press(runs);
}

const root = document.getElementById('root')!;
// A scene clears this origin's storage, which inside the River Pilot window is the
// app's own: its panes, drafts and theme. The lab is for a browser.
if ('__TAURI_INTERNALS__' in window)
  root.textContent =
    'The UI lab runs in a browser, not in the River Pilot window. Open this address in one.';
// `lab.html?sounds=1` is not a scene: a board to hear each of Sortie's sounds by itself.
else if (params.has('sounds'))
  void import('./soundBoard').then(({ mountSoundBoard }) => mountSoundBoard(root));
else if (name && Object.hasOwn(scenes, name)) void open(name as SceneName);
else {
  const report = installHost(scenes.threads);
  Object.assign(window, { __riverPilotLab: report });
  void import('./Catalog').then(({ mountCatalog }) => mountCatalog(root));
}
