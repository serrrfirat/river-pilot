import { useEffect, useState } from 'react';
import { act } from '../../api';
import { Markdown } from '../../Markdown';
import type { HumanNeed } from '../../NeedsYou';
import { reportUnscoped } from '../../report';
import type { Thread } from '../../types';
import { Composer } from '../conversation/Composer';
import { Beside } from './ChiefPage';
import { BrowserButton } from '../browser/BrowserButton';
import { useMovedTo } from '../data/cloud';
import { CarryNote } from './CarryNote';
import { LocalPages } from '../browser/LocalPages';
import { Conversation, type Speaker } from '../conversation/Conversation';
import { timeOf } from '../ui/time';
import { markRead } from '../data/actions';
import { useWake } from '../data/machines';
import { captainOf, projectOfThread, titleOf, type Project } from '../data/model';
import { go, type ThreadTab } from '../data/route';
import { useApp } from '../data/store';
import { useSending } from '../data/sending';
import { LiveCaptain } from '../ui/brand';
import { Head, StatePill } from '../ui/Head';
import { Icon } from '../ui/icons';
import { modelLabel } from '../ui/models';
import { NoProject } from './NoProject';
import { HeadHost, useWhere } from '../ui/ThreadHost';
import { ThreadMenu } from './ThreadMenu';

/** Where a thread stands, in the words its header's pill uses. */
export function threadState(
  thread: Thread,
  waits: number,
  /** A message of the user's is on its way: the thread is as good as working. */
  sending = false,
): { tone: 'live' | 'warn' | 'idle'; text: string } {
  if (waits) return { tone: 'warn', text: 'Waits on you' };
  if (sending && thread.status !== 'running' && thread.status !== 'delegating')
    return { tone: 'live', text: 'Working' };
  if (thread.sleep) return { tone: 'idle', text: `Asleep until ${timeOf(thread.sleep.until)}` };
  switch (thread.status) {
    case 'running':
      return { tone: 'live', text: 'Working' };
    case 'waiting':
      return { tone: 'live', text: 'Waiting on its threads' };
    case 'delegating':
      return { tone: 'live', text: 'Delegating' };
    case 'killed':
      return { tone: 'idle', text: 'On hold' };
    case 'failed':
      return { tone: 'idle', text: 'Stopped' };
    case 'disconnected':
      return { tone: 'idle', text: 'Offline' };
    default:
      return { tone: 'idle', text: thread.setup?.state === 'preparing' ? 'Starting' : 'Idle' };
  }
}

/**
 * A thread whose computer isn't answering: what it was last seen doing, not what it does now,
 * which nobody here can know.
 */
function downState(thread: Thread): { tone: 'idle'; text: string } {
  const busy = ['running', 'waiting', 'delegating'].includes(thread.status);
  return { tone: 'idle', text: busy ? 'Last seen working' : 'Not answering' };
}

/**
 * One thread: its conversation, its standing instructions and its own
 * scratchpad. A captain's conversation reads as messages from the captain.
 */
export function ThreadPage({
  id,
  tab,
  projects,
  chiefs = false,
  loose = false,
  needs,
}: {
  id: string;
  tab: ThreadTab;
  projects: readonly Project[];
  /** One of the Chief's own threads, which sit under it rather than in a project. */
  chiefs?: boolean;
  /** In no project, on its own in the sidebar: its header offers to move it into one. */
  loose?: boolean;
  needs: readonly HumanNeed[];
}) {
  const thread = useApp((state) => state.threads.find((each) => each.id === id));
  const config = useApp((state) => state.config);
  const sending = useSending(id);
  const unread = thread?.unread;
  useEffect(() => {
    if (unread) void markRead(id);
  }, [id, unread]);
  const where = useWhere(thread ?? {});
  // What a sleeping machine's thread said is on it: opening the thread wakes it.
  useWake(thread?.host, id);
  // A thread carried to another computer is written to there: here it only says where.
  const movedOn = !!useMovedTo(id) && thread?.placement === 'retired';
  if (!thread) return null;
  const project = projectOfThread(projects, id);
  const speaker: Speaker = project && captainOf(project)?.id === id ? 'captain' : 'worker';
  const waits = needs.filter((need) => need.threadId === id && !need.dismissed).length;
  const state = where.down ? downState(thread) : threadState(thread, waits, sending);
  const model = modelLabel(thread.model || config.defaultModel, config);
  const title = speaker === 'captain' ? `Captain of ${project?.name}` : titleOf(thread);
  return (
    <div className="tv">
      <div className="tv-main">
        <Head
          lead={
            speaker === 'captain' ? (
              <LiveCaptain thread={thread} hue={project?.hue} asks={waits} size={30} label />
            ) : undefined
          }
          title={
            <>
              {project && (
                <>
                  <button
                    className="link"
                    type="button"
                    onClick={() => go({ page: 'project', key: project.key })}
                  >
                    {project.name}
                  </button>
                  <span>/</span>
                </>
              )}
              {!project && loose && (
                <>
                  <NoProject thread={thread} projects={projects} />
                  <span>/</span>
                </>
              )}
              {!project && chiefs && (
                <>
                  <button className="link" type="button" onClick={() => go({ page: 'chief' })}>
                    Chief of Staff
                  </button>
                  <span>/</span>
                </>
              )}
              <b className="crumb-t">{title}</b>
            </>
          }
          meta={
            <>
              <HeadHost thread={thread} where={where} />
              <span>·</span>
              {speaker === 'captain' && <span>{titleOf(thread)}</span>}
              {speaker === 'captain' && <span>·</span>}
              <span>{model.name}</span>
              {model.provider && <span>· {model.provider}</span>}
            </>
          }
          side={
            <>
              <StatePill {...state} />
              <BrowserButton thread={thread} />
              <ThreadMenu thread={thread} />
            </>
          }
        />
        {tab === 'conversation' ? (
          <>
            <LocalPages thread={thread}>
              <Conversation thread={thread} speaker={speaker} hue={project?.hue} />
            </LocalPages>
            <CarryNote thread={thread} />
            {!movedOn && (
              <Composer
                thread={thread}
                placeholder={
                  speaker === 'captain'
                    ? 'Message the captain'
                    : thread.parent
                      ? 'Reply to the worker'
                      : 'Reply'
                }
              />
            )}
          </>
        ) : (
          <ThreadDocument thread={thread} kind={tab} />
        )}
      </div>
      <Beside thread={thread} />
    </div>
  );
}

/**
 * Instructions are the user's standing requests; the scratchpad is the thread's own notes. A
 * thread is its conversation, as in the Claude app: these open from its "More" menu, and the
 * way back is at their top.
 */
function ThreadDocument({ thread, kind }: { thread: Thread; kind: 'instructions' | 'scratchpad' }) {
  const instructions = kind === 'instructions';
  const saved = (instructions ? thread.instructions : thread.scratchpad) ?? '';
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(saved);
  const edit = () => {
    if (editing) return;
    setText(saved);
    setEditing(true);
  };
  const save = () => {
    if (!editing) return;
    setEditing(false);
    if (text === saved) return;
    const action = instructions
      ? act({ action: 'set_instructions', id: thread.id, instructions: text })
      : act({
          action: 'set_scratchpad',
          id: thread.id,
          text,
          revision: thread.scratchpadRevision ?? 0,
        });
    action.catch(reportUnscoped);
  };
  return (
    <div className="th-body">
      <div className="th-col page-col">
        <button
          className="link doc-back"
          type="button"
          onClick={() => go({ page: 'thread', id: thread.id }, { replace: true })}
        >
          <Icon name="left" size={14} stroke={2} />
          Back to the conversation
        </button>
        <div className="doc-head">
          <div>
            <b>{instructions ? 'Thread instructions' : 'Scratchpad'}</b>
            <small>
              {instructions
                ? 'Your standing requests for this thread. Kept through restarts and compaction, and applied from its next step.'
                : 'The thread’s own working state: what’s open, what it waits on, what it decided. It writes this, and you can edit it.'}
            </small>
          </div>
          <div className="seg" role="group" aria-label="View">
            <button
              className={editing ? '' : 'is-on'}
              type="button"
              aria-pressed={!editing}
              onClick={save}
            >
              Preview
            </button>
            <button
              className={editing ? 'is-on' : ''}
              type="button"
              aria-pressed={editing}
              onClick={edit}
            >
              Edit
            </button>
          </div>
        </div>
        {editing ? (
          <textarea
            className="doc-edit"
            value={text}
            autoFocus
            aria-label={instructions ? 'Thread instructions' : 'Scratchpad'}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault();
                save();
              }
            }}
          />
        ) : saved.trim() ? (
          <article className="doc sheet-doc md-body">
            <Markdown text={saved} cwd={thread.cwd} />
          </article>
        ) : (
          <p className="ev-text">
            {instructions
              ? 'No instructions yet. Edit to add what this thread should always do.'
              : 'The thread has written nothing here yet.'}
          </p>
        )}
      </div>
    </div>
  );
}
