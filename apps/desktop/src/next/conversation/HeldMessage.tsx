import { useState, type ReactNode } from 'react';
import { act } from '../../api';
import { report } from '../../report';

/**
 * A message the host holds until the thread's turn ends, as the classic chat
 * or a phone can leave one. This app never makes one, so it offers the two
 * ways out: Send now, which joins the turn at work as Enter does, and Remove.
 * Both show on the click; one the host refuses comes back as it was.
 */
export function HeldMessage({
  threadId,
  request,
  children,
}: {
  threadId: string;
  request: string;
  children: ReactNode;
}) {
  const [leaving, setLeaving] = useState<'sending' | 'removing'>();
  const leave = (how: 'sending' | 'removing') => {
    setLeaving(how);
    act(
      how === 'sending'
        ? { action: 'send_queued', id: threadId, request, delivery: 'steer' }
        : { action: 'delete_queued', id: threadId, request },
    ).then(
      // The host's own row says where it stands now; a removed one goes with it.
      () => how === 'sending' && setLeaving(undefined),
      (error: unknown) => {
        setLeaving(undefined);
        void report(error, threadId);
      },
    );
  };
  if (leaving === 'removing') return null;
  return (
    <div className="me m-host is-pending">
      <small>{leaving ? 'Sending' : 'Not sent yet'}</small>
      {children}
      {!leaving && (
        <div className="held-acts">
          <button type="button" onClick={() => leave('sending')}>
            Send now
          </button>
          <button type="button" onClick={() => leave('removing')}>
            Remove
          </button>
        </div>
      )}
    </div>
  );
}
