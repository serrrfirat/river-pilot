import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ActionMenu, type MenuPlace } from './ActionMenu';
import { folderNameProblem } from './artifactPlaces';
import { useDismiss } from './hooks';

/** A folder outline in a 20×20 box, as `ActionMenu` icons take them. */
export const FOLDER_ICON =
  'M3 6.5V15a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8a1 1 0 0 0-1-1h-6L8.5 5H4a1 1 0 0 0-1 1.5Z';
const NEW_FOLDER_ICON = `${FOLDER_ICON} M10 9.5v4M8 11.5h4`;
const OUT_OF_FOLDER_ICON = `${FOLDER_ICON} M8 11.5h4`;

/**
 * The folders an artifact can move to: each folder the library has, the one it is in marked,
 * then a new folder, and out of its folder when it is in one.
 */
export function FolderMenu({
  at,
  folders,
  current,
  choose,
  create,
  close,
}: {
  at: MenuPlace;
  folders: readonly string[];
  /** The folder every artifact being moved is in: '' for none, undefined when they differ. */
  current: string | undefined;
  choose(folder: string): void;
  create(): void;
  close(): void;
}) {
  return (
    <ActionMenu
      at={at}
      label="Move to folder"
      className="artifact-folder-menu"
      close={close}
      actions={[
        ...folders.map((folder) => ({
          label: folder,
          icon: FOLDER_ICON,
          current: folder === current,
          run: () => {
            if (folder !== current) choose(folder);
          },
        })),
        { label: 'New folder…', icon: NEW_FOLDER_ICON, separator: folders.length > 0, run: create },
        ...(current !== ''
          ? [{ label: 'Remove from folder', icon: OUT_OF_FOLDER_ICON, run: () => choose('') }]
          : []),
      ]}
    />
  );
}

/**
 * Names a new folder for the artifacts being moved, beside the control that asked. Enter
 * moves them; Escape, Cancel or a click elsewhere leaves everything where it was.
 */
export function FolderPrompt({
  at,
  count,
  submit,
  close,
}: {
  at: MenuPlace;
  /** How many artifacts move. */
  count: number;
  submit(folder: string): void;
  close(): void;
}) {
  const box = useRef<HTMLFormElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  const [name, setName] = useState('');
  const problem = folderNameProblem(name);
  useDismiss(true, box, close);
  useLayoutEffect(() => {
    const element = box.current!;
    const from = at.from;
    const place = () => {
      const { width, height } = element.getBoundingClientRect();
      const edge = 8;
      const left = at.end ? at.x - width : at.x;
      element.style.left = `${Math.max(edge, Math.min(left, window.innerWidth - width - edge))}px`;
      const below = at.y + height <= window.innerHeight - edge;
      const top = below ? at.y : from.getBoundingClientRect().top - height - 4;
      element.style.top = `${Math.max(edge, top)}px`;
    };
    place();
    input.current!.focus({ preventScroll: true });
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('resize', place);
      // Focus goes back to the control that asked, unless the user moved it elsewhere.
      const active = document.activeElement;
      if ((!active || active === document.body || element.contains(active)) && from.isConnected) {
        (from as HTMLElement).focus?.({ preventScroll: true });
      }
    };
  }, [at]);
  const moves = count === 1 ? 'Move' : `Move ${count}`;
  return createPortal(
    <form
      ref={box}
      className="artifact-folder-prompt"
      role="dialog"
      aria-label="New folder"
      onSubmit={(event) => {
        event.preventDefault();
        if (problem || !name.trim()) return;
        submit(name.trim());
        close();
      }}
    >
      <label htmlFor={`${id}-name`}>New folder</label>
      <input
        ref={input}
        id={`${id}-name`}
        type="text"
        value={name}
        placeholder="Folder name"
        autoComplete="off"
        spellCheck={false}
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? `${id}-problem` : undefined}
        onChange={(event) => setName(event.target.value)}
      />
      {problem && (
        <p id={`${id}-problem`} className="artifact-folder-problem" role="alert">
          {problem}
        </p>
      )}
      <div className="artifact-folder-prompt-actions">
        <button type="button" onClick={close}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={!!problem || !name.trim()}>
          {moves}
        </button>
      </div>
    </form>,
    at.from.closest('dialog[open]') ?? document.body,
  );
}
