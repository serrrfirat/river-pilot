import { useMemo, useState } from 'react';
import { openWebUrl, safeWebUrl } from '../../openLink';
import { reportUnscoped } from '../../report';
import type { Item, MemoryNote, PullRequest, Thread, Warp } from '../../types';
import { useTranscript } from '../../useTranscript';
import { askChief } from '../data/actions';
import {
  chiefOf,
  isWorking,
  projectThreads,
  titleOf,
  workspaceOf,
  type Project,
} from '../data/model';
import { startCaptain } from '../data/newThread';
import { prState } from '../data/prs';
import { go } from '../data/route';
import { transcripts, useApp } from '../data/store';
import { reviewOfPr, verdictWords } from '../data/verdict';
import { LiveCaptain } from '../ui/brand';
import { Icon } from '../ui/icons';
import { shortPath } from '../ui/path';
import { nameOf, useMemoryNotes } from './MemoryPage';
import { LookSheet } from './ProjectMenu';

/** The memories shown before "See all". */
const NOTES = 3;

/**
 * What a project is, beside what it does: who keeps watch over it, its open pull requests,
 * what River remembers for it, the folders it works in, and who it is shared with.
 */
export function ProjectSide({
  project,
  captain,
  prs,
}: {
  project: Project;
  captain: Thread | undefined;
  /** Its open pull requests. */
  prs: readonly PullRequest[];
}) {
  return (
    <aside className="pg-side pj-side">
      <Captain project={project} captain={captain} />
      {prs.length > 0 && <PullRequests prs={prs} />}
      {project.warp && <Memory warp={project.warp} />}
      <Folders project={project} />
      {project.warp && <Sharing project={project} />}
    </aside>
  );
}

/**
 * The thread that keeps watch over the project, River's /warp-captain: it runs the project's
 * threads, folds in their finished work and reports to you. A project without one can start
 * one here; a folder's threads need a name first, since a captain watches a named project.
 */
function Captain({ project, captain }: { project: Project; captain: Thread | undefined }) {
  const threads = projectThreads(project);
  const alerts = useApp((state) => state.alerts);
  const [started, setStarted] = useState<string>();
  const [naming, setNaming] = useState(false);
  // The captain started here shows at once, setting up, until it takes the watch.
  const starting = captain
    ? undefined
    : threads.find((thread) => thread.id === started && thread.status !== 'failed');
  const shown = captain ?? starting;
  const watched = shown
    ? shown.persistent || shown === starting
      ? threads.filter((thread) => thread.id !== shown.id).length
      : threads.filter((thread) => thread.reportsTo === shown.id).length
    : 0;
  return (
    <div className="box">
      <header>Captain</header>
      <div className="bx pj-pad">
        {shown ? (
          <>
            <div className="pj-who">
              <LiveCaptain
                thread={shown}
                hue={project.hue}
                asks={alerts[shown.id] ?? 0}
                size={22}
              />
              <b>{titleOf(shown)}</b>
              <small>
                {shown === starting
                  ? 'Setting up'
                  : isWorking(shown)
                    ? 'Working'
                    : shown.persistent
                      ? 'Keeping watch'
                      : 'Idle'}
              </small>
            </div>
            <p className="pj-say">
              {shown === starting
                ? `Getting ready to watch the ${count(watched, 'other thread')} here.`
                : shown.persistent
                  ? `Watches ${count(watched, 'thread')} here, folds in their finished work and tells you what changed.`
                  : `${count(watched, 'thread')} here report to it.`}
            </p>
            <button
              className="btn sm ring"
              type="button"
              onClick={() => go({ page: 'thread', id: shown.id })}
            >
              <Icon name="message" size={14} />
              Message the captain
            </button>
          </>
        ) : project.warp ? (
          <>
            <p className="pj-say">
              No one keeps watch over this project. A captain runs its threads, folds in their
              finished work and tells you one line per change.
            </p>
            <button
              className="btn sm ring"
              type="button"
              onClick={() => setStarted(startCaptain(project))}
            >
              <Icon name="flag" size={14} />
              Give it a captain
            </button>
          </>
        ) : (
          <>
            <p className="pj-say">
              These threads are grouped by their folder. Name the project to give it a captain that
              keeps watch over them.
            </p>
            <button className="btn sm ring" type="button" onClick={() => setNaming(true)}>
              <Icon name="pencil" size={14} />
              Name this project
            </button>
          </>
        )}
      </div>
      {naming && <LookSheet project={project} close={() => setNaming(false)} />}
    </div>
  );
}

const count = (n: number, word: string) => `${n} ${n === 1 ? word : `${word}s`}`;

function PullRequests({ prs }: { prs: readonly PullRequest[] }) {
  return (
    <div className="box">
      <header>
        Pull requests<span>{prs.length}</span>
      </header>
      <div className="bx">
        {prs.map((pr) => (
          <PrRow key={pr.id} pr={pr} />
        ))}
      </div>
    </div>
  );
}

const NO_ITEMS: Item[] = [];

function PrRow({ pr }: { pr: PullRequest }) {
  const state = prState(pr);
  const url = safeWebUrl(pr.url);
  // The reviewer reports to the thread that opened the pull request; its verdict on the commit
  // the pull request holds now says in one word whether it is fit to merge.
  const history = useTranscript(transcripts, pr.threadId, NO_ITEMS);
  const review = useMemo(() => reviewOfPr(history.items, pr), [history.items, pr]);
  const where =
    state === 'failing'
      ? 'Checks fail'
      : state === 'running'
        ? 'Checks running'
        : pr.isDraft
          ? 'Draft'
          : 'Ready';
  return (
    <button
      className="ev-row as-btn"
      type="button"
      disabled={!url}
      title={pr.title}
      onClick={() => url && void openWebUrl(url).catch(reportUnscoped)}
    >
      <span className={state === 'ready' ? 'ok-i' : 'run-i'}>
        {state === 'running' ? (
          <span className="spin sm" />
        ) : (
          <Icon name={state === 'failing' ? 'x' : 'check'} size={12} stroke={2.6} />
        )}
      </span>
      <span>
        #{pr.number} {pr.title}
      </span>
      <small>{review ? `${verdictWords(review.verdict)} · ${where}` : where}</small>
    </button>
  );
}

/** What River keeps for this project alone, as Memory files it under the project's name. */
function Memory({ warp }: { warp: Warp }) {
  const notes = useMemoryNotes(true);
  const mine = useMemo(() => projectNotes(notes.values(), warp.id), [notes, warp.id]);
  const open = (memory?: string) => go({ page: 'chief', tab: 'memory', ...(memory && { memory }) });
  return (
    <div className="box">
      <header>Memory{mine.length > 0 && <span>{mine.length}</span>}</header>
      <div className="bx">
        {mine.length ? (
          <>
            {mine.slice(0, NOTES).map((note) => (
              <button
                key={note.id}
                className="ev-row as-btn"
                type="button"
                title={note.text}
                onClick={() => open(note.id)}
              >
                <Icon name="bookmark" size={14} />
                <span>{nameOf(note)}</span>
                {note.status === 'candidate' && <small>Waiting for you</small>}
              </button>
            ))}
            {mine.length > NOTES && (
              <button className="ev-row as-btn pj-all" type="button" onClick={() => open()}>
                See all {mine.length} in Memory
              </button>
            )}
          </>
        ) : (
          <p className="pj-pad pj-say">
            Nothing kept for it yet. What its threads learn about it lands here.
          </p>
        )}
      </div>
    </div>
  );
}

/** A project's own memories in use or waiting for you, the most important first. */
export function projectNotes(notes: Iterable<MemoryNote>, warp: string): MemoryNote[] {
  return [...notes]
    .filter((note) => note.scope === `warp:${warp}` && note.status !== 'retired')
    .sort((a, b) => b.importance - a.importance || b.recordedAt.localeCompare(a.recordedAt));
}

/** The folders the project's threads work in, a worktree counted as its repository's. */
function Folders({ project }: { project: Project }) {
  const home = useApp((state) => state.home);
  const folders = useMemo(() => foldersOf(project), [project]);
  if (!folders.length) return null;
  return (
    <div className="box">
      <header>
        {folders.length === 1 ? 'Folder' : 'Folders'}
        {folders.length > 1 && <span>{folders.length}</span>}
      </header>
      <div className="bx">
        {folders.map(([path, threads]) => (
          <div key={path} className="ev-row" title={shortPath(path, home)}>
            <Icon name="folder" size={14} />
            <span>{path.split(/[\\/]/).filter(Boolean).at(-1) ?? path}</span>
            <small>{count(threads, 'thread')}</small>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Each folder the project works in with its number of threads, the busiest first. */
export function foldersOf(project: Project): [path: string, threads: number][] {
  const counts = new Map<string, number>();
  for (const thread of projectThreads(project)) {
    if (!thread.cwd) continue;
    const folder = workspaceOf(thread.cwd);
    counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/**
 * Sharing with teammates, which your Chief of Staff sets up: it asks you before a share is made
 * or widened, and nothing leaves this computer until you say yes.
 */
function Sharing({ project }: { project: Project }) {
  const chief = useApp((state) => chiefOf(state.threads));
  if (!chief) return null;
  return (
    <div className="box">
      <header>Sharing</header>
      <div className="bx pj-pad">
        <p className="pj-say">
          Teammates you share it with can follow its threads. Your Chief of Staff sets it up, and
          asks you before anything leaves this computer.
        </p>
        <button
          className="btn sm ring"
          type="button"
          onClick={() => askChief(chief, `Share the “${project.name}” project with `)}
        >
          <Icon name="share" size={14} />
          Ask the Chief to share it
        </button>
      </div>
    </div>
  );
}
