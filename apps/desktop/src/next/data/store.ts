import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useSyncExternalStore } from 'react';
import { loadHosts, selfHostId } from '../../hosts';
import { isLinkError } from '../../linkError';
import { followTranscripts } from '../../outbox';
import { confirm as confirmCreated, hostInvoke } from '../../provisional';
import { reportUnscoped } from '../../report';
import {
  applyBatch,
  emptyPeers,
  emptyRows,
  peerThreadsStore,
  peersOf,
  rowsStore,
  shownOf,
  warpsOf,
  type Batch,
} from '../../rows';
import { act } from '../../api';
import { applyIntent, applyMetadataEvent, markDeleted } from '../../state';
import type { LocalAction } from '../../state';
import { createTranscriptCache, type TranscriptPage } from '../../transcripts';
import {
  defaultConfig,
  type Config,
  type Item,
  type NeedsHuman,
  type NeedsYouNotice,
  type QueuedMessage,
  type RuntimeEvent,
  type Snapshot,
  type Thread,
  type ThreadActivity,
  type Warp,
} from '../../types';
import type { WelcomeState } from '../../Welcome';

/**
 * Everything the new app shows that the host keeps: this machine's rows and
 * linked hosts' threads beside them, what waits on the user, and the config.
 * One store for the whole window, read through `useApp` with a selector so a
 * view rerenders only when what it reads changes.
 */
export interface AppState {
  /** The rows and the snapshot are in: until then nothing says there is nothing. */
  ready: boolean;
  /** Counts the times the connection to the host reopened. */
  connection: number;
  threads: Thread[];
  /** Open items only: questions, approvals and alerts, and running tools. */
  items: Item[];
  queued: QueuedMessage[];
  alerts: Record<string, number>;
  inboxPending: Record<string, number>;
  activity: Record<string, ThreadActivity>;
  warps: Warp[];
  needsHuman: NeedsHuman[];
  notices: NeedsYouNotice[];
  repoUrls: Record<string, string>;
  config: Config;
  /** The user's home folder on this machine, for showing paths as `~/…`. */
  home: string;
  /** The window's own threads, made here, that the host has not confirmed yet. */
  provisional: Thread[];
  /** The host's first-run welcome: past once set up, or once a model first answered. */
  welcome: WelcomeState | null;
}

const initial: AppState = {
  ready: false,
  connection: 0,
  threads: [],
  items: [],
  queued: [],
  alerts: {},
  inboxPending: {},
  activity: {},
  warps: [],
  needsHuman: [],
  notices: [],
  repoUrls: {},
  config: defaultConfig,
  home: '',
  provisional: [],
  welcome: null,
};

let state = initial;
const listeners = new Set<() => void>();

function set(patch: Partial<AppState> | ((current: AppState) => Partial<AppState>)) {
  const next = typeof patch === 'function' ? patch(state) : patch;
  let changed = false;
  for (const key of Object.keys(next) as (keyof AppState)[])
    if (next[key] !== state[key]) changed = true;
  if (!changed) return;
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
}

export const appStore = {
  get: () => state,
  set,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  },
};

/** Reads one slice of the app's state; the view rerenders when that slice changes. */
export function useApp<T>(select: (state: AppState) => T): T {
  return useSyncExternalStore(appStore.subscribe, () => select(state));
}

function mergeConfig(incoming: Partial<Config> | undefined): Config {
  if (!incoming) return defaultConfig;
  return { ...incoming, providers: incoming.providers ?? defaultConfig.providers } as Config;
}

/** Every thread's transcript, kept warm across switches (`transcripts.ts`). */
export const transcripts = createTranscriptCache(
  (threadId, before) =>
    hostInvoke<TranscriptPage>('transcript_page', { threadId, before, allowStale: true }),
  undefined,
  (threadId, host) => {
    const local = selfHostId();
    if (host && local && host !== local) return true;
    if (peerThreadsStore.get().some((entry) => entry.id === threadId)) return true;
    const row = state.threads.find((entry) => entry.id === threadId);
    return Boolean(row?.host && local && row.host !== local);
  },
);

/** What the snapshot read carries beside the threads. */
type StartupSnapshot = Omit<Snapshot, 'activity'> & {
  warps?: Warp[];
  config: Config;
  notices?: NeedsYouNotice[];
  home?: string;
  error?: string | null;
  deletedThreads?: string[];
  welcome?: WelcomeState;
};

const BOOTSTRAP_RETRY_MS = 1_000;

/**
 * Starts following the host: events first, so nothing sent while the rows
 * are read is lost, then one read of the rows and the snapshot, then the
 * tail from the rows' cursor. A dropped link or another store reads it all
 * again. Returns the stop.
 */
export function followHost(): () => void {
  let disposed = false;
  let ready = false;
  let loaded = false;
  let peers: Snapshot = emptyPeers;
  let localActivity: Record<string, ThreadActivity> = {};
  const buffered: Batch[] = [];
  const peerBuffer: RuntimeEvent[] = [];
  const stops: UnlistenFn[] = [followTranscripts(transcripts)];

  const show = () => {
    const shown = shownOf(rowsStore.get(), peers, localActivity);
    set((current) => ({
      ...shown,
      threads: withSent(withProvisional(shown.threads, current.provisional)),
    }));
  };
  reshow = show;

  const applyRows = (batch: Batch) => {
    const previous = rowsStore.get();
    const changes = rowsStore.apply(batch);
    transcripts.applyRows(changes);
    for (const thread of changes.threads) confirmCreated(thread.id);
    for (const id of changes.deletedThreads) markDeleted(id);
    settleSent(changes.threads.map((thread) => thread.id));
    const rows = rowsStore.get();
    if (
      rows.threads !== previous.threads ||
      rows.items !== previous.items ||
      rows.queued !== previous.queued ||
      rows.inbox !== previous.inbox
    ) {
      settleProvisional(changes.threads.map((thread) => thread.id));
      show();
    }
    if (changes.touched.has('warps')) set({ warps: warpsOf(rows) });
  };

  const applyPeer = (event: RuntimeEvent) => {
    const applied = applyMetadataEvent(peers, event);
    if (applied === peers) return;
    peers = applied;
    peerThreadsStore.set(peers.threads);
    if (event.kind === 'thread' && event.thread && !event.thread.deleted)
      confirmCreated(event.thread.id);
    show();
  };

  const bootstrap = async () => {
    ready = false;
    buffered.length = 0;
    const [rows, snapshot] = await Promise.all([
      invoke<Batch>('rows'),
      invoke<StartupSnapshot>('snapshot'),
    ]);
    if (disposed) return;
    const changes = rowsStore.reset(rows);
    transcripts.applyRows(changes);
    for (const id of snapshot.deletedThreads ?? []) markDeleted(id);
    const replay = peerBuffer.splice(0);
    peers = replay.reduce(applyMetadataEvent, peersOf(snapshot, selfHostId(), peers));
    peerThreadsStore.set(peers.threads);
    for (const thread of rowsStore.get().threads.values()) confirmCreated(thread.id);
    for (const thread of peers.threads) confirmCreated(thread.id);
    set({
      warps: warpsOf(rowsStore.get()),
      needsHuman: snapshot.needsHuman ?? state.needsHuman,
      repoUrls: snapshot.repoUrls ?? state.repoUrls,
      notices: snapshot.notices ?? [],
      config: mergeConfig(snapshot.config),
      home: snapshot.home ?? state.home,
      welcome: snapshot.welcome ?? state.welcome,
    });
    settleProvisional([...rowsStore.get().threads.keys()]);
    show();
    if (snapshot.error) reportUnscoped(snapshot.error);
    ready = true;
    set({ ready: true });
    for (const batch of buffered.splice(0)) if (batch.through > rows.through) applyRows(batch);
    await invoke('tail_from', { after: rowsStore.get().through, generation: rows.generation });
    transcripts.reread();
    if (!loaded) {
      loaded = true;
      void invoke('frontend_loaded').catch(reportUnscoped);
    }
  };

  let bootstrapping: Promise<void> | undefined;
  let again = false;
  const retry = (): Promise<void> => {
    if (bootstrapping) {
      again = true;
      return bootstrapping;
    }
    bootstrapping = bootstrap()
      .catch((error: unknown) => {
        if (disposed) return;
        // The daemon is away: read again once it may be back.
        if (isLinkError(error)) {
          setTimeout(() => void (disposed || ready || retry()), BOOTSTRAP_RETRY_MS);
          return;
        }
        reportUnscoped(error);
        set({ ready: true });
      })
      .finally(() => {
        bootstrapping = undefined;
        if (!again || disposed) return;
        again = false;
        void retry();
      });
    return bootstrapping;
  };

  void (async () => {
    stops.push(
      await listen<Batch>('river-pilot-rows', ({ payload }) => {
        if (ready) applyRows(payload);
        else {
          // Open transcripts take item rows at once; the rest waits for the bootstrap.
          transcripts.applyRows(applyBatch(emptyRows, payload).changes);
          buffered.push(payload);
        }
      }),
      await listen<RuntimeEvent>('river-pilot-event', ({ payload }) => {
        transcripts.apply(payload);
        if (ready) applyPeer(payload);
        else peerBuffer.push(payload);
      }),
      await listen<string>('river-pilot-changed', ({ payload }) => {
        rowsStore.peer({ threadId: payload, changed: true });
      }),
      await listen<{ threadId: string; item: Item }>('river-pilot-live', ({ payload }) => {
        transcripts.applyLive(payload.threadId, payload.item);
      }),
      await listen<{ threads?: string[] }>('river-pilot-transcript-stale', ({ payload }) => {
        if (payload?.threads?.length) transcripts.reread(payload.threads, true);
      }),
      await listen('river-pilot-rebase', () => {
        transcripts.reset();
        void retry();
      }),
      await listen('river-pilot-resync', () => {
        set((current) => ({ connection: current.connection + 1 }));
        void loadHosts().catch(() => {});
        rowsStore.invalidate();
        void retry();
      }),
      await listen('river-pilot-peer-synced', () => {
        if (ready) void retry();
      }),
      await listen<NeedsHuman[]>('river-pilot-needs-human', ({ payload }) =>
        set({ needsHuman: payload }),
      ),
      await listen<Record<string, string>>('river-pilot-repo-urls', ({ payload }) =>
        set({ repoUrls: payload }),
      ),
      await listen<Record<string, ThreadActivity>>('river-pilot-activity', ({ payload }) => {
        localActivity = payload;
        if (ready) show();
      }),
      await listen<NeedsYouNotice[]>('river-pilot-notices', ({ payload }) =>
        set({ notices: payload }),
      ),
      await listen<Config>('river-pilot-config', ({ payload }) =>
        set({ config: mergeConfig(payload) }),
      ),
      await listen<string>('river-pilot-error', ({ payload }) => reportUnscoped(payload)),
    );
    if (disposed) return;
    await loadHosts().catch(() => {});
    await retry();
  })().catch((error: unknown) => {
    if (!disposed) reportUnscoped(error);
  });

  return () => {
    disposed = true;
    if (reshow === show) reshow = undefined;
    stops.forEach((stop) => stop());
  };
}

/**
 * Changes to a thread the window sent and the rows may not show yet: the
 * view shows each at once (`applyIntent`), until its answer is in and the
 * rows touched that thread, or `SENT_MS` after the answer at the latest.
 * One the host refused goes at once, and the rows show what holds.
 */
const sent = new Map<string, { action: LocalAction; answered: boolean }>();
const SENT_MS = 1500;
/** Draws the rows again with what is still sent; set while the window follows its host. */
let reshow: (() => void) | undefined;

function withSent(threads: Thread[]): Thread[] {
  if (!sent.size) return threads;
  let shown: Snapshot = { threads, items: [], queued: [], alerts: {}, activity: {} };
  for (const { action } of sent.values()) shown = applyIntent(shown, action);
  return shown.threads;
}

function settleSent(ids: readonly string[]) {
  for (const [key, each] of sent)
    if (each.answered && ids.includes(each.action.id)) sent.delete(key);
}

function dropSent(key: string) {
  if (!sent.delete(key)) return;
  if (reshow) reshow();
}

/**
 * Sends a change to a thread's own settings (its model, title, whether it
 * acts for the user…) and shows it at once. Rejects as the host does.
 */
export function actOnThread(action: LocalAction): Promise<void> {
  const key = crypto.randomUUID();
  const before = state.threads.find((thread) => thread.id === action.id);
  sent.set(key, { action, answered: false });
  set((current) => ({ threads: withSent(current.threads) }));
  return act(action).then(
    () => {
      const each = sent.get(key);
      if (each) each.answered = true;
      setTimeout(() => dropSent(key), SENT_MS);
    },
    (error: unknown) => {
      sent.delete(key);
      if (reshow) reshow();
      else if (before)
        set((current) => ({
          threads: current.threads.map((thread) => (thread.id === before.id ? before : thread)),
        }));
      throw error;
    },
  );
}

/** The host's threads with the window's unconfirmed ones laid over them. */
function withProvisional(threads: Thread[], provisional: Thread[]): Thread[] {
  if (!provisional.length) return threads;
  const known = new Set(threads.map((thread) => thread.id));
  const extra = provisional.filter((thread) => !known.has(thread.id));
  return extra.length ? [...threads, ...extra] : threads;
}

/** Drops the window's own copies of threads whose host rows arrived. */
function settleProvisional(ids: readonly string[]) {
  if (!state.provisional.length || !ids.length) return;
  const arrived = new Set(ids);
  const left = state.provisional.filter((thread) => !arrived.has(thread.id));
  if (left.length !== state.provisional.length) set({ provisional: left });
}

/** Shows a thread the window is creating, before its host confirms it. */
export function showProvisional(thread: Thread) {
  set((current) => ({
    provisional: [...current.provisional.filter((each) => each.id !== thread.id), thread],
    threads: withProvisional(
      current.threads.filter((each) => each.id !== thread.id),
      [thread],
    ),
  }));
}

/** Takes back a thread the window showed but its host refused or never made. */
export function dropProvisional(id: string) {
  set((current) => ({
    provisional: current.provisional.filter((thread) => thread.id !== id),
    threads: current.threads.filter((thread) => thread.id !== id || !thread.provisional),
  }));
}
