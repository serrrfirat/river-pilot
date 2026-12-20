import { noteOpened } from '../../artifactOpened';
import { openArtifactWindow } from '../../artifactWindow';
import { fileHost } from '../../hosts';
import type { PlanSummary, Thread } from '../../types';
import { titleOf } from '../data/model';

/**
 * Opens `artifact` in a window of its own (`artifact.html`, shared with the classic app), or
 * brings forward the one it has. Its owner's host is where the window reads it from.
 */
export function openOwnWindow(
  artifact: Pick<PlanSummary, 'id' | 'threadId' | 'host' | 'title'>,
  owner: Thread | undefined,
) {
  noteOpened(artifact.id);
  void openArtifactWindow({
    id: artifact.id,
    threadId: artifact.threadId,
    host: fileHost(owner ?? { host: artifact.host }) ?? null,
    title: artifact.title,
    threadTitle: owner ? titleOf(owner) : undefined,
  });
}
