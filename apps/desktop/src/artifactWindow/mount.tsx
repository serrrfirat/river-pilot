import React, { Component, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { artifactWindowTarget } from '../artifactWindow';
import { applyPalette, currentPalette } from '../colorTheme';
import { installContextMenuGuard } from '../contextMenuGuard';
import { guardFileDrops } from '../dropGuard';
import { trackInputModality } from '../inputModality';
import { refreshUserThemes } from '../userThemes';
import { ArtifactWindow } from './ArtifactWindow';
import '../style.css';
import '../themes.css';
import '../userthemes.css';

/**
 * Keeps a failure to render from blanking the window. The main window's
 * `RenderFailure` reloads that window, closing its browser tabs on the way,
 * so this one reloads only itself.
 */
class Failure extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.debug('An artifact window stopped rendering:', error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="artifact-window-status" role="alert">
        <p>This window stopped showing the artifact.</p>
        <button type="button" onClick={() => location.reload()}>
          Reload window
        </button>
      </div>
    );
  }
}

/**
 * An artifact's own window (`artifact.html`, made by `artifact_window.rs`).
 * It reads the main window's storage, so it opens in the same mode and
 * theme, and follows them as they change there.
 */
export function mountArtifactWindow(search: string = location.search) {
  guardFileDrops();
  const root = document.documentElement;
  const saved = localStorage.getItem('river-pilot-theme');
  const dark =
    saved === 'dark' || (saved !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  root.dataset.theme = dark ? 'dark' : 'light';
  // macOS draws the traffic lights over the window's own bar.
  if (navigator.platform.toLowerCase().includes('mac')) root.dataset.mac = '';
  applyPalette(currentPalette());
  // A theme from the themes folder is known once the folder is read.
  void refreshUserThemes().then(() => applyPalette(currentPalette()));
  window.addEventListener('storage', (event) => {
    if (event.key === null || event.key === 'river-pilot-palette') applyPalette(currentPalette());
  });
  trackInputModality();
  installContextMenuGuard();
  const target = artifactWindowTarget(search);
  createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <Failure>
        {target ? (
          <ArtifactWindow
            id={target.id}
            threadId={target.threadId}
            host={target.host ?? null}
            threadTitle={target.threadTitle}
          />
        ) : (
          <p className="artifact-window-status" role="status">
            This window names no artifact.
          </p>
        )}
      </Failure>
    </React.StrictMode>,
  );
}
