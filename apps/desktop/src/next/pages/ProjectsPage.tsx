import { useMemo } from 'react';
import type { HumanNeed } from '../../NeedsYou';
import { openWebUrl, safeWebUrl } from '../../openLink';
import { reportUnscoped } from '../../report';
import type { PullRequest, Thread } from '../../types';
import { useTranscript } from '../../useTranscript';
import { createThread } from '../data/actions';
import { isWorking, leadOf, projectThreads, shapeOf, titleOf, type Project } from '../data/model';
import { prState, usePrIndex } from '../data/prs';
import { go } from '../data/route';
import { transcripts, useApp } from '../data/store';
import { Head } from '../ui/Head';
import { Icon } from '../ui/icons';
import { Shape } from '../ui/Shape';
import { dayLabel, timeOf } from '../ui/time';

const NO_ITEMS: never[] = [];

/** The user's home folder as `~`, so paths read as they do in a terminal. */
export function shortPath(path: string, home: string): string {
  if (home && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`;
  return path;
}

function waitsOn(project: Project, needs: readonly HumanNeed[]): number {
  const ids = new Set(projectThreads(project).map((thread) => thread.id));
  return needs.filter((need) => !need.dismissed && ids.has(need.threadId)).length;
}

function prsOf(project: Project, prs: readonly PullRequest[] | undefined): PullRequest[] {
  if (!prs) return [];
  const ids = new Set(projectThreads(project).map((thread) => thread.id));
  return prs.filter((pr) => ids.has(pr.threadId) && !pr.mergedAt && pr.state !== 'CLOSED');
}

function PrPill({ pr }: { pr: PullRequest }) {
  const state = prState(pr);
  return (
    <span className={`chip pr${state === 'ready' ? ' is-ok' : ''}`} title={pr.title}>
      {state === 'running' ? (
        <span className="spin sm" />
      ) : (
        <Icon name={state === 'failing' ? 'x' : 'check'} size={12} stroke={2.2} />
      )}
      #{pr.number}
    </span>
  );
}

function LeadChip({ project }: { project: Project }) {
  const lead = leadOf(project);
  if (!lead)
    return (
      <span className="lead is-none">
        No lead<small>Nothing running</small>
      </span>
    );
  return lead.workers ? (
    <span className="lead">
      <Icon name="flag" size={13} />
      Captain<small>{lead.workers === 1 ? '1 worker' : `${lead.workers} workers`}</small>
    </span>
  ) : (
    <span className="lead">
      <Icon name="user" size={13} />
      One worker<small>{titleOf(lead.thread)}</small>
    </span>
  );
}

/** What a project is doing now, in a line: its lead's state. */
function latest(project: Project): { line: string; when: string } {
  const threads = projectThreads(project);
  const working = threads.filter(isWorking).length;
  const last = threads
    .map((thread) => thread.lastUsedAt ?? '')
    .sort()
    .at(-1);
  const when = last ? `${dayLabel(last)} ${timeOf(last)}` : '';
  if (working)
    return { line: working === 1 ? 'One thread working' : `${working} threads working`, when };
  if (!threads.length) return { line: 'Nothing open', when };
  return {
    line: threads.length === 1 ? 'One thread, idle' : `${threads.length} threads, idle`,
    when,
  };
}

/** Every project, one row each: its lead, what it is doing, its pull requests, and what waits. */
export function ProjectsPage({
  projects,
  needs,
}: {
  projects: readonly Project[];
  needs: readonly HumanNeed[];
}) {
  const index = usePrIndex();
  const home = useApp((state) => state.home);
  const working = projects.reduce(
    (total, project) => total + projectThreads(project).filter(isWorking).length,
    0,
  );
  return (
    <>
      <Head
        title="Projects"
        meta={`${projects.length === 1 ? '1 project' : `${projects.length} projects`} · ${working === 1 ? '1 thread' : `${working} threads`} working`}
        side={
          <button
            className="btn sm ring"
            type="button"
            onClick={() => {
              const { id, created } = createThread({});
              created.catch(() => {});
              go({ page: 'thread', id });
            }}
          >
            <Icon name="plus" size={14} stroke={2} />
            New thread
          </button>
        }
      />
      <div className="th-body">
        <div className="pj-col">
          <div className="box">
            <header>
              One row per project<span>What its lead is doing</span>
            </header>
            <div className="bx pj-list">
              <div className="pj pj-h" aria-hidden="true">
                <span>Project</span>
                <span>Lead</span>
                <span>Latest</span>
                <span>Pull requests</span>
                <span />
              </div>
              {projects.map((project) => {
                const waits = waitsOn(project, needs);
                const prs = prsOf(project, index?.prs);
                const now = latest(project);
                return (
                  <button
                    key={project.key}
                    className="pj"
                    type="button"
                    onClick={() => go({ page: 'project', key: project.key })}
                  >
                    <span className="pj-name">
                      <b>{project.name}</b>
                      <small className="mono">{shortPath(project.cwd, home)}</small>
                    </span>
                    <LeadChip project={project} />
                    <span className="pj-up">
                      <span>{now.line}</span>
                      {now.when && <small>{now.when}</small>}
                    </span>
                    <span className="pj-prs">
                      {prs.length ? (
                        prs.slice(0, 4).map((pr) => <PrPill key={pr.id} pr={pr} />)
                      ) : (
                        <small>No PRs</small>
                      )}
                    </span>
                    <span className="pj-flag">
                      {waits ? <span className="badge warn">Needs you</span> : null}
                    </span>
                  </button>
                );
              })}
              {!projects.length && (
                <p className="ev-text pj-none">
                  No projects yet. Start one, or ask your Chief of Staff for something.
                </p>
              )}
            </div>
          </div>
          <p className="sugg-note">
            Each project has one lead: a captain once it runs other threads, otherwise its one
            worker. Every open thread sits under its project in the sidebar.
          </p>
        </div>
      </div>
    </>
  );
}

/** One project: its lead's updates, its pull requests and its open threads. */
export function ProjectPage({
  project,
  needs,
}: {
  project: Project | undefined;
  needs: readonly HumanNeed[];
  projects: readonly Project[];
}) {
  const index = usePrIndex();
  const home = useApp((state) => state.home);
  const alerts = useApp((state) => state.alerts);
  if (!project)
    return (
      <>
        <Head title="Project" />
        <div className="th-body">
          <div className="empty-state">
            <b>This project is gone</b>
            <p>Its threads were closed or moved.</p>
            <button className="btn ring" type="button" onClick={() => go({ page: 'projects' })}>
              Open Projects
            </button>
          </div>
        </div>
      </>
    );
  const lead = leadOf(project);
  const waits = waitsOn(project, needs);
  const prs = prsOf(project, index?.prs);
  const threads = projectThreads(project);
  const captain = !!lead?.workers;
  return (
    <>
      <Head
        title={
          <>
            <button className="link" type="button" onClick={() => go({ page: 'projects' })}>
              Projects
            </button>
            <span>/</span>
            {project.name}
          </>
        }
        meta={
          <>
            {project.cwd && <span className="mono">{shortPath(project.cwd, home)}</span>}
            {project.cwd && <span>·</span>}
            {lead ? (captain ? 'Led by its captain' : 'Led by one worker') : 'No lead'}
          </>
        }
        side={
          <>
            {waits ? (
              <button className="badge warn" type="button" onClick={() => go({ page: 'needs' })}>
                Needs you
              </button>
            ) : null}
            {lead && (
              <button
                className="btn sm ring"
                type="button"
                onClick={() => go({ page: 'thread', id: lead.thread.id })}
              >
                <Icon name="message" size={14} />
                Message the {captain ? 'captain' : 'worker'}
              </button>
            )}
          </>
        }
      />
      <div className="th-body">
        <div className="pg">
          <section className="pg-main">
            <h3 className="pg-h">
              {lead ? `Updates from ${captain ? 'its captain' : 'its worker'}` : 'Updates'}
            </h3>
            {lead ? <Feed thread={lead.thread} /> : <p className="ev-text">No updates yet.</p>}
          </section>
          <aside className="pg-side">
            <div className="box">
              <header>Lead</header>
              <div className="bx">
                <div className="lead-card">
                  <span className="lead-i">
                    <Icon name={lead ? (captain ? 'flag' : 'user') : 'dot'} size={16} />
                  </span>
                  <div>
                    {lead ? (
                      <>
                        <b>{captain ? 'Captain' : `One worker: ${titleOf(lead.thread)}`}</b>
                        <small>
                          {captain
                            ? `Runs ${lead.workers === 1 ? '1 worker' : `${lead.workers} workers`}, folds in their branches, and reports one line per change.`
                            : 'It leads the project on its own. It becomes a captain once it runs other threads.'}
                        </small>
                        <button
                          className="btn sm ring"
                          type="button"
                          onClick={() => go({ page: 'thread', id: lead.thread.id })}
                        >
                          {captain ? 'Open its conversation' : 'Open its thread'}
                          <Icon name="right" size={14} stroke={2} />
                        </button>
                      </>
                    ) : (
                      <>
                        <b>No lead yet</b>
                        <small>Ask your Chief of Staff for something and it starts one.</small>
                      </>
                    )}
                  </div>
                </div>
              </div>
            </div>
            <div className="box">
              <header>Pull requests</header>
              <div className="bx">
                {prs.length ? (
                  prs.map((pr) => <PrRow key={pr.id} pr={pr} />)
                ) : (
                  <p className="ev-text">None open.</p>
                )}
              </div>
            </div>
            <div className="box">
              <header>
                Threads<span>{threads.length}</span>
              </header>
              <div className="bx">
                {threads.map((thread) => (
                  <ThreadRow key={thread.id} thread={thread} alerts={alerts[thread.id] ?? 0} />
                ))}
              </div>
            </div>
          </aside>
        </div>
      </div>
    </>
  );
}

function PrRow({ pr }: { pr: PullRequest }) {
  const state = prState(pr);
  const url = safeWebUrl(pr.url);
  return (
    <button
      className="ev-row as-btn"
      type="button"
      disabled={!url}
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
      <small>
        {state === 'failing'
          ? 'Checks fail'
          : state === 'running'
            ? 'Checks running'
            : pr.isDraft
              ? 'Draft'
              : 'Ready'}
      </small>
    </button>
  );
}

function ThreadRow({ thread, alerts }: { thread: Thread; alerts: number }) {
  return (
    <button
      className="ev-row as-btn"
      type="button"
      onClick={() => go({ page: 'thread', id: thread.id })}
    >
      <Shape {...shapeOf(thread, alerts)} />
      <span>{titleOf(thread)}</span>
      {thread.lastUsedAt && <small>{timeOf(thread.lastUsedAt)}</small>}
    </button>
  );
}

/** A lead's own words, newest first: one line per answer it gave. */
function Feed({ thread }: { thread: Thread }) {
  const history = useTranscript(transcripts, thread.id, NO_ITEMS);
  const lines = useMemo(
    () =>
      history.items
        .filter((item) => item.kind === 'assistant' && item.text.trim() && item.state !== 'running')
        .slice(-12)
        .reverse()
        .map((item) => ({ id: item.id, at: item.at, text: firstParagraph(item.text) })),
    [history.items],
  );
  if (!lines.length)
    return <p className="ev-text">{history.loaded ? 'No updates yet.' : 'Opening…'}</p>;
  return (
    <ol className="feed">
      {lines.map((line) => (
        <li className="fd" key={line.id}>
          <time>{line.at ? timeOf(line.at) : ''}</time>
          <span>{line.text}</span>
        </li>
      ))}
    </ol>
  );
}

/** The first paragraph of Markdown as plain words. */
function firstParagraph(text: string): string {
  const paragraph = text.trim().split(/\n\s*\n/)[0] ?? '';
  return paragraph
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}
