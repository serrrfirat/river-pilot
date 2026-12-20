import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react';
import {
  addComment,
  commentsMessage,
  conversations,
  deleteComment,
  excerpt,
  markSent,
  readComments,
  resolveComment,
  useComments,
  type ArtifactComment,
  type CommentAnchor,
  type Conversation,
} from './commentStore';
import { elementTarget } from './elementAnchor';
import { claimEscape, ThreadTitles } from './hooks';
import { submit } from './outbox';
import { Timestamp } from './Timestamp';
import './artifactComments.css';

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A comment being written on an element, a passage, or the document. */
export type CommentDraft = {
  anchor?: CommentAnchor;
  text?: string;
  error?: string;
  saving?: boolean;
};

function anchorLabel(anchor: CommentAnchor) {
  const target = elementTarget(anchor);
  return target ? `${target.label} (v${target.revision})` : excerpt(anchor.exact, 160);
}

/** Whether `comment` is a review by another thread's agent, which goes to this one's agent as the user's comments do. */
const reviewed = (comment: ArtifactComment) =>
  comment.author === 'agent' && !!comment.byThread && comment.byThread !== comment.threadId;

/**
 * The comments that have not gone to the document's agent, in open
 * conversations: the user's own, and other threads' agents' reviews.
 */
export function unsentComments(comments: readonly ArtifactComment[]): ArtifactComment[] {
  const open = new Set(
    comments.filter((comment) => !comment.replyTo && !comment.resolved).map(({ id }) => id),
  );
  return comments.filter(
    (comment) =>
      (comment.author === 'user' || reviewed(comment)) &&
      !comment.pending &&
      !comment.sentAt &&
      open.has(comment.replyTo ?? comment.id),
  );
}

function CommentIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M3.2 3h9.6c.7 0 1.2.5 1.2 1.2v6c0 .7-.5 1.2-1.2 1.2H8.4L5.3 13.6v-2.2H3.2c-.7 0-1.2-.5-1.2-1.2v-6C2 3.5 2.5 3 3.2 3Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="m4 4 8 8m0-8-8 8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** The Comments button of an open plan or artifact, with how many conversations are open. */
export function CommentsTrigger({
  threadId,
  id,
  open,
  onToggle,
  buttonRef,
  tool,
}: {
  threadId: string;
  id: string;
  open: boolean;
  onToggle(): void;
  buttonRef?: RefObject<HTMLButtonElement | null>;
  tool?: React.ReactNode;
}) {
  const entry = useComments(threadId, id);
  if (entry.state === 'unsupported') return null;
  const comments = 'comments' in entry ? (entry.comments ?? []) : [];
  const count = conversations(comments).filter(({ comment }) => !comment.resolved).length;
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={`brief-bar-icon comments-trigger${open ? ' active' : ''}`}
        aria-label={count ? `Comments, ${count} open` : 'Comments'}
        aria-expanded={open}
        title="Comments"
        onClick={onToggle}
      >
        <CommentIcon />
        {count > 0 && (
          <span className="comments-trigger-count" aria-hidden="true">
            {count > 99 ? '99+' : count}
          </span>
        )}
      </button>
      {tool}
    </>
  );
}

/** A box for a comment or reply: Enter saves, Shift+Enter starts a new line, Escape cancels. */
function CommentComposer({
  anchor,
  initialText = '',
  onText,
  error,
  placeholder,
  submitLabel,
  autoFocus = false,
  onSubmit,
  onCancel,
}: {
  anchor?: CommentAnchor;
  initialText?: string;
  onText?(value: string): void;
  error?: string;
  placeholder: string;
  submitLabel: string;
  autoFocus?: boolean;
  /** Saves `text`; the box empties at once and gets the text back if this throws. */
  onSubmit(text: string): Promise<void> | void;
  onCancel?(): void;
}) {
  const [text, setText] = useState(initialText);
  const [failed, setFailed] = useState(error ?? '');
  const box = useRef<HTMLTextAreaElement>(null);
  // The box grows with what is typed, up to its CSS `max-height`.
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${element.scrollHeight}px`;
  }, [text]);
  useEffect(() => {
    if (autoFocus) {
      box.current?.focus({ preventScroll: true });
      if (anchor) box.current?.form?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [anchor, autoFocus]);
  const save = async () => {
    const sent = text.trim();
    if (!sent) return;
    setText('');
    setFailed('');
    try {
      await onSubmit(sent);
    } catch (problem) {
      console.debug('saving a comment', problem);
      setText((now) => now || sent);
      setFailed(message(problem));
    }
  };
  const key = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void save();
    } else if (event.key === 'Escape' && onCancel && claimEscape(event.nativeEvent)) {
      event.stopPropagation();
      onCancel();
    }
  };
  return (
    <form
      className="comment-composer"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {anchor && (
        <blockquote className="comment-quote static" title={anchor.exact}>
          {anchorLabel(anchor)}
        </blockquote>
      )}
      <textarea
        ref={box}
        rows={1}
        value={text}
        placeholder={placeholder}
        aria-label={placeholder}
        aria-invalid={failed ? true : undefined}
        onChange={(event) => {
          setText(event.target.value);
          onText?.(event.target.value);
        }}
        onKeyDown={key}
      />
      {failed && (
        <p className="comment-error" role="alert">
          {failed}
        </p>
      )}
      <div className="comment-composer-actions">
        {onCancel && (
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        )}
        <button type="submit" className="primary" disabled={!text.trim()}>
          {submitLabel}
        </button>
      </div>
    </form>
  );
}

function CommentBody({ comment }: { comment: ArtifactComment }) {
  const titles = useContext(ThreadTitles);
  const reviewer = reviewed(comment) ? titles[comment.byThread!] : undefined;
  return (
    <div className={`comment-body${comment.pending ? ' pending' : ''}`}>
      <div className="comment-meta">
        <span className={`comment-author ${comment.author}`}>
          {comment.author === 'user' ? 'You' : 'Agent'}
        </span>
        {reviewer && (
          <span className="comment-reviewer" title={reviewer}>
            {reviewer}
          </span>
        )}
        {comment.pending ? <span>Saving…</span> : <Timestamp at={comment.at} format="datetime" />}
      </div>
      <p className="comment-text">{comment.text}</p>
    </div>
  );
}

function ConversationCard({
  threadId,
  id,
  conversation,
  stale,
  active,
  onLocate,
}: {
  threadId: string;
  id: string;
  conversation: Conversation;
  stale: boolean;
  active: boolean;
  /** Shows the passage the comment is on; false when it is no longer in the document. */
  onLocate(comment: ArtifactComment): boolean | undefined;
}) {
  const { comment, replies } = conversation;
  const [replying, setReplying] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState('');
  const [gone, setGone] = useState(false);
  const fail = (problem: unknown) => {
    console.debug('changing a comment', problem);
    setError(message(problem));
  };
  const resolved = comment.resolved === true;
  const sent = [comment, ...replies].some((each) => each.sentAt);
  return (
    <li
      className={`comment-card${resolved ? ' resolved' : ''}${active ? ' active' : ''}`}
      data-comment={comment.id}
    >
      {comment.anchor && (
        <button
          type="button"
          className={`comment-quote${gone || stale ? ' gone' : ''}`}
          title={
            elementTarget(comment.anchor)
              ? `Show element: ${comment.anchor.exact}`
              : gone
                ? 'This passage is no longer in the document'
                : 'Show in the document'
          }
          onClick={() => setGone(onLocate(comment) === false)}
        >
          {anchorLabel(comment.anchor)}
        </button>
      )}
      {(gone || stale) && (
        <p className="comment-gone" role="status">
          {elementTarget(comment.anchor)
            ? 'This element could not be found on the current page.'
            : 'This passage changed since the comment.'}
        </p>
      )}
      <CommentBody comment={comment} />
      {replies.length > 0 && (
        <ol className="comment-replies">
          {replies.map((reply) => (
            <li key={reply.id}>
              <CommentBody comment={reply} />
            </li>
          ))}
        </ol>
      )}
      {replying && (
        <CommentComposer
          placeholder="Reply…"
          submitLabel="Reply"
          autoFocus
          onCancel={() => setReplying(false)}
          onSubmit={async (text) => {
            setReplying(false);
            try {
              await addComment(threadId, id, { text, replyTo: comment.id });
            } catch (problem) {
              setReplying(true);
              throw problem;
            }
          }}
        />
      )}
      {error && (
        <p className="comment-error" role="alert">
          {error}
        </p>
      )}
      {confirmDelete ? (
        <div className="comment-actions confirm" role="group" aria-label="Delete this comment">
          <span>
            {replies.length ? 'Delete this comment and its replies?' : 'Delete this comment?'}
          </span>
          <button type="button" onClick={() => setConfirmDelete(false)}>
            Keep
          </button>
          <button
            type="button"
            className="danger"
            onClick={() => {
              setConfirmDelete(false);
              setError('');
              deleteComment(threadId, id, comment).catch(fail);
            }}
          >
            Delete
          </button>
        </div>
      ) : (
        !comment.pending && (
          <div className="comment-actions">
            {!resolved && !replying && (
              <button type="button" onClick={() => setReplying(true)}>
                Reply
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setError('');
                resolveComment(threadId, id, comment, !resolved).catch(fail);
              }}
            >
              {resolved ? 'Reopen' : 'Resolve'}
            </button>
            {comment.author === 'user' && (
              <button type="button" onClick={() => setConfirmDelete(true)}>
                Delete
              </button>
            )}
            {sent && !resolved && <span className="comment-sent">Sent to agent</span>}
            {resolved && comment.resolvedBy === 'agent' && (
              <span className="comment-sent">Resolved by agent</span>
            )}
          </div>
        )
      )}
    </li>
  );
}

/**
 * The comments on an open plan or artifact, beside it: a box for a new
 * comment, every conversation with its replies, and sending the comments
 * not yet sent to the thread's agent in one message.
 */
export function CommentsPanel({
  threadId,
  document: artifact,
  draft,
  onDraft,
  pageSelection,
  onDraftText,
  missingElement,
  active,
  sendBlocked,
  onLocate,
  onClose,
}: {
  threadId: string;
  document: { id: string; title: string; revision: number };
  draft?: CommentDraft;
  onDraft(draft: CommentDraft | undefined): void;
  /** Text selected in a page, which a new comment can be on. */
  pageSelection?: string;
  onDraftText?(text: string): void;
  missingElement?: string;
  /** The conversation whose passage the document shows. */
  active?: string;
  /** Why the comments cannot go to the agent now, if they cannot. */
  sendBlocked?: string;
  onLocate(comment: ArtifactComment): boolean | undefined;
  onClose(): void;
}) {
  const entry = useComments(threadId, artifact.id);
  const comments = 'comments' in entry ? (entry.comments ?? []) : [];
  const all = conversations(comments);
  const [showResolved, setShowResolved] = useState(false);
  const open = all.filter(({ comment }) => !comment.resolved);
  const resolved = all.filter(({ comment }) => comment.resolved);
  const shown = showResolved ? resolved : open;
  const unsent = unsentComments(comments);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  const panel = useRef<HTMLElement>(null);
  // Opened from its button, the panel takes focus; opened to write a comment, the box does.
  const openedWith = useRef(draft);
  useEffect(() => {
    if (!openedWith.current) panel.current?.focus({ preventScroll: true });
  }, []);
  // A passage clicked in the document brings its conversation into view.
  useEffect(() => {
    if (!active) return;
    panel.current
      ?.querySelector(`[data-comment="${CSS.escape(active)}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const send = async () => {
    if (!unsent.length || sending || sendBlocked) return;
    setSending(true);
    setSendError('');
    try {
      await submit(
        {
          id: crypto.randomUUID(),
          threadId,
          prompt: commentsMessage(artifact.title, artifact.id, artifact.revision, unsent, comments),
          skills: [],
          attachments: [],
          delivery: 'queue',
        },
        null,
      );
    } catch (problem) {
      console.debug('sending comments', problem);
      setSendError(message(problem));
      return;
    } finally {
      setSending(false);
    }
    // The message went; the comments show as sent even if the host misses the note of it.
    markSent(threadId, artifact.id, unsent).catch((problem: unknown) =>
      console.debug('marking comments sent', problem),
    );
  };

  const fromSelection = pageSelection?.trim();
  return (
    <aside
      ref={panel}
      className="comments-panel"
      aria-label="Comments"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !draft && claimEscape(event.nativeEvent)) {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <header className="comments-header">
        <h2>Comments</h2>
        {open.length > 0 && <span className="comments-count">{open.length}</span>}
        <div className="comments-header-actions">
          {(resolved.length > 0 || showResolved) && (
            <button
              type="button"
              className="comments-filter"
              aria-pressed={showResolved}
              onClick={() => setShowResolved((value) => !value)}
            >
              Resolved {resolved.length}
            </button>
          )}
          <button
            type="button"
            className="brief-bar-icon"
            aria-label="Close comments"
            title="Close comments (Esc)"
            onClick={onClose}
          >
            <CloseIcon />
          </button>
        </div>
      </header>
      <div className="comments-scroll">
        {entry.state === 'unsupported' ? (
          <p className="comments-note">
            This thread’s host keeps no comments yet. Update River Pilot there to comment on its
            documents.
          </p>
        ) : draft?.saving ? null : draft ? (
          <CommentComposer
            key={draft.anchor?.exact ?? 'document'}
            anchor={draft.anchor}
            initialText={draft.text}
            onText={onDraftText}
            error={draft.error}
            placeholder={
              elementTarget(draft.anchor)
                ? 'Comment on this element…'
                : draft.anchor
                  ? 'Comment on this passage…'
                  : 'Comment on the document…'
            }
            submitLabel="Comment"
            autoFocus
            onCancel={() => onDraft(undefined)}
            onSubmit={async (text) => {
              const anchor = draft.anchor;
              onDraft({ anchor, text, saving: true });
              setShowResolved(false);
              try {
                await addComment(threadId, artifact.id, { text, anchor });
                onDraft(undefined);
              } catch (problem) {
                console.debug('saving a comment', problem);
                onDraft({ anchor, text, error: message(problem) });
              }
            }}
          />
        ) : (
          !showResolved && (
            <button
              type="button"
              className="comments-new"
              onClick={() => onDraft(fromSelection ? { anchor: { exact: fromSelection } } : {})}
            >
              <CommentIcon />
              <span>
                {fromSelection
                  ? `Comment on “${excerpt(fromSelection, 40)}”`
                  : 'Comment on the document'}
              </span>
            </button>
          )
        )}
        {entry.state !== 'unsupported' &&
          (shown.length > 0 ? (
            <ol className="comments-list">
              {shown.map((conversation) => (
                <ConversationCard
                  key={conversation.comment.id}
                  threadId={threadId}
                  id={artifact.id}
                  conversation={conversation}
                  active={conversation.comment.id === active}
                  stale={conversation.comment.id === missingElement}
                  onLocate={onLocate}
                />
              ))}
            </ol>
          ) : entry.state === 'failed' ? (
            <div className="comments-note" role="alert">
              <span>Couldn’t load the comments.</span>
              <button type="button" onClick={() => void readComments(threadId, artifact.id)}>
                Retry
              </button>
            </div>
          ) : entry.state === 'loading' ? (
            <ol className="comments-list" aria-busy="true" aria-label="Loading comments">
              {[0, 1].map((row) => (
                <li key={row} className="comment-skeleton" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </li>
              ))}
            </ol>
          ) : showResolved ? (
            <p className="comments-note">No resolved comments.</p>
          ) : (
            !draft && (
              <p className="comments-note">
                Select text in the document to comment on it. The agent sees your comments once you
                send them.
              </p>
            )
          ))}
      </div>
      {unsent.length > 0 && (
        <footer className="comments-send">
          <span className="comments-send-what">
            {unsent.length === 1 ? '1 comment' : `${unsent.length} comments`} not sent
          </span>
          <button
            type="button"
            className="primary"
            disabled={sending || !!sendBlocked}
            title={sendBlocked ?? 'Send them to this thread’s agent in one message'}
            onClick={() => void send()}
          >
            {sending ? 'Sending…' : 'Send to agent'}
          </button>
          {sendError && (
            <p className="comment-error" role="alert">
              {sendError}
            </p>
          )}
        </footer>
      )}
    </aside>
  );
}
