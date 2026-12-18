import { useRef, useState, type ReactNode } from 'react';
import { openFileDialog } from './fileDialog';
import { act } from './api';
import { CloneRepository } from './CloneRepository';

export function WorkingFolder({
  current,
  chosen = current,
  firstRun = false,
  after,
}: {
  /** In setup: what follows the picker on its row, the way on. */
  after?: ReactNode;
  /** The saved folder, or in setup where its picker starts. */
  current: string;
  /** In setup: the folder saved so far, shown once there is one. */
  chosen?: string;
  firstRun?: boolean;
}) {
  const attachedHost = '';
  const [path, setPath] = useState(current);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [cloning, setCloning] = useState(false);
  // While Git runs the field stays open: closing it would drop the clone's result.
  const [cloneBusy, setCloneBusy] = useState(false);
  const saved = useRef(firstRun ? '' : current);
  const pending = useRef(false);
  const save = async (value = path) => {
    value = value.trim();
    if (pending.current || value === saved.current) return;
    pending.current = true;
    setSaving(true);
    setError('');
    try {
      await act({ action: 'set_config', patch: { defaultWorkspace: value } });
      saved.current = value;
    } catch (error) {
      setError(String(error));
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };
  const field = (
    <label data-search="defaultWorkspace">
      <span>Default working folder</span>
      <input
        aria-label="Default working folder"
        value={path}
        placeholder="/path/to/your/project"
        required
        disabled={saving}
        onChange={(event) => setPath(event.target.value)}
        onBlur={() => {
          if (!firstRun) void save();
        }}
      />
    </label>
  );
  const picker = (
    <button
      type="button"
      disabled={saving || cloneBusy || Boolean(attachedHost)}
      title={
        attachedHost
          ? `Type a path on ${attachedHost}; this picker browses this computer`
          : undefined
      }
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        setError('');
        void openFileDialog({ directory: true, multiple: false, defaultPath: path || undefined })
          .then((selected) => {
            if (typeof selected === 'string') setPath(selected);
            // A folder picked in the dialog is the choice. Settings also saves the path as typed.
            if (typeof selected === 'string' || !firstRun)
              void save(typeof selected === 'string' ? selected : path);
          })
          .catch((error: unknown) => setError(String(error)));
      }}
    >
      {!firstRun ? 'Choose folder…' : chosen ? 'Choose another folder…' : 'Open a project folder…'}
    </button>
  );
  // The other way to a working folder: a remote repository, cloned to this computer.
  const cloneToggle = (
    <button
      type="button"
      disabled={saving || cloneBusy}
      aria-expanded={cloning}
      aria-controls={cloning ? 'clone-repository' : undefined}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        setError('');
        setCloning((open) => !open);
      }}
    >
      {firstRun ? 'Clone a repository…' : 'Clone repository…'}
    </button>
  );
  const clone = cloning && (
    <div id="clone-repository">
      <CloneRepository
        close={() => setCloning(false)}
        busy={setCloneBusy}
        cloned={(folder) => {
          setCloneBusy(false);
          setCloning(false);
          setPath(folder);
          void save(folder);
        }}
      />
    </div>
  );
  return (
    <form
      className="working-folder"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {firstRun ? (
        <>
          {chosen && (
            <p className="chosen-folder" role="status">
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                <path d="M2 4.5h4l1.5 1.5H14v6.5H2z" />
              </svg>
              <span>{chosen}</span>
            </p>
          )}
          <div className="row">
            {picker}
            {cloneToggle}
            {after}
          </div>
          {clone}
        </>
      ) : (
        <>
          <p>
            New threads start here. Threads added to a warp share its workspace. Existing threads
            stay where they are.
          </p>
          {field}
          <div className="row">
            {picker}
            {cloneToggle}
            {saving && <span role="status">Saving…</span>}
          </div>
          {clone}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
