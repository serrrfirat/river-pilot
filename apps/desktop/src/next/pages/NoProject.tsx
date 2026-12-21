import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import type { Thread } from '../../types';
import { projectThreads, type Project } from '../data/model';
import { moveIntoProject } from '../data/moveThread';
import { HUES } from '../rail/hues';
import { Icon } from '../ui/icons';

/**
 * Where a project's thread names its project, a thread in no project says so, and offers to
 * move it into one: a menu of the projects, each in its colour. The thread moves from the frame
 * it is picked, and the sidebar offers Undo. A thread its host has not made yet waits for it.
 */
export function NoProject({ thread, projects }: { thread: Thread; projects: readonly Project[] }) {
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // Set by the press on the button that closed the menu, so its click does not open it again.
  const shut = useRef(false);
  const made = !thread.provisional && !thread.setup;
  const close = (back = false) => {
    setAt(null);
    if (back) requestAnimationFrame(() => button.current?.focus());
  };
  // A press outside the menu closes it, its own button's too, which then does not open it
  // again; Escape closes it and gives the button its focus back.
  const open = !!at;
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (menu.current?.contains(target)) return;
      shut.current = !!button.current?.contains(target);
      close();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    };
    document.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);
  // Under the button, kept inside the window; its first project takes focus.
  useLayoutEffect(() => {
    const element = menu.current;
    if (!at || !element) return;
    const box = element.getBoundingClientRect();
    const left = Math.max(8, Math.min(at.left, window.innerWidth - box.width - 8));
    const top = Math.max(8, Math.min(at.top, window.innerHeight - box.height - 8));
    if (left !== at.left || top !== at.top) setAt({ left, top });
    if (!element.contains(document.activeElement))
      element.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [at]);
  const toggle = () => {
    if (shut.current) {
      shut.current = false;
      return;
    }
    if (at) return close();
    const box = button.current?.getBoundingClientRect();
    if (box) setAt({ left: box.left - 8, top: box.bottom + 6 });
  };
  const pick = (project: Project) => {
    close(true);
    void moveIntoProject(thread, project);
  };
  return (
    <>
      <button
        ref={button}
        className={`link np-b${at ? ' is-on' : ''}`}
        type="button"
        aria-haspopup="menu"
        aria-expanded={!!at}
        disabled={!made}
        title={made ? 'In no project: move it into one' : 'Once the thread is made'}
        onClick={toggle}
      >
        No project
        <Icon name="down" size={12} stroke={2.2} />
      </button>
      {at &&
        createPortal(
          <div
            ref={menu}
            className="menu-pop th-pop np-pop is-at"
            role="menu"
            aria-label="Move into a project"
            style={at}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
              event.preventDefault();
              const items = [
                ...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'),
              ];
              const index = items.indexOf(document.activeElement as HTMLElement);
              const step = event.key === 'ArrowDown' ? 1 : -1;
              items[(index + step + items.length) % items.length]?.focus();
            }}
          >
            <p className="mp-h np-h">Move into a project</p>
            {projects.length ? (
              projects.map((project) => {
                const count = projectThreads(project).length;
                return (
                  <button
                    key={project.key}
                    role="menuitem"
                    type="button"
                    style={{ '--tg': HUES[project.hue % HUES.length] } as CSSProperties}
                    onClick={() => pick(project)}
                  >
                    <span className="dotm np-dot" aria-hidden="true" />
                    <span className="np-t">
                      <span>{project.name}</span>
                      <small>{count === 1 ? '1 thread' : `${count} threads`}</small>
                    </span>
                  </button>
                );
              })
            ) : (
              <p className="np-none">No projects yet. Start one from the sidebar.</p>
            )}
          </div>,
          document.querySelector('.rp') ?? document.body,
        )}
    </>
  );
}
