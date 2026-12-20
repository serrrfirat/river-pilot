import { useMemo, useRef, useState } from 'react';
import type { HumanNeed } from '../../NeedsYou';
import { isWorking, needsByThread, type Project } from '../data/model';
import { closeProject, projectCloseCost } from '../data/projectClose';
import { go } from '../data/route';
import { useDismiss } from '../ui/dismiss';
import { Icon } from '../ui/icons';
import { Sheet } from '../ui/Sheet';
import { Item } from './ThreadMenu';

/**
 * A project's own actions, in the "More" menu of its page: closing it, which sends every
 * thread in it to Closed at once. Undo waits in the sidebar, and Closed keeps the project
 * with Reopen.
 */
export function ProjectMenu({ project, needs }: { project: Project; needs: readonly HumanNeed[] }) {
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  useDismiss(wrap, open, () => setOpen(false));
  const counts = useMemo(() => needsByThread(needs), [needs]);
  const shut = () => {
    setAsking(false);
    go({ page: 'chief' }, { replace: true });
    void closeProject(project);
  };
  return (
    <span className="th-mn" ref={wrap}>
      <button
        className={`sq-btn${open ? ' is-on' : ''}`}
        type="button"
        aria-label="More for this project"
        title="More"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((now) => !now)}
      >
        <Icon name="more" size={16} />
      </button>
      {open && (
        <div className="menu-pop th-pop" role="menu" aria-label="This project">
          <Item
            icon="x"
            note="Every thread in it goes to Closed, and Reopen brings them back"
            onClick={() => {
              setOpen(false);
              if (projectCloseCost(project, counts, isWorking).text) setAsking(true);
              else shut();
            }}
          >
            Close the project
          </Item>
        </div>
      )}
      {asking && (
        <CloseSheet
          project={project}
          counts={counts}
          close={() => setAsking(false)}
          onClose={shut}
        />
      )}
    </span>
  );
}

function CloseSheet({
  project,
  counts,
  close,
  onClose,
}: {
  project: Project;
  counts: ReadonlyMap<string, number>;
  close(): void;
  onClose(): void;
}) {
  const cost = projectCloseCost(project, counts, isWorking);
  return (
    <Sheet
      title={`Close “${project.name}”?`}
      about={`${cost.text} Every thread in it goes to Closed. Undo waits in the sidebar, and Closed keeps the project with Reopen.`}
      role="alertdialog"
      className="sm"
      close={close}
      closeButton={false}
    >
      <footer className="sh-f">
        <span />
        <button className="btn ghost" type="button" data-first onClick={close}>
          Keep it
        </button>
        <button className="btn pri danger" type="button" onClick={onClose}>
          {cost.stops ? 'Stop and close' : 'Close'}
        </button>
      </footer>
    </Sheet>
  );
}
