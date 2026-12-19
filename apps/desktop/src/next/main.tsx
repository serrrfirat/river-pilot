import { PrepareError, bootstrap } from '../bootstrap';
import { leaveForChosenSurface } from './surface';

// This machine chose the classic app: its page loads in this one's place.
if (leaveForChosenSurface('next')) await new Promise<never>(() => {});

if (import.meta.env.VITE_DESKTOP_TEST === '1') {
  const errors: string[] = [];
  (window as unknown as { __riverPilotErrors: string[] }).__riverPilotErrors = errors;
  window.addEventListener('error', (event) =>
    errors.push(String((event.error as Error | undefined)?.stack ?? event.message)),
  );
  window.addEventListener('unhandledrejection', (event) =>
    errors.push(String((event.reason as Error | undefined)?.stack ?? event.reason)),
  );
  const { forbidClipboard } = await import('../clipboard');
  forbidClipboard();
  await import('@wdio/tauri-plugin');
}

// As the classic page does: a deletion of this machine's history that is
// under way, failed or not yet cleared for is followed before the app loads.
const follow = async (holding: (on: boolean) => void) => {
  const [{ followHistory, renderOnStartup }, { invoke }] = await Promise.all([
    import('../localHistory'),
    import('@tauri-apps/api/core'),
  ]);
  try {
    return await followHistory({
      state: () => invoke('history_state'),
      ensure: () => invoke('ensure_daemon'),
      retry: () => invoke('history_retry'),
      clearCompose: () => invoke('compose_clear'),
      unseal: () => invoke('compose_unseal'),
      closeBrowser: (id) =>
        invoke('browser_close', { id, turn: Number.MAX_SAFE_INTEGER }).catch(() => undefined),
      render: (view) => {
        const message = document.getElementById('startup-message');
        if (message) renderOnStartup(message, view);
      },
      holding,
    });
  } catch (error) {
    throw new PrepareError(
      `River Pilot could not finish clearing this window after deleting this computer’s history: ${String(error)}\nRestart River Pilot to try again.`,
    );
  }
};

void bootstrap(async () => {
  const [{ mount }, { loadCompose }] = await Promise.all([import('./mount'), import('../compose')]);
  await loadCompose();
  return mount;
}, follow);
