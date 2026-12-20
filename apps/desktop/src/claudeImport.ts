import { listen } from '@tauri-apps/api/event';
import { useState, useSyncExternalStore } from 'react';
import { backend } from './api';

/**
 * Bringing the user's own claude.ai artifacts into River Pilot
 * (crates/core/src/claude_import.rs): Claude Code, signed in to their Claude account on the
 * host, lists them and reads each one picked. River Pilot never holds that sign-in. Both apps
 * share this store, so a listing is shown again at once and an import goes on, and is followed,
 * after its sheet closes.
 */

export const CLAUDE_IMPORT_EVENT = 'river-pilot-claude-import';

/** One of the user's claude.ai artifacts, as Claude Code listed it. */
export interface ClaudeArtifact {
  url: string;
  title: string;
  /** When it last changed, in claude.ai's words. */
  updated: string;
  /** The artifact here it was brought over as, if it was. */
  imported: string | null;
}

/** What became of one artifact an import brought over. */
export interface ImportOutcome {
  url: string;
  title: string;
  id?: string;
  state: 'imported' | 'updated' | 'unchanged' | 'failed';
  /** Why it didn't come over. */
  reason?: string;
  /** Whether it is linked to its claude.ai page, so edits here publish there. */
  linked?: boolean;
}

export type ImportRun =
  /** Asked for; the host hasn't answered yet. */
  | { phase: 'starting'; total: number; done: number; title: string }
  | { phase: 'running'; total: number; done: number; title: string }
  | { phase: 'finished'; total: number; results: ImportOutcome[] }
  /** The host refused it before anything ran. */
  | { phase: 'refused'; total: number; error: string };

export interface ClaudeImportState {
  /** The last listing, kept while the app runs; null before the first. */
  artifacts: ClaudeArtifact[] | null;
  listing: boolean;
  /** Why the last listing failed, in words for the user. */
  listError: string;
  run: ImportRun | null;
}

let state: ClaudeImportState = { artifacts: null, listing: false, listError: '', run: null };
const watchers = new Set<() => void>();
let listGeneration = 0;
let listening: Promise<unknown> | null = null;

function set(next: Partial<ClaudeImportState>) {
  state = { ...state, ...next };
  for (const watcher of watchers) watcher();
}

const words = (failure: unknown) => String(failure).replace(/^Error: /, '');

interface Progress {
  done?: number;
  total?: number;
  title?: string;
  finished?: boolean;
  results?: ImportOutcome[];
}

function heard(progress: Progress | null | undefined) {
  if (!progress) return;
  const total = progress.total ?? 0;
  if (progress.finished) {
    const results = progress.results ?? [];
    const became = new Map(
      results.filter((result) => result.id).map((result) => [result.url, result.id!]),
    );
    set({
      run: { phase: 'finished', total, results },
      artifacts:
        state.artifacts?.map((artifact) =>
          became.has(artifact.url)
            ? { ...artifact, imported: became.get(artifact.url)! }
            : artifact,
        ) ?? null,
    });
    return;
  }
  set({
    run: { phase: 'running', total, done: progress.done ?? 0, title: progress.title ?? '' },
  });
}

function listenOnce() {
  listening ??= listen<Progress>(CLAUDE_IMPORT_EVENT, (event) => heard(event.payload)).catch(
    (failure: unknown) => {
      listening = null;
      console.debug('Listening for claude.ai imports failed', failure);
    },
  );
}

function subscribe(watcher: () => void) {
  listenOnce();
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
}

/** The listing and the import under way, kept current. */
export function useClaudeImport(): ClaudeImportState {
  return useSyncExternalStore(subscribe, () => state);
}

/**
 * Which artifacts the user picked: by default every one not brought over yet, until they
 * change it.
 */
export function usePicks(artifacts: readonly ClaudeArtifact[] | null) {
  const [chosen, setChosen] = useState<ReadonlySet<string> | null>(null);
  const listed = artifacts ?? [];
  const picked =
    chosen ??
    new Set(listed.filter((artifact) => !artifact.imported).map((artifact) => artifact.url));
  const shown = listed.filter((artifact) => picked.has(artifact.url));
  const toggle = (url: string) => {
    const next = new Set(picked);
    if (next.has(url)) next.delete(url);
    else next.add(url);
    setChosen(next);
  };
  const all = listed.length > 0 && shown.length === listed.length;
  const toggleAll = () =>
    setChosen(all ? new Set() : new Set(listed.map((artifact) => artifact.url)));
  return { picked, shown, toggle, all, toggleAll };
}

/** Asks Claude Code for the user's artifacts again; the last listing stays shown meanwhile. */
export async function listClaudeArtifacts() {
  const generation = ++listGeneration;
  set({ listing: true, listError: '' });
  try {
    const { artifacts } = await backend<{ artifacts: ClaudeArtifact[] }>(
      'claude_artifacts_list',
      {},
    );
    if (generation === listGeneration) set({ artifacts, listing: false });
  } catch (failure) {
    if (generation === listGeneration) set({ listing: false, listError: words(failure) });
  }
}

/** Whether an import is under way. */
export const importing = (
  run: ImportRun | null,
): run is Extract<ImportRun, { phase: 'starting' | 'running' }> =>
  run?.phase === 'starting' || run?.phase === 'running';

/**
 * Brings `picks` over as artifacts of thread `threadId`. It shows as started at once; the host
 * runs it in the background and says how it goes.
 */
export async function importClaudeArtifacts(
  threadId: string,
  picks: readonly Pick<ClaudeArtifact, 'url' | 'title'>[],
) {
  if (importing(state.run) || !picks.length) return;
  listenOnce();
  const total = picks.length;
  set({ run: { phase: 'starting', total, done: 0, title: picks[0].title } });
  try {
    await backend('claude_artifacts_import', {
      threadId,
      artifacts: picks.map(({ url, title }) => ({ url, title })),
    });
  } catch (failure) {
    set({ run: { phase: 'refused', total, error: words(failure) } });
  }
}

/** Puts a finished or refused import away, once its outcome was seen. */
export function clearImportRun() {
  if (!importing(state.run)) set({ run: null });
}

/** The outcome in a sentence or two: what came over, and how many didn't. */
export function importSummary(results: readonly ImportOutcome[]) {
  const count = (kind: ImportOutcome['state']) =>
    results.filter((result) => result.state === kind).length;
  const artifacts = (n: number) => `${n} ${n === 1 ? 'artifact' : 'artifacts'}`;
  const [imported, updated, unchanged, failed] = (
    ['imported', 'updated', 'unchanged', 'failed'] as const
  ).map(count);
  return [
    imported && `Brought over ${artifacts(imported)}.`,
    updated &&
      `Updated ${artifacts(updated)} to ${updated === 1 ? 'its newest version' : 'their newest versions'}.`,
    unchanged && `${unchanged} ${unchanged === 1 ? 'was' : 'were'} already up to date.`,
    failed && `${failed} didn’t come over.`,
  ]
    .filter(Boolean)
    .join(' ');
}

/** For tests: forgets every listing and import. */
export function resetClaudeImportForTests() {
  listGeneration++;
  state = { artifacts: null, listing: false, listError: '', run: null };
  for (const watcher of watchers) watcher();
}

/** For tests and the lab: as if the host told the window how an import goes. */
export const hearImportProgress = heard;
