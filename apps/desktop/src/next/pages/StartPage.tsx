import { invoke } from '@tauri-apps/api/core';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { DEFAULT_CLONE_PARENT, repositoryName } from '../../CloneRepository';
import { openFileDialog } from '../../fileDialog';
import { isMac } from '../../keys';
import { act } from '../../api';
import { errorText, report, reportUnscoped } from '../../report';
import { useModelCatalog } from '../../model-catalog';
import { ModelChooser, ModelPill, type ModelChoice } from '../conversation/ModelMenu';
import { createThread, send } from '../data/actions';
import { startInCloud, thisComputer, useCloud, type Destination } from '../data/cloud';
import { connectedProviders, useMachines, useWake } from '../data/machines';
import type { Project } from '../data/model';
import { go, goBack, openSettings } from '../data/route';
import { useApp } from '../data/store';
import { setUpHost } from '../settings/HostPicker';
import { useDismiss } from '../ui/dismiss';
import { Icon } from '../ui/icons';
import { shortPath } from '../ui/path';
import { openImport } from './ImportSheet';
import { NewMachineSheet } from './NewMachineSheet';

/** Where the project lives once it is chosen: a folder here, or one a clone made. */
interface Chosen {
  path: string;
  name: string;
  /** How it came: picked here, or cloned from the repository the user named. */
  from: 'folder' | 'clone';
}

/**
 * Start a project: a folder on this computer, or a repository cloned into one, and what its
 * first thread should do. Starting makes that thread in the folder and opens it; the project
 * shows in the sidebar from then on. Nothing is made until Start.
 */
export function StartPage({ projects }: { projects: readonly Project[] }) {
  const config = useApp((state) => state.config);
  const home = useApp((state) => state.home);
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const [ask, setAsk] = useState('');
  // The first thread's model: the default for new threads until the user picks another.
  const [picked, setPicked] = useState<ModelChoice | null>(null);
  const runOn: ModelChoice = picked ?? {
    model: config.defaultModel,
    effort: config.defaultEffort,
    contextWindow: null,
  };
  /** The machine started from here, to follow until it is ready. */
  const [made, setMade] = useState<string>();
  const cloud = useCloud(made);
  const [inCloud, setInCloud] = useState(false);
  const [making, setMaking] = useState(false);
  const canMake = useMachines((status) => connectedProviders(status).length > 0);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState('');
  // The cloud can go away while the page is open; Start says so rather than run it here.
  const there = inCloud ? cloud : undefined;
  const lost = inCloud && !cloud;
  // Its models are on it, so a sleeping machine wakes once it is picked.
  useWake(there?.id);
  const start = () => {
    if (!chosen || starting || lost || there?.blocked) return;
    if (there) {
      setStarting(true);
      setProblem('');
      startInCloud(
        { cwd: chosen.path, model: runOn.model, effort: runOn.effort },
        ask.trim(),
        there.id,
        runOn.contextWindow,
      ).then(
        (id) => {
          if (shown.current) go({ page: 'thread', id }, { replace: true });
        },
        (error: unknown) => {
          if (!shown.current) return reportUnscoped(error);
          setStarting(false);
          setProblem(errorText(error));
        },
      );
      return;
    }
    const { id, created } = createThread({
      cwd: chosen.path,
      model: runOn.model,
      effort: runOn.effort,
    });
    // A window the model doesn't start with is set once the thread exists.
    if (runOn.contextWindow !== null)
      void created
        .then(() => act({ action: 'set_model', id, ...runOn }))
        .catch((error: unknown) => report(error, id));
    const text = ask.trim();
    // A first message that fails goes to the new thread's agent, like any other send.
    if (text) void send({ id }, text).catch((error: unknown) => report(error, id));
    go({ page: 'thread', id }, { replace: true });
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && chosen) {
      event.preventDefault();
      start();
    }
  };
  return (
    <div className="sp" onKeyDown={onKey}>
      <div className="st-col">
        <div className="st-scroll">
          <h1 className="sp-h">Start a project</h1>
          <p className="st-lede">
            Pick a folder on this computer, or clone a repository. Its first thread starts there.
          </p>
          <p className="sp-also">
            <Icon name="history" size={15} />
            Worked in Claude Code or Codex on this computer?{' '}
            <button className="link" type="button" onClick={openImport}>
              Bring those sessions over
            </button>
          </p>
          <ol className="course">
            <li className={`wp ${chosen ? 'is-done' : 'is-active'}`}>
              <span className="node">
                {chosen ? <Icon name="check" size={13} stroke={2.6} /> : '1'}
              </span>
              <div>
                <div className="wp-head">
                  <span className="wp-label">Project</span>
                  <span className="wp-value">
                    {chosen && (
                      <span className="t">
                        <strong>{chosen.name}</strong> <span>· {shortPath(chosen.path, home)}</span>
                      </span>
                    )}
                  </span>
                  {chosen && (
                    <button className="link" type="button" onClick={() => setChosen(null)}>
                      Change
                    </button>
                  )}
                </div>
                {chosen ? (
                  chosen.from === 'clone' && <div className="wp-sub">Cloned just now</div>
                ) : (
                  <div className="wp-body">
                    <ProjectPicker projects={projects} onChoose={setChosen} />
                  </div>
                )}
              </div>
            </li>
            <li className={`wp ${chosen ? 'is-active' : 'is-todo'}`}>
              <span className="node">2</span>
              <div>
                <div className="wp-head">
                  <span className="wp-label">First thread</span>
                  {chosen && (
                    <RunsOn
                      value={runOn}
                      onChoose={setPicked}
                      cloud={cloud}
                      canMake={canMake}
                      inCloud={inCloud}
                      onPlace={(next) => {
                        setProblem('');
                        if (next && !cloud) setMaking(true);
                        else setInCloud(next);
                      }}
                    />
                  )}
                  {!chosen && (
                    <span className="wp-value">
                      <span className="muted">After the project</span>
                    </span>
                  )}
                </div>
                {chosen && (
                  <div className="wp-body">
                    <textarea
                      className="sp-ask"
                      rows={3}
                      value={ask}
                      autoFocus
                      aria-label="What the first thread should do"
                      placeholder="What should it do first? Leave this empty to say it in the thread."
                      onChange={(event) => setAsk(event.target.value)}
                    />
                    {problem && (
                      <p className="sp-problem" role="alert">
                        {problem}
                      </p>
                    )}
                    {there && !there.blocked && <CloudModels cloud={there} model={runOn.model} />}
                    {!runOn.model && (
                      <p className="hint">
                        No model is chosen for new threads yet.{' '}
                        <button
                          className="link"
                          type="button"
                          onClick={() => openSettings('models')}
                        >
                          Choose one in Settings
                        </button>
                      </p>
                    )}
                  </div>
                )}
              </div>
            </li>
          </ol>
        </div>
        <div className="st-actions">
          <button className="btn ghost" type="button" onClick={goBack}>
            Cancel
          </button>
          <span className="st-note">
            {there && starting
              ? `Sending the project’s work to ${there.name}…`
              : lost
                ? 'The cloud machine didn’t start. Computers and phones in Settings says why.'
                : there?.starting
                  ? `Setting up ${there.name}: ${there.starting}.`
                  : there?.blocked
                    ? `${there.blocked}.`
                    : there
                      ? `Runs on ${there.name}, with this folder’s unfinished work.`
                      : chosen
                        ? 'Start makes the thread and opens it.'
                        : 'Pick a folder, or clone a repository.'}
          </span>
          <button
            className="btn lg pri"
            type="button"
            disabled={!chosen || starting || lost || !!there?.blocked}
            aria-busy={starting}
            onClick={start}
          >
            {starting && <span className="spin sm" />}
            {starting ? 'Starting…' : 'Start'} <kbd>{isMac() ? '⌘↵' : 'Ctrl ↵'}</kbd>
          </button>
        </div>
      </div>
      {making && (
        <NewMachineSheet
          onStarted={(name) => {
            setMade(name);
            setInCloud(true);
          }}
          close={() => setMaking(false)}
        />
      )}
    </div>
  );
}

/** Says when the computer a thread is about to start on has no way to run its model. */
function CloudModels({ cloud, model }: { cloud: Destination; model: string }) {
  const config = useApp((state) => state.config);
  const catalog = useModelCatalog(config, cloud.id);
  const list = 'list' in catalog ? catalog.list : undefined;
  if (!list || list.errors.length || list.models.some((each) => each.id === model)) return null;
  return (
    <p className="hint">
      {list.models.length
        ? `${cloud.name} doesn’t have this model. Pick another above, or `
        : `${cloud.name} has no models yet, so nothing can run there. `}
      <button className="link" type="button" onClick={() => setUpHost('models', cloud.id)}>
        {list.models.length ? 'set it up in Settings' : 'Set them up in Settings'}
      </button>
    </p>
  );
}

type Source = 'folder' | 'repository';

/**
 * Where the project is: a folder on this computer, or a repository to clone. Each has its own
 * picker, and what was typed in one stays while the other is open.
 */
function ProjectPicker({
  projects,
  onChoose,
}: {
  projects: readonly Project[];
  onChoose(chosen: Chosen): void;
}) {
  const [source, setSource] = useState<Source>('folder');
  const tabs: [Source, string, 'folder' | 'repo'][] = [
    ['folder', 'A folder here', 'folder'],
    ['repository', 'Clone a repository', 'repo'],
  ];
  return (
    <>
      <div className="seg sp-from" role="tablist" aria-label="Where the project is">
        {tabs.map(([key, label, icon]) => (
          <button
            key={key}
            className={source === key ? 'is-on' : ''}
            type="button"
            role="tab"
            aria-selected={source === key}
            onClick={() => setSource(key)}
          >
            <Icon name={icon} size={14} />
            {label}
          </button>
        ))}
      </div>
      <div hidden={source !== 'folder'}>
        <FolderPicker projects={projects} onChoose={onChoose} active={source === 'folder'} />
      </div>
      <div hidden={source !== 'repository'}>
        <RepositoryPicker onChoose={onChoose} active={source === 'repository'} />
      </div>
    </>
  );
}

/** Clones a repository into `parent` (~/Projects when null), then chooses the folder Git made. */
function useClone(onChoose: (chosen: Chosen) => void) {
  const [cloning, setCloning] = useState(false);
  const [problem, setProblem] = useState('');
  const clone = async (repository: string, name: string, parent: string | null) => {
    if (cloning) return;
    setCloning(true);
    setProblem('');
    try {
      const path = await invoke<string | null>('clone_repository', { repository, parent });
      if (!path) throw new Error('Git finished without a folder.');
      onChoose({ path, name, from: 'clone' });
    } catch (error) {
      // The form the user is filling in says what went wrong, in Git's own words.
      setProblem(error instanceof Error ? error.message : String(error));
      setCloning(false);
    }
  };
  return { clone, cloning, problem, setProblem };
}

/**
 * A repository to clone: a Git URL, an SSH address or GitHub's `owner/name`, into ~/Projects
 * or a folder the user picks. Git signs in as it does in the user's own terminal.
 */
function RepositoryPicker({
  onChoose,
  active,
}: {
  onChoose(chosen: Chosen): void;
  /** Shown: its field takes focus. */
  active: boolean;
}) {
  const home = useApp((state) => state.home);
  const [text, setText] = useState('');
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (active) field.current?.focus();
  }, [active]);
  const [parent, setParent] = useState<string | null>(null);
  const { clone, cloning, problem, setProblem } = useClone(onChoose);
  const name = repositoryName(text);
  const where = parent ? shortPath(parent, home) : DEFAULT_CLONE_PARENT;
  const move = () => {
    void openFileDialog({ directory: true, multiple: false, title: 'Clone into this folder' })
      .then((path) => {
        if (typeof path === 'string') setParent(path);
      })
      .catch(reportUnscoped);
  };
  return (
    <form
      className="sp-clone"
      onSubmit={(event) => {
        event.preventDefault();
        if (name) void clone(text.trim(), name, parent);
      }}
    >
      <label className="search">
        <Icon name="repo" size={16} />
        <input
          ref={field}
          value={text}
          disabled={cloning}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          aria-label="Repository to clone"
          placeholder="https://github.com/owner/name, a Git URL, or owner/name"
          onChange={(event) => {
            setText(event.target.value);
            setProblem('');
          }}
        />
      </label>
      <p className="sp-into">
        {text.trim() && !name ? (
          'That isn’t a repository address yet. Paste its URL, or type owner/name for GitHub.'
        ) : (
          <>
            Into <b>{`${where}/${name ?? 'its name'}`}</b>, with your own Git sign-in.{' '}
            <button className="link" type="button" disabled={cloning} onClick={move}>
              Change folder…
            </button>
          </>
        )}
      </p>
      {problem && (
        <p className="sp-problem" role="alert">
          {problem}
        </p>
      )}
      <div className="foot">
        <button
          className="btn sm pri"
          type="submit"
          disabled={!name || cloning}
          aria-busy={cloning}
        >
          {cloning && <span className="spin sm" />}
          {cloning ? 'Cloning…' : 'Clone'}
        </button>
      </div>
    </form>
  );
}

/**
 * The folder a project lives in: one the user's threads already work in, or one chosen on disk.
 * A pasted Git URL or `owner/name` offers the clone here too.
 */
function FolderPicker({
  projects,
  onChoose,
  active,
}: {
  projects: readonly Project[];
  onChoose(chosen: Chosen): void;
  /** Shown: its field takes focus when it comes back. */
  active: boolean;
}) {
  const home = useApp((state) => state.home);
  const [query, setQuery] = useState('');
  const { clone: cloneTo, cloning, problem, setProblem } = useClone(onChoose);
  const field = useRef<HTMLInputElement>(null);
  const folders = useMemo(() => startFolders(projects, query), [projects, query]);
  const repository = repositoryToClone(query, folders.length > 0);
  const clone = () => {
    if (repository) void cloneTo(query.trim(), repository, null);
  };
  useEffect(() => {
    if (active) field.current?.focus();
  }, [active]);
  const pick = () => {
    setProblem('');
    void openFileDialog({ directory: true, multiple: false, title: 'Choose the project folder' })
      .then((path) => {
        if (typeof path === 'string') onChoose({ path, name: baseName(path), from: 'folder' });
      })
      .catch(reportUnscoped);
  };

  return (
    <>
      <label className="search">
        <Icon name="search" size={16} />
        <input
          ref={field}
          value={query}
          autoFocus
          disabled={cloning}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          aria-label="Find a folder, or paste a repository to clone"
          placeholder="Find a folder, or paste a Git URL or owner/name"
          onChange={(event) => {
            setQuery(event.target.value);
            setProblem('');
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.metaKey || event.ctrlKey) return;
            event.preventDefault();
            if (repository) clone();
            else if (folders.length === 1) onChoose({ ...folders[0], from: 'folder' });
          }}
        />
      </label>
      {repository ? (
        <div className="box picker">
          <header>Clone this repository</header>
          <div className="bx">
            <button
              className="row is-hot"
              type="button"
              disabled={cloning}
              aria-busy={cloning}
              onClick={clone}
            >
              <span className="tile">
                {cloning ? <span className="spin sm" /> : <Icon name="globe" size={15} />}
              </span>
              <div>
                <span className="repo-name">
                  <b>
                    {query
                      .trim()
                      .replace(/^https?:\/\//, '')
                      .replace(/\.git$/, '')}
                  </b>
                </span>
                <small>
                  {cloning
                    ? `Cloning into ${DEFAULT_CLONE_PARENT}/${repository}…`
                    : `Into ${DEFAULT_CLONE_PARENT}/${repository}, with your own Git sign-in`}
                </small>
              </div>
            </button>
          </div>
        </div>
      ) : (
        <div className="box picker">
          <header>
            Folders your threads work in
            <span>{folders.length ? 'Start another thread in one' : ''}</span>
          </header>
          <div className="bx">
            {folders.length ? (
              folders.slice(0, 6).map((folder) => (
                <button
                  key={folder.path}
                  className="row"
                  type="button"
                  onClick={() => onChoose({ ...folder, from: 'folder' })}
                >
                  <span className="tile">
                    <Icon name="folder" size={15} />
                  </span>
                  <div>
                    <span className="repo-name">
                      <b>{folder.name}</b>
                    </span>
                    <small>{shortPath(folder.path, home)}</small>
                  </div>
                </button>
              ))
            ) : (
              <p className="none">
                {query.trim()
                  ? `No folder matches “${query.trim()}”. Paste its Git URL, or choose a folder.`
                  : 'None yet. Choose a folder, or paste a repository to clone.'}
              </p>
            )}
          </div>
        </div>
      )}
      {problem && (
        <p className="sp-problem" role="alert">
          {problem}
        </p>
      )}
      <div className="foot">
        <button className="btn sm ring" type="button" disabled={cloning} onClick={pick}>
          <Icon name="folder" size={14} />
          Choose a folder…
        </button>
      </div>
    </>
  );
}

/** The folders the user's threads work in, once each, that match what was typed. */
export function startFolders(
  projects: readonly Pick<Project, 'cwd' | 'name'>[],
  query: string,
): { path: string; name: string }[] {
  const seen = new Map<string, string>();
  for (const project of projects)
    if (project.cwd && !seen.has(project.cwd)) seen.set(project.cwd, project.name);
  const wanted = query.trim().toLowerCase();
  return [...seen]
    .map(([path, name]) => ({ path, name }))
    .filter(({ path, name }) => !wanted || `${name} ${path}`.toLowerCase().includes(wanted));
}

/**
 * The name of the repository to clone when what was typed names one, else undefined. A URL,
 * an SSH address or `host.com/owner/name` always does. A bare `owner/name` does only when no folder matches it,
 * so typing part of a path (`Code/river`) still finds the folder.
 */
export function repositoryToClone(text: string, foldersMatch: boolean): string | undefined {
  const value = text.trim();
  const address =
    /^(https?|ssh|git):\/\//i.test(value) ||
    /^[^/\s:]+@[^/\s:]+:\S+/.test(value) ||
    /^[\w-]+(\.[\w-]+)+\/[\w.-]+\/[\w.-]+/.test(value);
  const shorthand = /^[\w.-]+\/[\w.-]+$/.test(value) && !foldersMatch;
  return address || shorthand ? repositoryName(value) : undefined;
}

const baseName = (path: string) =>
  path
    .replace(/[/\\]+$/, '')
    .split(/[/\\]/)
    .pop() || path;

/**
 * Where the first thread runs, once Settings names a cloud, and on what model: that computer's
 * own models, since they are signed in there.
 */
function RunsOn({
  value,
  onChoose,
  cloud,
  canMake,
  inCloud,
  onPlace,
}: {
  value: ModelChoice;
  onChoose(choice: ModelChoice): void;
  cloud: Destination | undefined;
  /** With no cloud chosen, one can be started: Cloud offers it. */
  canMake: boolean;
  inCloud: boolean;
  onPlace(inCloud: boolean): void;
}) {
  const host = (inCloud && cloud?.id) || undefined;
  const here = thisComputer();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  useDismiss(wrap, open, () => setOpen(false));
  return (
    <div className="sp-run" ref={wrap}>
      <span>Runs on</span>
      {(cloud || canMake) && (
        <div className="seg sm" role="radiogroup" aria-label="Where it runs">
          {[false, true].map((there) => (
            <button
              key={String(there)}
              className={inCloud === there ? 'is-on' : ''}
              type="button"
              role="radio"
              aria-checked={inCloud === there}
              disabled={there && !!cloud?.blocked && !cloud.starting && !inCloud}
              title={
                there
                  ? cloud
                    ? (cloud.blocked ?? `On ${cloud.name}`)
                    : 'Start a cloud machine to run it on'
                  : undefined
              }
              onClick={() => onPlace(there)}
            >
              <Icon name={there ? 'cloud' : 'laptop'} size={13} />
              {there ? 'Cloud' : here.replace('this', 'This')}
            </button>
          ))}
        </div>
      )}
      <ModelPill host={host} value={value} open={open} onClick={() => setOpen(!open)} />
      {open && (
        <ModelChooser
          label="Model for the first thread"
          host={host}
          value={value}
          onChoose={(choice, done) => {
            onChoose(choice);
            if (done) setOpen(false);
          }}
          footer="Only this thread. New threads still start on the default from Settings."
        />
      )}
    </div>
  );
}
