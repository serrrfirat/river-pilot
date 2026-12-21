import { useSyncExternalStore } from 'react';
import { act } from '../../api';
import { reportUnscoped } from '../../report';
import type { ThreadBranch } from '../../threadTree';
import type { Thread, Warp } from '../../types';
import type { Project } from './model';
import { offerUndo } from './projectClose';
import { renameProjectKey } from './projectOrder';
import { actOnThread } from './store';

/**
 * Moving a thread that is in no project into one. A named project (a warp) takes it at once:
 * the window lays the move over the host's rows until they show it. A folder's project becomes
 * a named one, under the same name and colour, with the thread in it, as naming it does; the
 * thread shows in it from the frame it is moved until the host's rows do. Undo takes it out
 * again, and a folder's project back to being its folder.
 */

const listeners = new Set<() => void>();
/** Threads moving into a folder's project, by thread id: the project's key. */
let joining: ReadonlyMap<string, string> = new Map();

function setJoining(id: string, key: string | null) {
  const next = new Map(joining);
  if (key) next.set(id, key);
  else next.delete(id);
  joining = next;
  listeners.forEach((listener) => listener());
}

/** The threads on their way into a folder's project, by thread id. */
export function useJoining(): ReadonlyMap<string, string> {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => joining,
    () => joining,
  );
}

/** `projects` and `loose` with each thread on its way into a project shown in it already. */
export function withJoining(
  projects: Project[],
  loose: ThreadBranch[],
  pending: ReadonlyMap<string, string>,
): { projects: Project[]; loose: ThreadBranch[] } {
  if (!pending.size) return { projects, loose };
  const moving = new Map<string, ThreadBranch[]>();
  const left = loose.filter((branch) => {
    const key = pending.get(branch.thread.id);
    if (!key || !projects.some((project) => project.key === key)) return true;
    moving.set(key, [...(moving.get(key) ?? []), branch]);
    return false;
  });
  if (!moving.size) return { projects, loose };
  return {
    projects: projects.map((project) => {
      const more = moving.get(project.key);
      return more ? { ...project, roots: [...project.roots, ...more] } : project;
    }),
    loose: left,
  };
}

/** Lets go of each move the host's rows now show, or whose thread or project is gone. */
export function settleJoining(threads: readonly Thread[], projects: readonly Project[]) {
  if (!joining.size) return;
  const next = new Map(
    [...joining].filter(([id, key]) => {
      const thread = threads.find((each) => each.id === id);
      return (
        !!thread &&
        !thread.deleted &&
        !thread.warp &&
        projects.some((project) => project.key === key)
      );
    }),
  );
  if (next.size === joining.size) return;
  joining = next;
  listeners.forEach((listener) => listener());
}

/** Moves `thread`, in no project, into `project`, and offers to take it back out. */
export async function moveIntoProject(thread: Thread, project: Project): Promise<void> {
  if (project.warp) {
    const warp = project.warp.id;
    try {
      await actOnThread({ action: 'assign_warp', id: thread.id, warp });
    } catch (error) {
      reportUnscoped(error);
      return;
    }
    offerUndo({
      said: 'Moved to',
      title: project.name,
      closings: [],
      back: () =>
        void actOnThread({ action: 'assign_warp', id: thread.id, warp: null }).catch(
          reportUnscoped,
        ),
    });
    return;
  }
  setJoining(thread.id, project.key);
  let made: Warp | null;
  try {
    made = await act<Warp>({
      action: 'create_warp',
      name: project.name,
      color: project.hue,
      threads: [...project.roots.map((branch) => branch.thread.id), thread.id],
    });
  } catch (error) {
    setJoining(thread.id, null);
    reportUnscoped(error);
    return;
  }
  if (!made?.id) return;
  // The folder's place in the sidebar is the named project's now.
  renameProjectKey(project.key, `warp:${made.id}`);
  const warp = made.id;
  offerUndo({
    said: 'Moved to',
    title: project.name,
    closings: [],
    // The folder's own threads go back to being its folder, in its place; the thread, to no
    // project.
    back: () =>
      void act({ action: 'delete_warp', warp }).then(
        () => renameProjectKey(`warp:${warp}`, project.key),
        reportUnscoped,
      ),
  });
}
