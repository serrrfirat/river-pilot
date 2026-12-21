import { useMemo, useRef, useState, type CSSProperties } from 'react';
import type { HumanNeed } from '../../NeedsYou';
import { WARP_COLORS } from '../../WarpDialog';
import { isWorking, needsByThread, type Project } from '../data/model';
import { closeProject, projectCloseCost } from '../data/projectClose';
import { editProject, nameProblem, ungroupProject } from '../data/projectEdit';
import { go } from '../data/route';
import { useApp } from '../data/store';
import { HUES } from '../rail/hues';
import { useDismiss } from '../ui/dismiss';
import { Icon } from '../ui/icons';
import { Sheet } from '../ui/Sheet';
import { Item } from './ThreadMenu';

/** What a project's menu does: its name and colour, taking it apart, closing it. */
export type ProjectAct = 'page' | 'look' | 'ungroup' | 'close';

/**
 * A project's own actions, as menu items: in the "More" menu of its page, and in the menu a
 * right click on its card in the sidebar opens.
 */
export function ProjectItems({
  project,
  withPage = false,
  onPick,
}: {
  project: Project;
  /** Offers the project's own page, from the sidebar, where a click on its name opens a thread. */
  withPage?: boolean;
  onPick(act: ProjectAct): void;
}) {
  return (
    <>
      {withPage && (
        <Item
          icon="grid"
          note="Needs you, the work under way, and what is done"
          onClick={() => onPick('page')}
        >
          Open the project page
        </Item>
      )}
      <Item
        icon="pencil"
        note={project.warp ? undefined : 'Keeps the threads of this folder together, by name'}
        onClick={() => onPick('look')}
      >
        {project.warp ? 'Rename and recolour' : 'Name this project'}
      </Item>
      {project.warp && (
        <Item
          icon="columns"
          note="Its threads stay, each back with its folder"
          onClick={() => onPick('ungroup')}
        >
          Ungroup
        </Item>
      )}
      <Item
        icon="x"
        note="Every thread in it goes to Closed, and Reopen brings them back"
        onClick={() => onPick('close')}
      >
        Close the project
      </Item>
    </>
  );
}

/**
 * The "More" menu of a project's page: rename and recolour it, ungroup it, or close it. Closing
 * asks first when it would stop work or take requests out of Needs you; Undo waits in the
 * sidebar for the rest. A project that leaves the sidebar takes its page with it, to the Chief.
 */
export function ProjectMenu({ project, needs }: { project: Project; needs: readonly HumanNeed[] }) {
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState<'look' | 'close' | null>(null);
  const wrap = useRef<HTMLSpanElement>(null);
  useDismiss(wrap, open, () => setOpen(false));
  const counts = useMemo(() => needsByThread(needs), [needs]);
  const shut = () => {
    setAsking(null);
    go({ page: 'chief' }, { replace: true });
    void closeProject(project);
  };
  const pick = (act: ProjectAct) => {
    setOpen(false);
    if (act === 'look') setAsking('look');
    else if (act === 'ungroup') {
      go({ page: 'chief' }, { replace: true });
      void ungroupProject(project);
    } else if (projectCloseCost(project, counts, isWorking).text) setAsking('close');
    else shut();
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
          <ProjectItems project={project} onPick={pick} />
        </div>
      )}
      {asking === 'look' && <LookSheet project={project} close={() => setAsking(null)} />}
      {asking === 'close' && (
        <CloseSheet
          project={project}
          counts={counts}
          close={() => setAsking(null)}
          onClose={shut}
        />
      )}
    </span>
  );
}

/**
 * A project's name and colour. A folder's threads named here become a project of their own,
 * kept together wherever they work. A name another project has is refused here, in the sheet.
 */
export function LookSheet({ project, close }: { project: Project; close(): void }) {
  const warps = useApp((state) => state.warps);
  const [name, setName] = useState(project.warp ? project.name : '');
  const [hue, setHue] = useState(project.hue % HUES.length);
  const [tried, setTried] = useState(false);
  const problem = nameProblem(name, warps, project.warp?.id ?? null);
  const shown = tried ? problem : undefined;
  const save = () => {
    setTried(true);
    if (problem) return;
    close();
    void editProject(project, { name: name.trim(), hue });
  };
  return (
    <Sheet
      title={project.warp ? `Rename “${project.name}”` : `Name “${project.name}”`}
      about={
        project.warp
          ? undefined
          : 'Its threads are grouped by the folder they work in. A name keeps them together as a project of their own, wherever they work.'
      }
      className="sm"
      close={close}
    >
      <form
        className="sh-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <label className="sh-fld">
          Name
          <input
            className="fld"
            value={name}
            maxLength={120}
            placeholder={project.name}
            spellCheck={false}
            aria-invalid={!!shown}
            aria-describedby={shown ? 'pl-err' : undefined}
            data-first
            onChange={(event) => setName(event.target.value)}
            onFocus={(event) => event.currentTarget.select()}
          />
        </label>
        {shown && (
          <p className="sh-err" id="pl-err" role="alert">
            {shown}
          </p>
        )}
        <div className="sh-fld">
          Colour
          <div className="pl-hues" role="radiogroup" aria-label="Colour">
            {HUES.map((rgb, index) => (
              <input
                key={index}
                type="radio"
                name="project-hue"
                aria-label={WARP_COLORS[index] ?? `Colour ${index + 1}`}
                title={WARP_COLORS[index]}
                checked={hue === index}
                style={{ '--tg': rgb } as CSSProperties}
                onChange={() => setHue(index)}
              />
            ))}
          </div>
        </div>
        <footer className="sh-f">
          <span />
          <button className="btn ghost" type="button" onClick={close}>
            Cancel
          </button>
          <button className="btn pri" type="submit">
            Save
          </button>
        </footer>
      </form>
    </Sheet>
  );
}

export function CloseSheet({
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
