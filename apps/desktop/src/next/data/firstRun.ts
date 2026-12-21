import { useEffect, useSyncExternalStore } from 'react';
import { act, backend } from '../../api';
import { useModelCatalog } from '../../model-catalog';
import { report, reportUnscoped } from '../../report';
import type { Skill, Thread } from '../../types';
import { createThread, send, setConfig } from './actions';
import { appStore, useApp } from './store';

/**
 * The new app's first run, and how its Chief of Staff starts without a project.
 *
 * The first time this computer opens River Pilot (no thread yet, and the host's welcome not
 * past), a few guided steps fill the window (`pages/FirstRun.tsx`): hello, a model to think with,
 * the sessions to bring over when there are some, and the first thing to start on. They end at
 * the first message, or at "Skip, I'll look around"; then the app opens around the Chief's
 * conversation and the sidebar comes in from the left.
 *
 * The Chief starts with the user's first message, in a folder of its own (`chief_home` on the
 * host), so talking needs no project. A message written before any model is connected waits on
 * this computer and goes the moment one is.
 */

/** Where the window is: not known until the host's threads are read, the steps, or the app. */
export type Phase = 'unknown' | 'guide' | 'landing' | 'app';

/** Set once this computer has shown the app: it opens on the app at once from then on. */
const SEEN_KEY = 'river-pilot-next-seen';
/** The message the user wrote before a model was connected, until one is. */
export const HELD_KEY = 'river-pilot-next-held-message';
/** How long the sidebar takes to come in once the steps are done. */
const LANDING_MS = 700;

/** The skill a Chief of Staff starts with: it sets the thread up and proposes standing orders. */
export const CHIEF_SKILL: Skill = {
  name: 'chief-of-staff',
  path: 'river-pilot://skills/chief-of-staff',
  description: 'Run this thread as your Chief of Staff',
};

function store<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: T) {
      if (Object.is(next, value)) return;
      value = next;
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

const read = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key: string, value: string | null) => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch (error) {
    console.debug('first run: storage refused', key, error);
  }
};

const phase = store<Phase>('unknown');
/** The Chief being made, by its id, from the message that starts it until it acts for the user. */
const starting = store<string | null>(null);
const held = store<string | null>(read(HELD_KEY));
/** Set when the waiting message could not start the Chief: it waits for Try again then. */
const stalled = store(false);

/** Whether this computer has opened the app before, so it can show it before the host answers. */
export const seenBefore = () => read(SEEN_KEY) === '1';

/**
 * The phase, decided once the host's threads are in: the steps when `fresh` (a computer with no
 * thread and a welcome not past), else the app. Once decided it holds, so threads the steps bring
 * over, or the Chief they start, don't end them early.
 */
export function useFirstRun(ready: boolean, fresh: boolean): Phase {
  const now = useSyncExternalStore(phase.subscribe, phase.get);
  useEffect(() => {
    if (now !== 'unknown' || !ready) return;
    phase.set(fresh ? 'guide' : 'app');
    if (!fresh) write(SEEN_KEY, '1');
  }, [now, ready, fresh]);
  if (now === 'unknown' && ready) return fresh ? 'guide' : 'app';
  return now;
}

/**
 * Ends the steps: the app opens, the sidebar coming in, and the host's welcome is past, so no
 * greeting thread is made where the Chief's folder becomes the default.
 */
export function leaveFirstRun(): Promise<void> {
  write(SEEN_KEY, '1');
  if (phase.get() === 'guide') {
    phase.set('landing');
    setTimeout(() => phase.set('app'), LANDING_MS);
  }
  return dismissWelcome();
}

let dismissing: Promise<void> | undefined;
function dismissWelcome(): Promise<void> {
  const { welcome } = appStore.get();
  if (!welcome || welcome.dismissed) return Promise.resolve();
  dismissing ??= backend('dismiss_welcome', {}).then(
    () => appStore.set({ welcome: { ...welcome, dismissed: true } }),
    (error: unknown) => {
      dismissing = undefined;
      console.debug('first run: dismissing the welcome failed', error);
    },
  );
  return dismissing;
}

/** The Chief being made, once its thread is shown, until the host has it acting for the user. */
export function useStartingChief(): string | null {
  return useSyncExternalStore(starting.subscribe, starting.get);
}

/** Lets the Chief being made go once the host lists it as the Chief. */
export function settleStartingChief(chief: Thread | undefined) {
  if (chief && chief.id === starting.get()) starting.set(null);
}

let making = false;

/**
 * Starts the Chief of Staff with the user's first message: its folder made, the default folder
 * for new threads set to it where there is none, the thread made and shown at once, the message
 * sent with the Chief's skill, then the thread set to act for the user. Resolves the thread's id,
 * or `null` when it could not start; the words are the caller's to keep then.
 */
export async function startChief(text: string): Promise<string | null> {
  const words = text.trim();
  if (!words || making) return null;
  making = true;
  try {
    await dismissWelcome();
    const home = await backend<string>('chief_home', {});
    if (!appStore.get().config.defaultWorkspace)
      await setConfig({ defaultWorkspace: home }).catch((error: unknown) =>
        console.debug('first run: setting the default folder failed', error),
      );
    const { id, created } = createThread({ title: 'Chief of Staff', cwd: home });
    starting.set(id);
    // Shown at once; the outbox sends it once the host has made the thread.
    void send({ id }, words, { skills: [CHIEF_SKILL] }).catch((error: unknown) =>
      report(error, id),
    );
    void created.then(
      () =>
        act({ action: 'set_delegate', id, delegate: true }).catch((error: unknown) =>
          report(error, id),
        ),
      () => {
        if (starting.get() === id) starting.set(null);
      },
    );
    return id;
  } catch (error) {
    reportUnscoped(error);
    return null;
  } finally {
    making = false;
  }
}

/** The message waiting for a model, if one is. */
export function useHeldMessage(): string | null {
  return useSyncExternalStore(held.subscribe, held.get);
}

/** Keeps `text` on this computer until a model is connected (`useHeldSender`). */
export function holdMessage(text: string) {
  const words = text.trim();
  if (!words) return;
  write(HELD_KEY, words);
  held.set(words);
  stalled.set(false);
}

/** Takes the waiting message back, to write again: its words. */
export function takeBackHeld(): string {
  const words = held.get() ?? '';
  write(HELD_KEY, null);
  held.set(null);
  stalled.set(false);
  return words;
}

/** Whether the waiting message failed to start the Chief with a model there, until Try again. */
export function useHeldStalled(): boolean {
  return useSyncExternalStore(stalled.subscribe, stalled.get);
}

/** Tries the waiting message again after it could not start the Chief. */
export function retryHeld() {
  stalled.set(false);
}

/**
 * Whether a model can be used: `undefined` while the providers are asked, `false` when none
 * lists one, as on a computer with no provider at all.
 */
export function useHasModel(): boolean | undefined {
  const config = useApp((state) => state.config);
  const catalog = useModelCatalog(config);
  if (!config.providers.length) return false;
  const list = 'list' in catalog ? catalog.list : undefined;
  if (!list) return undefined;
  return list.models.length > 0;
}

/**
 * Sends the waiting message once a model is connected and no Chief is there or being made: the
 * Chief starts with it, as it would have when it was written.
 */
export function useHeldSender(chief: Thread | undefined) {
  const message = useHeldMessage();
  const hasModel = useHasModel();
  const startingId = useStartingChief();
  const isStalled = useHeldStalled();
  useEffect(() => {
    if (!message || !hasModel || chief || startingId || isStalled) return;
    write(HELD_KEY, null);
    held.set(null);
    void startChief(message).then((id) => {
      if (id) return;
      // It stays waiting when the Chief couldn't start, until the user tries again.
      holdMessage(message);
      stalled.set(true);
    });
  }, [message, hasModel, chief, startingId, isStalled]);
}

/** Puts the first run back as it was, for tests. */
export function resetFirstRunForTest() {
  phase.set('unknown');
  starting.set(null);
  held.set(read(HELD_KEY));
  stalled.set(false);
  dismissing = undefined;
  making = false;
}
