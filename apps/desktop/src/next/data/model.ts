import { openNeeds, type HumanNeed } from '../../NeedsYou';
import { threadIndicatorState } from '../../ThreadIndicator';
import { threadShape, type ThreadShape } from '../../threadShape';
import { threadTree, type ThreadBranch } from '../../threadTree';
import type { Thread, Warp } from '../../types';
import type { AppState } from './store';

/**
 * What the new app's three screens are made of, worked out from the host's
 * threads and warps:
 *
 * - the Chief of Staff: the thread that acts for the user (`delegate`),
 * - the Chief's own threads, which are no project: the memory agent, and
 *   those the Chief started outside any project (`crewOf`),
 * - threads in no project, each on its own as classic shows them: those in
 *   the projects folder itself or the Chief's folder (`looseOf`),
 * - projects: each warp, plus one per folder for threads in no warp,
 * - each project's thread tree, nested under the thread that started each,
 *   and its captain, when it has one: the standing thread that keeps watch
 *   over the others (River's /warp-captain),
 * - Needs you: what waits on the user, by the thread it came from.
 */

/** A project: a warp, or the folder threads in no warp share. */
export interface Project {
  /** `warp:<id>` for a warp, `cwd:<path>` for a folder. */
  key: string;
  name: string;
  warp: Warp | null;
  /** The folder new threads in it start in, when it has one. */
  cwd: string;
  /** Root threads, open first (active, then parked), each with what it started. */
  roots: ThreadBranch[];
  /** The palette slot its card is tinted from. */
  hue: number;
}

/** The thread that acts for the user, preferring one that is open. */
export function chiefOf(threads: readonly Thread[]): Thread | undefined {
  const acting = threads.filter((thread) => thread.delegate && !thread.deleted);
  return (
    acting.find((thread) => thread.placement === 'active' && thread.persistent) ??
    acting.find((thread) => thread.placement === 'active') ??
    acting.find((thread) => thread.placement !== 'retired')
  );
}

const STAFF = /^staff$/i;
/** A folder named for the Chief, such as `~/Documents/Chief of Staff`. */
const CHIEFS_FOLDER = /^(chief[\s_-]*of[\s_-]*)?staff$/i;

/** The last part of a path, as a project's name. */
export function baseName(path: string): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** A repository URL's `name`, or undefined for anything else. */
function repoName(url: string | undefined): string | undefined {
  const match = url?.match(/github\.com[/:][\w.-]+\/([\w.-]+?)(?:\.git)?\/?$/i);
  return match?.[1];
}

type Sources = Pick<AppState, 'threads' | 'warps' | 'repoUrls'>;

/** The open threads but the Chief, each root with what it started. */
function openRoots(state: Sources, chief: Thread | undefined): ThreadBranch[] {
  return threadTree(
    state.threads.filter(
      (thread) => thread.placement !== 'retired' && !thread.deleted && thread.id !== chief?.id,
    ),
  );
}

/** Open roots first (active, then parked), each in its place. */
function placed(list: readonly ThreadBranch[]): ThreadBranch[] {
  return [...list].sort(
    (a, b) =>
      Number(a.thread.placement !== 'active') - Number(b.thread.placement !== 'active') ||
      a.thread.position - b.thread.position,
  );
}

type Place = 'crew' | 'loose' | 'project';

/** A path as the host compares folders: without the separator it may end in. */
const folderKey = (path: string) => path.trim().replace(/[\\/]+$/, '');

/**
 * Where a root thread sits in the sidebar:
 *
 * - `crew`, under the Chief: the memory agent, and a thread the Chief started in no project;
 * - `loose`, on its own: a thread in no project, as one started outside a project is. A thread
 *   is in no project when it is in no warp and works in the projects folder itself (`home`,
 *   where a new thread starts unless it belongs to a project) or in the Chief's own folder
 *   ("Chief of Staff"), and in no repository;
 * - `project`, in its warp's project or its folder's.
 *
 * Where the Chief itself runs says nothing: that is often a project's folder, whose threads stay
 * that project's.
 */
function placeOf(state: Sources, chief: Thread | undefined, home = ''): (thread: Thread) => Place {
  const homeKey = folderKey(home);
  return (thread) => {
    if (thread.memoryAgent) return 'crew';
    if (thread.warp || state.repoUrls[thread.id]) return 'project';
    const folder = folderKey(workspaceOf(thread.cwd));
    const nowhere = (!!homeKey && folder === homeKey) || CHIEFS_FOLDER.test(baseName(folder));
    if (!nowhere) return 'project';
    const chiefs = !!chief && (thread.parent === chief.id || thread.reportsTo === chief.id);
    return chiefs ? 'crew' : 'loose';
  };
}

/** The Chief's own threads, which sit under it rather than in a project (`placeOf`). */
export function crewOf(state: Sources, chief: Thread | undefined, home?: string): ThreadBranch[] {
  const place = placeOf(state, chief, home);
  return placed(openRoots(state, chief).filter((branch) => place(branch.thread) === 'crew'));
}

/**
 * The threads in no project, each on its own row as classic shows them, in the order they were
 * made: a thread started outside a project lands here until it is moved into one (`placeOf`).
 */
export function looseOf(state: Sources, chief: Thread | undefined, home?: string): ThreadBranch[] {
  const place = placeOf(state, chief, home);
  return placed(openRoots(state, chief).filter((branch) => place(branch.thread) === 'loose'));
}

/**
 * Every project, warps in their order first, then folders by name. `home` is the projects
 * folder, whose own threads are in no project (`looseOf`).
 */
export function projectsOf(state: Sources, chief: Thread | undefined, home?: string): Project[] {
  const place = placeOf(state, chief, home);
  const roots = openRoots(state, chief).filter((branch) => place(branch.thread) === 'project');
  const byWarp = new Map<string, ThreadBranch[]>();
  const byFolder = new Map<string, { name: string; cwd: string; roots: ThreadBranch[] }>();
  for (const branch of roots) {
    const { thread } = branch;
    if (thread.warp) {
      const list = byWarp.get(thread.warp) ?? [];
      list.push(branch);
      byWarp.set(thread.warp, list);
      continue;
    }
    const name = repoName(state.repoUrls[thread.id]) ?? baseName(workspaceOf(thread.cwd));
    const key = name.toLowerCase();
    const entry = byFolder.get(key) ?? { name, cwd: workspaceOf(thread.cwd), roots: [] };
    entry.roots.push(branch);
    byFolder.set(key, entry);
  }
  const warps = state.warps.filter(
    (warp) => !(chief && chief.warp === warp.id) && !STAFF.test(warp.name),
  );
  // A warp with every thread closed is a closed project: it waits under Closed, not here.
  const projects: Project[] = warps.flatMap((warp) => {
    const list = placed(byWarp.get(warp.id) ?? []);
    if (!list.length) return [];
    return [
      {
        key: `warp:${warp.id}`,
        name: warp.name,
        warp,
        cwd: workspaceOf(list[0].thread.cwd),
        roots: list,
        hue: warp.color,
      },
    ];
  });
  // Threads whose warp this window does not know (a linked host's) join a folder.
  for (const [id, list] of byWarp)
    if (!warps.some((warp) => warp.id === id) && !(chief && chief.warp === id))
      for (const branch of list) {
        const name = baseName(workspaceOf(branch.thread.cwd));
        const key = name.toLowerCase();
        const entry = byFolder.get(key) ?? {
          name,
          cwd: workspaceOf(branch.thread.cwd),
          roots: [],
        };
        entry.roots.push(branch);
        byFolder.set(key, entry);
      }
  const folders = [...byFolder.entries()].sort(([a], [b]) => a.localeCompare(b));
  folders.forEach(([key, entry], index) =>
    projects.push({
      key: `cwd:${key}`,
      name: entry.name,
      warp: null,
      cwd: entry.cwd,
      roots: placed(entry.roots),
      hue: (warps.length + index) % 14,
    }),
  );
  return projects;
}

/**
 * The repository a worktree belongs to, so a thread working on its own
 * branch counts in its repository's project: `…/repo/.river-pilot/worktrees/x`
 * and `…/repo-worktrees/x` read as `…/repo`.
 */
export function workspaceOf(cwd: string): string {
  const nested = cwd.match(/^(.*?)[\\/]\.[\w-]+[\\/]worktrees[\\/][^\\/]+[\\/]?$/);
  if (nested) return nested[1];
  return cwd;
}

/** Every thread in a branch, the branch's own first. */
export function threadsIn(branch: ThreadBranch): Thread[] {
  return [branch.thread, ...branch.children.flatMap(threadsIn)];
}

/** Every thread in a project. */
export function projectThreads(project: Project): Thread[] {
  return project.roots.flatMap(threadsIn);
}

/**
 * The thread a new thread in the project starts beside, for its host and folder: the root with
 * the most threads under it. Not a captain: see `captainOf`.
 */
export function leadOf(project: Project): { thread: Thread; workers: number } | undefined {
  let best: ThreadBranch | undefined;
  let size = 0;
  for (const branch of project.roots) {
    if (branch.thread.placement !== 'active') continue;
    const count = threadsIn(branch).length;
    if (count > size) {
      best = branch;
      size = count;
    }
  }
  return best && { thread: best.thread, workers: size - 1 };
}

/**
 * A project's captain, when it has one: an open thread that keeps going on its own
 * (persistent, as River's /warp-captain makes it) and keeps watch over the project, preferring
 * the one that runs the most threads; else a thread others in the project report to. A thread
 * that only started others is no captain.
 */
export function captainOf(project: Project): Thread | undefined {
  const threads = projectThreads(project);
  const open = (thread: Thread) => thread.placement !== 'retired' && !thread.deleted;
  let best: Thread | undefined;
  let size = -1;
  for (const branch of project.roots) {
    const thread = branch.thread;
    if (!thread.persistent || !open(thread)) continue;
    const count =
      threadsIn(branch).length + threads.filter((t) => t.reportsTo === thread.id).length;
    if (count > size) {
      best = thread;
      size = count;
    }
  }
  if (best) return best;
  const reported = new Map<string, number>();
  for (const thread of threads)
    if (thread.reportsTo) reported.set(thread.reportsTo, (reported.get(thread.reportsTo) ?? 0) + 1);
  return threads
    .filter((thread) => open(thread) && reported.has(thread.id))
    .sort((a, b) => reported.get(b.id)! - reported.get(a.id)!)[0];
}

/**
 * The thread a click on a project's name opens, so the user lands in the work and not on a page
 * that only points at it: the project's captain; else the thread they last had open in it; else
 * its most recently used open thread. None only when nothing in it is open.
 */
export function landingOf(project: Project, lastSeen?: string): Thread | undefined {
  const captain = captainOf(project);
  if (captain) return captain;
  const open = projectThreads(project).filter(
    (thread) => thread.placement !== 'retired' && !thread.deleted,
  );
  const seen = lastSeen && open.find((thread) => thread.id === lastSeen);
  if (seen) return seen;
  const roots = open.filter((thread) => project.roots.some((root) => root.thread === thread));
  return (roots.length ? roots : open).reduce<Thread | undefined>(
    (best, thread) =>
      !best || (thread.lastUsedAt ?? '') > (best.lastUsedAt ?? '') ? thread : best,
    undefined,
  );
}

/** The project a thread is in. */
export function projectOfThread(projects: readonly Project[], id: string): Project | undefined {
  return projects.find((project) => projectThreads(project).some((thread) => thread.id === id));
}

/** What waits on the user, newest first. */
export function needsOf(state: Pick<AppState, 'needsHuman'>): HumanNeed[] {
  return openNeeds(state.needsHuman).sort((a, b) => b.since.localeCompare(a.since));
}

/** How many of `needs` came from each thread. */
export function needsByThread(needs: readonly HumanNeed[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const need of needs) counts.set(need.threadId, (counts.get(need.threadId) ?? 0) + 1);
  return counts;
}

/** One of the app's six state shapes, its tone, and the state in words. */
export interface Shape {
  shape: ThreadShape;
  tone: string;
  words: string;
}

/** How the sidebar draws a thread's state, as the classic app's indicator does. */
export function shapeOf(thread: Thread, alerts: number, parentTitle?: string): Shape {
  const indicator = threadIndicatorState({
    status: thread.status,
    unread: thread.unread,
    alerts,
    parent: parentTitle,
    delegation: thread.delegation,
    acknowledged: thread.acknowledged,
    sleep: thread.sleep,
    persistent: thread.persistent,
    nudge: thread.nudge,
    queuePaused: thread.queuePaused,
  });
  const { shape, tone } = threadShape({
    status: thread.status,
    unread: thread.unread,
    running: indicator.running,
    silent: false,
    sleeping: Boolean(indicator.sleeping),
    armed: indicator.armed,
    paused: indicator.paused,
    hasAlert: indicator.hasAlert,
    openTask: Boolean(indicator.openTask),
    review: indicator.review,
    subthreads: indicator.waiting || undefined,
  });
  return { shape, tone, words: indicator.label };
}

/** Whether a thread is doing work now. */
export const isWorking = (thread: Thread) =>
  thread.status === 'running' || (thread.status === 'waiting' && !thread.sleep);

/** How many of the projects' threads are working now. */
export const workingIn = (projects: readonly Project[]) =>
  projects.reduce((total, project) => total + projectThreads(project).filter(isWorking).length, 0);

/** A thread's title as the app shows it. */
export const titleOf = (thread: Pick<Thread, 'title' | 'untitled'>) =>
  thread.untitled || !thread.title.trim() ? 'New thread' : thread.title;
