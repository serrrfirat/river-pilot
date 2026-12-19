import { useRef, useState } from 'react';
import { ActionMenu, type MenuAction, type MenuPlace } from '../../ActionMenu';
import { FOLDER_ICON, FolderPrompt } from '../../ArtifactFolders';
import { artifactFolder, artifactPinned, placeArtifacts } from '../../artifactPlaces';
import { briefArchived, briefUnread, setBriefState } from '../../briefState';
import { reportUnscoped } from '../../report';
import type { PlanSummary } from '../../types';

// Icons in the 20×20 box `ActionMenu` takes.
const PIN_ICON = 'M7.9 3.1h4.2v4.1l2.5 3.4H5.4l2.5-3.4V3.1Z M10 10.6v6.3';
const NEW_FOLDER_ICON = `${FOLDER_ICON} M10 9.5v4M8 11.5h4`;
const OUT_ICON = 'm6 6 8 8m0-8-8 8';
const UNREAD_ICON = 'M10 7.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z';
const ARCHIVE_ICON = 'M3 4.5h14v3H3Z M4.5 7.5V16h11V7.5 M8.5 10.5h3';
// One app window, not two overlapping (that reads as Copy).
const WINDOW_ICON =
  'M3.5 3.5h13A1.5 1.5 0 0 1 18 5v10a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 2 15V5a1.5 1.5 0 0 1 1.5-1.5Z M2 7h16 M5.5 3.5V7 M8.5 3.5V7';

/**
 * What can be done with one artifact where the user keeps it: pin it to the top of the library,
 * file it in a folder (or a new one), mark it unread, archive it. Each change shows at once and
 * its host keeps it; one the host refuses is taken back.
 */
export function ArtifactMenu({
  at,
  brief,
  folders,
  onOpenWindow,
  close,
}: {
  at: MenuPlace;
  brief: PlanSummary;
  /** The folders the library has, by name. */
  folders: readonly string[];
  /** Opens the artifact in a window of its own, where the menu offers it. */
  onOpenWindow?(): void;
  close(): void;
}) {
  const [naming, setNaming] = useState(false);
  // New folder… turns the menu into the prompt for its name, rather than closing it.
  const asking = useRef(false);
  const pinned = artifactPinned(brief);
  const folder = artifactFolder(brief);
  const unread = briefUnread(brief);
  const archived = briefArchived(brief);
  const place = (change: { pinned?: boolean; folder?: string }) =>
    void placeArtifacts([brief], change).catch(reportUnscoped);
  const flag = (patch: { unread?: boolean; archived?: boolean }) =>
    void setBriefState(brief, patch).catch(reportUnscoped);
  if (naming)
    return (
      <FolderPrompt at={at} count={1} submit={(name) => place({ folder: name })} close={close} />
    );
  const actions: MenuAction[] = [
    {
      label: pinned ? 'Unpin from the top' : 'Pin to the top',
      icon: PIN_ICON,
      run: () => place({ pinned: !pinned }),
    },
    ...folders.map((name, index) => ({
      label: name,
      icon: FOLDER_ICON,
      current: name === folder,
      separator: index === 0,
      run: () => {
        if (name !== folder) place({ folder: name });
      },
    })),
    {
      label: 'New folder…',
      icon: NEW_FOLDER_ICON,
      separator: folders.length === 0,
      run: () => {
        asking.current = true;
        setNaming(true);
      },
    },
    ...(folder
      ? [{ label: `Take it out of ${folder}`, icon: OUT_ICON, run: () => place({ folder: '' }) }]
      : []),
    ...(onOpenWindow
      ? [{ label: 'Open in its own window', icon: WINDOW_ICON, separator: true, run: onOpenWindow }]
      : []),
    {
      label: unread ? 'Mark as read' : 'Mark as unread',
      icon: UNREAD_ICON,
      separator: !onOpenWindow,
      run: () => flag({ unread: !unread }),
    },
    {
      label: archived ? 'Take it out of the archive' : 'Archive',
      icon: ARCHIVE_ICON,
      run: () => flag({ archived: !archived }),
    },
  ];
  return (
    <ActionMenu
      at={at}
      label={`${brief.title}: where it is kept`}
      actions={actions}
      close={() =>
        // The menu closes before its choice runs: New folder… keeps it, as the prompt.
        queueMicrotask(() => {
          if (!asking.current) close();
        })
      }
    />
  );
}
