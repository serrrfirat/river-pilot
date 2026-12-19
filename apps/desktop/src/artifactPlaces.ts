import { useSyncExternalStore } from 'react';
import { workflow } from './api';
import { hostsSnapshot } from './hosts';
import { patchBriefSummaries, type BriefSummaryPatch } from './planStore';
import type { PlanSummary } from './types';

/** Longest folder name the engine keeps (`MAX_FOLDER_NAME` in briefs.rs). */
export const MAX_FOLDER_NAME = 60;

/** Where the user keeps an artifact in the library: pinned to the top, and in a folder. */
export interface ArtifactPlace {
  pinned?: boolean;
  /** The folder's name; an empty name takes the artifact out of its folder. */
  folder?: string;
}

export type PlaceTarget = Pick<
  PlanSummary,
  'id' | 'threadId' | 'host' | 'title' | 'pinned' | 'folder'
>;

interface Pending {
  pinned?: { value: boolean; seq: number };
  folder?: { value: string; seq: number };
}

interface StateReply {
  updated?: Array<{ id: string; pinned?: boolean; folder?: string }>;
  unsupported?: string[];
  failed?: Array<{ id: string; error?: string }>;
}

const pending = new Map<string, Pending>();
const listeners = new Set<() => void>();
let version = 0;
let nextSeq = 0;
let queue: Promise<void> = Promise.resolve();

function publish() {
  version++;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Re-renders when a pin or folder changes before its host confirms it; returns a version. */
export function useArtifactPlaces(): number {
  return useSyncExternalStore(subscribe, () => version);
}

/** Whether `artifact` is pinned, counting a change its host has not confirmed yet. */
export function artifactPinned(artifact: Pick<PlanSummary, 'id' | 'pinned'>): boolean {
  return pending.get(artifact.id)?.pinned?.value ?? artifact.pinned === true;
}

/** The folder `artifact` is in, or '' for none, counting a change not confirmed yet. */
export function artifactFolder(artifact: Pick<PlanSummary, 'id' | 'folder'>): string {
  return pending.get(artifact.id)?.folder?.value ?? artifact.folder ?? '';
}

/** Why the library cannot keep `name` as a folder name, or undefined when it can. */
export function folderNameProblem(name: string): string | undefined {
  const trimmed = name.trim();
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(trimmed)) {
    return 'A folder name cannot hold line breaks or control characters';
  }
  if ([...trimmed].length > MAX_FOLDER_NAME) {
    return `A folder name is at most ${MAX_FOLDER_NAME} characters`;
  }
  return undefined;
}

/** The folders that `artifacts` are in, sorted by name, with how many each holds. */
export function artifactFolders(
  artifacts: Iterable<Pick<PlanSummary, 'id' | 'folder'>>,
): Array<{ name: string; count: number }> {
  const counts = new Map<string, number>();
  for (const artifact of artifacts) {
    const folder = artifactFolder(artifact);
    if (folder) counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  const collate = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  return [...counts]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => collate.compare(a.name, b.name));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Pins, unpins or files `targets` at once: the library shows the change in
 * the same frame, then each artifact's host keeps it (`set_brief_states`),
 * without a new revision. A change the host refuses is taken back and the
 * returned promise rejects with why.
 */
export function placeArtifacts(
  targets: readonly PlaceTarget[],
  place: ArtifactPlace,
): Promise<void> {
  const folder = place.folder === undefined ? undefined : place.folder.trim();
  const problem = folder === undefined ? undefined : folderNameProblem(folder);
  if (problem) return Promise.reject(new Error(problem));
  const seen = new Set<string>();
  const items: Array<{ target: PlaceTarget; seq: number }> = [];
  for (const target of targets) {
    const changes =
      (place.pinned !== undefined && artifactPinned(target) !== place.pinned) ||
      (folder !== undefined && artifactFolder(target) !== folder);
    if (!changes || seen.has(target.id)) continue;
    seen.add(target.id);
    const seq = ++nextSeq;
    const entry = pending.get(target.id) ?? {};
    if (place.pinned !== undefined) entry.pinned = { value: place.pinned, seq };
    if (folder !== undefined) entry.folder = { value: folder, seq };
    pending.set(target.id, entry);
    items.push({ target, seq });
  }
  if (items.length === 0) return Promise.resolve();
  publish();

  const settle = (confirmed: ReadonlyMap<string, BriefSummaryPatch>) => {
    for (const { target, seq } of items) {
      const entry = pending.get(target.id);
      if (!entry) continue;
      if (entry.pinned?.seq === seq) delete entry.pinned;
      if (entry.folder?.seq === seq) delete entry.folder;
      if (!entry.pinned && !entry.folder) pending.delete(target.id);
    }
    patchBriefSummaries(confirmed);
    publish();
  };

  const run = async () => {
    const self = hostsSnapshot().self.id;
    const updates = items.map(({ target }) => ({
      id: target.id,
      threadId: target.threadId,
      ...(target.host && target.host !== self ? { host: target.host } : {}),
      ...(place.pinned !== undefined ? { pinned: place.pinned } : {}),
      ...(folder !== undefined ? { folder } : {}),
    }));
    let reply: StateReply | undefined;
    try {
      reply = await workflow<StateReply | undefined>('', 'set_brief_states', { updates });
    } catch (error) {
      settle(new Map());
      throw error;
    }
    const confirmed = new Map<string, BriefSummaryPatch>();
    const errors: string[] = [];
    const updated = new Map((reply?.updated ?? []).map((entry) => [entry.id, entry]));
    const failed = new Map((reply?.failed ?? []).map((entry) => [entry.id, entry.error]));
    for (const { target } of items) {
      const entry = updated.get(target.id);
      if (entry && 'pinned' in entry) {
        confirmed.set(target.id, {
          pinned: entry.pinned === true,
          folder: entry.folder || undefined,
        });
      } else if (entry) {
        // A host from before pins and folders answers without them.
        errors.push(
          `The computer that holds “${target.title}” runs a River Pilot without pins and folders`,
        );
      } else {
        errors.push(failed.get(target.id) || `“${target.title}” was not confirmed by its host`);
      }
    }
    settle(confirmed);
    if (errors.length === 1) throw new Error(errors[0]);
    if (errors.length > 1) {
      throw new Error(`Couldn't place ${errors.length} artifacts: ${errors[0]}`);
    }
  };
  const task = queue.then(run, run);
  queue = task.catch(() => {});
  return task.catch((error: unknown) => {
    throw error instanceof Error ? error : new Error(errorMessage(error));
  });
}

/** Clears unconfirmed changes between tests. */
export function resetArtifactPlacesForTest() {
  pending.clear();
  nextSeq = 0;
  queue = Promise.resolve();
  publish();
}
