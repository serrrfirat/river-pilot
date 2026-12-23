import React from 'react';
import { createRoot } from 'react-dom/client';
import { installContextMenuGuard } from '../contextMenuGuard';
import { keepEscapeInApp } from '../hooks';
import { trackInputModality } from '../inputModality';
import { listenForReload } from '../reload';
import { RenderFailure, reportCarriedFailure } from '../RenderFailure';
import { App } from './App';
import './styles/fonts.css';
import './styles/pilot.css';
import './styles/app.css';
import './styles/artifacts.css';
import './styles/browser.css';
import './styles/connectors.css';
import './styles/linkcard.css';
import './styles/decisions.css';
import './styles/threads.css';
import './styles/settings.css';
import './styles/usage.css';
import './styles/chief.css';
import './styles/daily.css';
import './styles/card.css';
import './styles/memory.css';
import './styles/schedules.css';
import './styles/voice.css';
import './styles/firstrun.css';

/** Mounts the new app in the window's root, as the classic page mounts its own. */
export function mount() {
  keepEscapeInApp();
  trackInputModality();
  installContextMenuGuard();
  void listenForReload();
  reportCarriedFailure(sessionStorage);
  createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <RenderFailure part="window" window>
        <App />
      </RenderFailure>
    </React.StrictMode>,
  );
}
