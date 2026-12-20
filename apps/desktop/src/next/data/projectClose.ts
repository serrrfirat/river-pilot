import { useSyncExternalStore } from 'react';
import { act } from '../../api';
import { reportUnscoped } from '../../report';
import type { Thread } from '../../types';
import { closeThread, undoClose, type Closing } from './actions';
import { threadsIn, type Project } from './model';

/**
 * Closing a whole project at once: every thread in it goes to Closed, Undo takes them all back
 * for five minutes, and after that the project waits under Closed in the sidebar, where Reopen
 * puts each of its threads back where it was. Where each thread stands is the host's; which
 * threads closed together, and so reopen together, is kept on this computer.
 */
export interface ClosedProject {
  key: string;
  name: string;
  /** The palette slot its card was tinted from. */
  hue: number;
  /** Each thread it closed, and where it was before. */
  threads: { id: string; from: Thread['placement'] }[];
  at: string;
}

/** What the sidebar's Undo takes back: a thread or a project closed, or a project ungrouped. */
export interface Undoable {
  /** What was done, before its name: "Closed" when absent. */
  said?: string;
  title: string;
  closings: Closing[];
  /** The project closed, when it was one. */
  project?: string;
  /** Puts back what isn't a close. */
  back?: () => void;
}

const KEY = 'river-pilot-next-closed-projects';
const listeners = new Set<() => void>();
let records: ClosedProject[] | undefined;
let closing: ReadonlySet<string> = new Set();
let undoable: Undoable | null = null;

function saved(): ClosedProject[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(value)
      ? value.filter(
          (each): each is ClosedProject =>
            !!each && typeof each.key === 'string' && Array.isArray(each.threads),
        )
      : [];
  } catch {
    return [];
  }
}

function changed() {
  listeners.forEach((listener) => listener());
}

function write(next: ClosedProject[]) {
  records = next;
  try {
    if (next.length) localStorage.setItem(KEY, JSON.stringify(next));
    else localStorage.removeItem(KEY);
  } catch {
    // Storage full or gone: the threads are closed all the same, only the grouping is lost.
  }
  changed();
}

const closedProjects = () => (records ??= saved());

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The projects closed as one, newest first, whatever has become of their threads since. */
export function useClosedProjects(): readonly ClosedProject[] {
  return useSyncExternalStore(subscribe, closedProjects, closedProjects);
}

/** Projects on their way to Closed: gone from the sidebar before the host has said so. */
export function useClosing(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    () => closing,
    () => closing,
  );
}

export function useUndoable(): Undoable | null {
  return useSyncExternalStore(
    subscribe,
    () => undoable,
    () => undoable,
  );
}

function setClosing(key: string, on: boolean) {
  if (closing.has(key) === on) return;
  const next = new Set(closing);
  if (on) next.add(key);
  else next.delete(key);
  closing = next;
  changed();
}

/** Lets go of projects the host now shows closed, or that are back. */
export function settleClosing(listed: ReadonlySet<string>) {
  const next = [...closing].filter((key) => listed.has(key));
  if (next.length === closing.size) return;
  closing = new Set(next);
  changed();
}

export function offerUndo(next: Undoable | null) {
  undoable = next;
  changed();
}

function forget(key: string) {
  const all = closedProjects();
  if (all.some((record) => record.key === key)) write(all.filter((record) => record.key !== key));
}

/** Closes every thread in `project`, the project leaving the sidebar in the same frame. */
export async function closeProject(project: Project): Promise<void> {
  const threads = project.roots.flatMap(threadsIn);
  if (!threads.length) return;
  setClosing(project.key, true);
  write([
    {
      key: project.key,
      name: project.name,
      hue: project.hue,
      threads: threads.map((thread) => ({ id: thread.id, from: thread.placement })),
      at: new Date().toISOString(),
    },
    ...closedProjects().filter((record) => record.key !== project.key),
  ]);
  // Each root takes the threads it started with it (`place_with_undo`).
  const results = await Promise.allSettled(project.roots.map(({ thread }) => closeThread(thread)));
  const closings = results.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : [],
  );
  for (const result of results) if (result.status === 'rejected') reportUnscoped(result.reason);
  // What could not close shows again, in its project.
  if (closings.length < results.length) setClosing(project.key, false);
  if (!closings.length) {
    forget(project.key);
    return;
  }
  offerUndo({ title: project.name, closings, project: project.key });
}

/** Takes back the last close, while the host still keeps the way back. */
export function undo(taken: Undoable) {
  offerUndo(null);
  if (taken.project) {
    setClosing(taken.project, false);
    forget(taken.project);
  }
  for (const closed of taken.closings) void undoClose(closed);
  taken.back?.();
}

/** Puts each thread of a closed project back where it was before it closed. */
export function reopenProject(record: ClosedProject, threads: readonly Thread[]) {
  forget(record.key);
  if (undoable?.project === record.key) offerUndo(null);
  const now = new Map(threads.map((thread) => [thread.id, thread]));
  for (const { id, from } of record.threads) {
    const thread = now.get(id);
    if (!thread || thread.deleted || thread.placement !== 'retired') continue;
    const placement = from === 'retired' ? 'active' : from;
    void act({ action: 'set_placement', id, placement }).catch(reportUnscoped);
  }
}

/**
 * The closed projects to show under Closed: those whose threads are all still closed. One
 * reopened since, here or anywhere, brings its project back to the sidebar instead.
 */
export function stillClosed(
  all: readonly ClosedProject[],
  threads: readonly Thread[],
): ClosedProject[] {
  const now = new Map(threads.map((thread) => [thread.id, thread]));
  return all.filter((record) => {
    const states = record.threads.map(({ id }) => now.get(id)).filter((t) => t && !t.deleted);
    return states.length > 0 && states.every((thread) => thread!.placement === 'retired');
  });
}

/** What closing a whole project would cost, in words; nothing means it closes at once. */
export function projectCloseCost(
  project: Project,
  counts: ReadonlyMap<string, number>,
  working: (thread: Thread) => boolean,
): { text: string; stops: boolean } {
  const threads = project.roots.flatMap(threadsIn);
  const live = threads.filter(working).length;
  const needs = threads.reduce((total, thread) => total + (counts.get(thread.id) ?? 0), 0);
  const out: string[] = [];
  if (live === 1) out.push('One of its threads is working, and closing stops it.');
  else if (live) out.push(`${live} of its threads are working, and closing stops them.`);
  if (needs === 1) out.push('Its request leaves Needs you.');
  else if (needs) out.push(`${needs} of its requests leave Needs you.`);
  return { text: out.join(' '), stops: live > 0 };
}
