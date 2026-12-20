import type { HumanNeed } from '../../NeedsYou';
import { openWebUrl, safeWebUrl } from '../../openLink';
import { reportUnscoped } from '../../report';
import type { PullRequest, Thread } from '../../types';
import { leadOf, projectThreads, shapeOf, titleOf, type Project } from '../data/model';
import { prState, usePrIndex } from '../data/prs';
import { go, type ProjectTab } from '../data/route';
import { useApp } from '../data/store';
import { Head, Tabs } from '../ui/Head';
import { Icon } from '../ui/icons';
import { shortPath } from '../ui/path';
import { Shape } from '../ui/Shape';
import { timeOf } from '../ui/time';
import { DecisionsTab } from './Decisions';
import { ProjectMenu } from './ProjectMenu';
import { ProjectUpdates } from './ProjectUpdates';

function waitsOn(project: Project, needs: readonly HumanNeed[]): number {
  const ids = new Set(projectThreads(project).map((thread) => thread.id));
  return needs.filter((need) => !need.dismissed && ids.has(need.threadId)).length;
}

function prsOf(project: Project, prs: readonly PullRequest[] | undefined): PullRequest[] {
  if (!prs) return [];
  const ids = new Set(projectThreads(project).map((thread) => thread.id));
  return prs.filter((pr) => ids.has(pr.threadId) && !pr.mergedAt && pr.state !== 'CLOSED');
}

/**
 * One project, opened from its name in the sidebar: where it stands, what
 * waits on you and its lead's latest word, then its pull requests and its
 * threads. Its Decisions tab keeps the calls that shaped it, each with its reason.
 */
export function ProjectPage({
  project,
  needs,
  tab = 'updates',
  decision,
}: {
  project: Project | undefined;
  needs: readonly HumanNeed[];
  projects: readonly Project[];
  tab?: ProjectTab;
  /** The decision to open and show, when the Chief's answer opened it. */
  decision?: string;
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
            <button className="btn ring" type="button" onClick={() => go({ page: 'chief' })}>
              Open your Chief of Staff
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
        title={project.name}
        meta={
          <>
            {project.cwd && <span className="mono">{shortPath(project.cwd, home)}</span>}
            {project.cwd && <span>·</span>}
            {lead ? (captain ? 'Led by its captain' : 'Led by one worker') : 'No lead'}
          </>
        }
        tabs={
          <Tabs
            label={project.name}
            tabs={[
              ['updates', 'Updates'],
              ['decisions', 'Decisions'],
            ]}
            value={tab}
            onChange={(next) =>
              go(
                { page: 'project', key: project.key, ...(next === 'decisions' && { tab: next }) },
                { replace: true },
              )
            }
          />
        }
        side={
          <>
            {waits ? (
              <button className="badge warn" type="button" onClick={() => go({ page: 'needs' })}>
                {waits} {waits === 1 ? 'needs' : 'need'} you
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
            <ProjectMenu project={project} needs={needs} />
          </>
        }
      />
      <div className="th-body">
        <div className="pg">
          {tab === 'decisions' ? (
            <DecisionsTab project={project} focus={decision} />
          ) : (
            <ProjectUpdates
              project={project}
              needs={needs}
              lead={lead?.thread}
              captain={captain}
              prs={prs}
            />
          )}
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
