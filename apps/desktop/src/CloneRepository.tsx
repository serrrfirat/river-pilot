import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { openFileDialog } from './fileDialog';

/** Where a clone goes when no other folder is chosen; the host's own default. */
export const DEFAULT_CLONE_PARENT = '~/Projects';

/**
 * The folder name a repository, as typed, is cloned into: the last part of its
 * URL or of GitHub's `owner/name`, without `.git`. The host reads the same input
 * the same way (`clone_repo::parse`), and has the last word; this only shows
 * where it will land before anything is asked of it.
 */
export function repositoryName(input: string): string | undefined {
  const value = input.trim().replace(/\/+$/, '');
  if (!value || value.startsWith('-') || /\s/.test(value)) return undefined;
  const hasScheme = /^(https?|ssh|git|file):\/\//i.test(value) || /^[^/:]+@[^/:]+:.+/.test(value);
  if (!hasScheme) {
    const parts = value.split('/');
    const shorthand = parts.length === 2;
    const hosted = parts.length >= 3 && parts[0].includes('.');
    if (!shorthand && !hosted) return undefined;
  }
  const last = value.split(/[/:]/).pop() ?? '';
  const name = last.replace(/\.git$/, '');
  return /^[A-Za-z0-9._-]+$/.test(name) && name !== '.' && name !== '..' ? name : undefined;
}

/**
 * Clones a repository to work in, as the other way to a working folder beside
 * choosing one on disk. Git signs in as it does in the user's terminal. The
 * folder it lands in is shown as the URL is typed, can be moved before the clone
 * starts, and is handed on (`cloned`) once Git is done.
 */
export function CloneRepository({
  cloned,
  close,
  busy,
}: {
  cloned(path: string): void;
  close(): void;
  /** Told when Git starts and stops, so what holds the field keeps it open meanwhile. */
  busy?(cloning: boolean): void;
}) {
  const [repository, setRepository] = useState('');
  const [parent, setParent] = useState('');
  const [cloning, setCloning] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(true);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    active.current = true;
    field.current?.focus();
    return () => {
      active.current = false;
    };
  }, []);
  const name = repositoryName(repository);
  const into = parent || DEFAULT_CLONE_PARENT;

  const start = async () => {
    if (cloning) return;
    if (!name) {
      setError('Enter a repository URL, or owner/name for a GitHub repository.');
      field.current?.focus();
      return;
    }
    setError('');
    setCloning(true);
    busy?.(true);
    try {
      const path = await invoke<string>('clone_repository', {
        repository: repository.trim(),
        parent: parent || null,
      });
      if (active.current) cloned(path);
    } catch (failure) {
      if (active.current) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (active.current) {
        setCloning(false);
        busy?.(false);
      }
    }
  };

  const choose = () => {
    setError('');
    void openFileDialog({
      directory: true,
      multiple: false,
      defaultPath: parent || undefined,
      title: 'Clone into',
    })
      .then((selected) => {
        if (active.current && typeof selected === 'string') setParent(selected);
      })
      .catch((failure: unknown) => {
        if (active.current) setError(String(failure));
      });
  };

  return (
    <div
      className="clone-repository"
      role="group"
      aria-label="Clone a repository"
      aria-busy={cloning}
    >
      <label htmlFor="clone-repository-url">Repository</label>
      <div className="row">
        <input
          id="clone-repository-url"
          ref={field}
          value={repository}
          placeholder="owner/name or https://github.com/owner/name"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          disabled={cloning}
          aria-invalid={error ? true : undefined}
          aria-describedby="clone-repository-into"
          onChange={(event) => {
            setRepository(event.target.value);
            if (error) setError('');
          }}
          onKeyDown={(event) => {
            // Inside the folder's form: Enter clones, Escape puts the field away.
            if (event.key === 'Enter') {
              event.preventDefault();
              void start();
            } else if (event.key === 'Escape' && !cloning) {
              event.preventDefault();
              event.stopPropagation();
              close();
            }
          }}
        />
        <button
          type="button"
          className="clone-repository-go"
          disabled={cloning || !repository.trim()}
          onClick={() => void start()}
        >
          {cloning && <span className="clone-repository-spinner" aria-hidden="true" />}
          {cloning ? 'Cloning…' : 'Clone'}
        </button>
      </div>
      {error ? (
        <p className="clone-repository-error" role="alert">
          {error}
        </p>
      ) : (
        <p
          id="clone-repository-into"
          className="clone-repository-into"
          role={cloning ? 'status' : undefined}
        >
          {cloning ? (
            <>
              Cloning into <span className="clone-repository-path">{`${into}/${name}`}</span>. Large
              repositories take a minute.
            </>
          ) : (
            <>
              Clones into{' '}
              <span className="clone-repository-path">{name ? `${into}/${name}` : `${into}/`}</span>
              <button type="button" className="link" disabled={cloning} onClick={choose}>
                Change
              </button>
            </>
          )}
        </p>
      )}
      <p className="clone-repository-hint">Git signs in the way it does in your terminal.</p>
    </div>
  );
}
