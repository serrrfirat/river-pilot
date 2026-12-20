import { createThread, startThread } from './actions';
import { leadOf, type Project } from './model';
import { go } from './route';

/** A new thread in `project` (beside its lead, in its folder), or on its own, opened. */
export function openNewThread(project?: Project) {
  const lead = project && leadOf(project);
  const { id, created } = createThread({
    warp: project?.warp?.id ?? null,
    projectOf: lead?.thread.id,
    cwd: project?.cwd || undefined,
  });
  created.catch(() => {});
  go({ page: 'thread', id });
}

/**
 * Starts a captain for a named project: a thread in it running River's /warp-captain, which
 * keeps going on its own, watches the project's threads, folds in their finished work and
 * reports one line per change. Only a named project (a warp) has threads to watch. Its id.
 */
export function startCaptain(project: Project): string | undefined {
  if (!project.warp) return undefined;
  const lead = leadOf(project);
  return startThread(
    {
      title: 'Captain',
      warp: project.warp.id,
      projectOf: lead?.thread.id,
      cwd: project.cwd || undefined,
    },
    `/warp-captain Keep watch over the threads in “${project.name}”: run them, fold in their finished work, and tell me one line per change.`,
  );
}
