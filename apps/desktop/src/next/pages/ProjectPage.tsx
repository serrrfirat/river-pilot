import type { CSSProperties } from 'react';
import type { HumanNeed } from '../../NeedsYou';
import type { PullRequest } from '../../types';
import { captainOf, projectThreads, type Project } from '../data/model';
import { openNewThread } from '../data/newThread';
import { usePrIndex } from '../data/prs';
import { go, type ProjectTab } from '../data/route';
import { HUES } from '../rail/hues';
import { Head, Tabs } from '../ui/Head';
import { Icon } from '../ui/icons';
import { whenOf } from '../ui/time';
import { DecisionsTab } from './Decisions';
import { ProjectMenu } from './ProjectMenu';
import { ProjectSide } from './ProjectSide';
import { ProjectUpdates } from './ProjectUpdates';

/** The project's pull requests, merged ones too, the newest first. */
function prsOf(project: Project, prs: readonly PullRequest[] | undefined): PullRequest[] {
  if (!prs) return [];
  const ids = new Set(projectThreads(project).map((thread) => thread.id));
  return prs.filter((pr) => ids.has(pr.threadId)).sort((a, b) => b.number - a.number);
}

const isOpen = (pr: PullRequest) => !pr.mergedAt && pr.state !== 'CLOSED' && pr.state !== 'MERGED';

/**
 * One project, opened from its name in the sidebar: what waits on you, what its threads are on
 * now and what they finished lately; beside it, who keeps watch, its open pull requests, what
 * River remembers for it, its folders and its sharing. Its Decisions tab keeps the calls that
 * shaped it, each with its reason.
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
  const index = usePrIndex(true);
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
  const captain = captainOf(project);
  const prs = prsOf(project, index?.prs);
  const threads = projectThreads(project);
  const last = threads.reduce<string>((at, thread) => {
    const used = thread.lastUsedAt ?? '';
    return used > at ? used : at;
  }, '');
  return (
    <>
      <Head
        title={
          <span
            className="pj-name"
            style={{ '--tg': HUES[project.hue % HUES.length] } as CSSProperties}
          >
            <i aria-hidden="true" />
            {project.name}
          </span>
        }
        meta={
          <>
            {threads.length} {threads.length === 1 ? 'thread' : 'threads'}
            {last && <span>·</span>}
            {last && `Last active ${whenOf(last)}`}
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
            <button className="btn sm ring" type="button" onClick={() => openNewThread(project)}>
              <Icon name="plus" size={14} />
              New thread
            </button>
            <ProjectMenu project={project} needs={needs} />
          </>
        }
      />
      <div className="th-body">
        <div className="pg">
          {tab === 'decisions' ? (
            <DecisionsTab project={project} focus={decision} />
          ) : (
            <ProjectUpdates project={project} needs={needs} captain={captain} prs={prs} />
          )}
          <ProjectSide
            key={project.key}
            project={project}
            captain={captain}
            prs={prs.filter(isOpen)}
          />
        </div>
      </div>
    </>
  );
}
