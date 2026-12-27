import { useEffect, useState } from 'react';
import { workflow } from '../../api';
import { reportUnscoped } from '../../report';
import type { Thread } from '../../types';
import { bringDraft, useMovedTo } from '../data/cloud';
import { go } from '../data/route';
import { appStore } from '../data/store';
import { Icon } from '../ui/icons';
import { useWhere } from '../ui/ThreadHost';

/**
 * Above a carried thread's message box: on the one that closed, where it goes on; on the one that
 * goes on, that its folder is still being made there, or that it could not be.
 */
export function CarryNote({ thread }: { thread: Thread }) {
  const next = useMovedTo(thread.id);
  // Whoever moved it, words waiting in its message box go where it goes on.
  const from = thread.forkedFrom?.moved ? thread.forkedFrom.threadId : undefined;
  useEffect(() => {
    const before = from && appStore.get().threads.find((each) => each.id === from);
    if (before) bringDraft(before, thread);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from, thread.id]);
  if (thread.placement === 'retired' && next) return <MovedOn next={next} />;
  if (thread.forkedFrom?.moved && thread.setup) return <Landing thread={thread} />;
  return null;
}

function MovedOn({ next }: { next: Thread }) {
  const where = useWhere(next);
  return (
    <div className="cy-note" role="status">
      <Icon name={where.mark} size={15} />
      <span>
        This thread continues on <b>{where.name}</b>
      </span>
      <button
        className="btn sm ring"
        type="button"
        onClick={() => go({ page: 'thread', id: next.id })}
      >
        Open it
      </button>
    </div>
  );
}

function Landing({ thread }: { thread: Thread }) {
  const where = useWhere(thread);
  const [asked, setAsked] = useState(false);
  const setup = thread.setup!;
  const failed = setup.state === 'failed' && !asked;
  const retry = () => {
    setAsked(true);
    workflow(thread.id, 'retry_setup')
      .catch(reportUnscoped)
      .finally(() => setAsked(false));
  };
  if (!failed)
    return (
      <div className="cy-note" role="status">
        <span className="spin sm" />
        <span>
          Getting the project ready on <b>{where.name}</b>. What you send waits for it.
        </span>
      </div>
    );
  return (
    <div className="cy-note is-bad" role="status" title={setup.detail}>
      <Icon name="alert" size={15} />
      <span>
        <b>{where.name}</b> couldn’t get the project. Check that Git there can sign in to it, then
        try again.
      </span>
      <button className="btn sm ring" type="button" onClick={retry}>
        Try again
      </button>
    </div>
  );
}
