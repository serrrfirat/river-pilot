import { useSyncExternalStore } from 'react';
import { act } from '../../api';
import { reportUnscoped } from '../../report';
import type { Warp } from '../../types';
import type { Project } from './model';
import { offerUndo } from './projectClose';
import { renameProjectKey } from './projectOrder';
import { currentPlace, go } from './route';

/**
 * Naming, recolouring and ungrouping a project, which is a River warp. A folder's threads that
 * get a name become a warp of their own. The new name and colour show in the frame they are
 * saved, before the host says so; ungrouping offers Undo, which groups the same threads again.
 */

export interface Look {
  name: string;
  hue: number;
}

const listeners = new Set<() => void>();
let edits: ReadonlyMap<string, Look> = new Map();

function changed() {
  listeners.forEach((listener) => listener());
}

function setEdit(key: string, look: Look | null) {
  const next = new Map(edits);
  if (look) next.set(key, look);
  else next.delete(key);
  edits = next;
  changed();
}

/** Names and colours saved but not yet shown by the host, by project key. */
export function useProjectEdits(): ReadonlyMap<string, Look> {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => edits,
    () => edits,
  );
}

/** `projects` with what was just saved, until the host shows it; then it lets go of it. */
export function withEdits(
  projects: readonly Project[],
  pending: ReadonlyMap<string, Look>,
): Project[] {
  if (!pending.size) return [...projects];
  return projects.map((project) => {
    const look = pending.get(project.key);
    return look ? { ...project, name: look.name, hue: look.hue } : project;
  });
}

/** Lets go of edits the host now shows, or whose project is gone. */
export function settleEdits(projects: readonly Project[]) {
  if (!edits.size) return;
  const shown = new Map(projects.map((project) => [project.key, project]));
  const next = new Map(
    [...edits].filter(([key, look]) => {
      const project = shown.get(key);
      return !!project && (project.name !== look.name || project.hue !== look.hue);
    }),
  );
  if (next.size === edits.size) return;
  edits = next;
  changed();
}

/** Why `name` can't name a project, or nothing when it can. */
export function nameProblem(
  name: string,
  warps: readonly Warp[],
  own: string | null,
): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return 'Give it a name.';
  const taken = warps.find(
    (warp) => warp.id !== own && warp.name.toLowerCase() === trimmed.toLowerCase(),
  );
  return taken ? `Another project is already called “${taken.name}”.` : undefined;
}

/**
 * Saves a project's name and colour. A warp changes in place; a folder's threads become a warp
 * with that name, keeping the folder's place in the sidebar.
 */
export async function editProject(project: Project, look: Look): Promise<void> {
  const name = look.name.trim();
  if (name === project.name && look.hue === project.hue) return;
  setEdit(project.key, { name, hue: look.hue });
  try {
    if (project.warp) {
      await act({
        action: 'update_warp',
        warp: project.warp.id,
        ...(name !== project.warp.name && { name }),
        ...(look.hue !== project.warp.color && { color: look.hue }),
      });
    } else {
      const warp = await act<Warp>({
        action: 'create_warp',
        name,
        color: look.hue,
        threads: project.roots.map(({ thread }) => thread.id),
      });
      if (warp?.id) {
        const key = `warp:${warp.id}`;
        renameProjectKey(project.key, key);
        // Its page, when open, follows it to its new name.
        const { route } = currentPlace();
        if (route.page === 'project' && route.key === project.key)
          go({ ...route, key }, { replace: true });
      }
    }
  } catch (error) {
    setEdit(project.key, null);
    reportUnscoped(error);
  }
}

/**
 * Takes the project apart: its threads stay where they are, each back in its folder's project.
 * Undo groups the same threads again, under the same name and colour.
 */
export async function ungroupProject(project: Project): Promise<void> {
  const warp = project.warp;
  if (!warp) return;
  const threads = project.roots.map(({ thread }) => thread.id);
  try {
    await act({ action: 'delete_warp', warp: warp.id });
  } catch (error) {
    reportUnscoped(error);
    return;
  }
  offerUndo({
    said: 'Ungrouped',
    title: warp.name,
    closings: [],
    back: () =>
      void act<Warp>({ action: 'create_warp', name: warp.name, color: warp.color, threads }).then(
        (again) => again?.id && renameProjectKey(project.key, `warp:${again.id}`),
        reportUnscoped,
      ),
  });
}
