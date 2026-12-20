import { useEffect, useSyncExternalStore } from 'react';
import { listen } from '@tauri-apps/api/event';
import { workflow } from './api';
import { elementTarget } from './elementAnchor';

/**
 * The passage a comment is on, as a W3C Web Annotation `TextQuoteSelector`:
 * the text itself, with a little of what comes before and after it.
 */
export interface CommentAnchor {
  exact: string;
  prefix?: string;
  suffix?: string;
}

/** A comment on a plan or artifact, or a reply to one (`artifact_comments`). */
export interface ArtifactComment {
  id: string;
  artifactId: string;
  threadId: string;
  /** The document's revision when it was written. */
  revision: number;
  author: 'user' | 'agent';
  text: string;
  at: string;
  anchor?: CommentAnchor;
  /** The comment this one answers. */
  replyTo?: string;
  /** The thread whose agent wrote it, for an agent's comment. */
  byThread?: string;
  /** Whether the conversation it starts is done; never on a reply. */
  resolved?: boolean;
  resolvedAt?: string;
  resolvedBy?: 'user' | 'agent';
  /** When it went to the agent in a message. */
  sentAt?: string;
  /** Shown before the host has it. */
  pending?: boolean;
}

/** A comment with the replies under it, oldest first. */
export interface Conversation {
  comment: ArtifactComment;
  replies: ArtifactComment[];
}

/** Characters of context kept on each side of a quoted passage. */
const CONTEXT = 48;
const UNKNOWN = 'Unknown River Pilot operation: ';
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

type Entry =
  | { state: 'loading'; comments?: ArtifactComment[] }
  | { state: 'ready'; comments: ArtifactComment[] }
  | { state: 'failed'; comments?: ArtifactComment[] }
  /** The document's host predates comments. */
  | { state: 'unsupported' };

const entries = new Map<string, Entry>();
const listeners = new Map<string, Set<() => void>>();
const reads = new Map<string, Promise<void>>();
/** Bumped by each local change, so a read that started before it is not kept. */
const generations = new Map<string, number>();

const keyOf = (threadId: string, id: string) => `${threadId}\n${id}`;

function set(key: string, entry: Entry) {
  entries.set(key, entry);
  for (const listener of listeners.get(key) ?? []) listener();
}

function change(key: string, edit: (comments: ArtifactComment[]) => ArtifactComment[]) {
  const entry = entries.get(key);
  const comments = entry && 'comments' in entry ? entry.comments : undefined;
  generations.set(key, (generations.get(key) ?? 0) + 1);
  set(key, { state: 'ready', comments: edit(comments ?? []) });
}

/** Reads the comments of document `id` from thread `threadId`'s host again. */
export function readComments(threadId: string, id: string): Promise<void> {
  const key = keyOf(threadId, id);
  const running = reads.get(key);
  if (running) return running;
  const generation = generations.get(key) ?? 0;
  const before = entries.get(key);
  if (!before) set(key, { state: 'loading' });
  // Started in a callback, so a host call that throws at once fails this read like any other.
  const read = Promise.resolve()
    .then(() => workflow<unknown>(threadId, 'artifact_comments', { id }))
    .then(
      (comments) => {
        // A comment saved, resolved or deleted meanwhile is newer than this read.
        if ((generations.get(key) ?? 0) === generation)
          set(key, {
            state: 'ready',
            comments: Array.isArray(comments) ? (comments as ArtifactComment[]) : [],
          });
      },
      (error: unknown) => {
        console.debug('reading comments', id, error);
        if (message(error).includes(`${UNKNOWN}artifact_comments`)) {
          set(key, { state: 'unsupported' });
          return;
        }
        const now = entries.get(key);
        set(key, {
          state: 'failed',
          comments: now && 'comments' in now ? now.comments : undefined,
        });
      },
    )
    .finally(() => reads.delete(key));
  reads.set(key, read);
  return read;
}

const empty: Entry = { state: 'loading' };

/**
 * The comments on document `id`, read once and again whenever its thread's
 * host says the thread changed, as when the agent replies.
 */
export function useComments(threadId: string, id: string | undefined): Entry {
  const key = id ? keyOf(threadId, id) : '';
  const entry = useSyncExternalStore(
    (listener) => {
      if (!key) return () => {};
      const set = listeners.get(key) ?? new Set();
      set.add(listener);
      listeners.set(key, set);
      return () => {
        set.delete(listener);
        if (!set.size) listeners.delete(key);
      };
    },
    () => (key ? (entries.get(key) ?? empty) : empty),
  );
  useEffect(() => {
    if (!id) return;
    if (!entries.has(keyOf(threadId, id))) void readComments(threadId, id);
    let active = true;
    let stop: (() => void) | undefined;
    listen<string>('river-pilot-changed', ({ payload }) => {
      if (payload === threadId) void readComments(threadId, id);
    }).then(
      (unlisten) => {
        if (active) stop = unlisten;
        else unlisten();
      },
      (error: unknown) => console.debug('following comments', error),
    );
    return () => {
      active = false;
      stop?.();
    };
  }, [threadId, id]);
  return entry;
}

/** Comments with their replies under them, in the order they were written. */
export function conversations(comments: readonly ArtifactComment[]): Conversation[] {
  const byId = new Map<string, Conversation>();
  const list: Conversation[] = [];
  for (const comment of comments) {
    if (comment.replyTo) continue;
    const conversation = { comment, replies: [] };
    byId.set(comment.id, conversation);
    list.push(conversation);
  }
  for (const comment of comments) {
    if (comment.replyTo) byId.get(comment.replyTo)?.replies.push(comment);
  }
  return list;
}

/**
 * Saves a comment on document `id`, shown at once as pending. Resolves to
 * the saved comment; on failure the pending one is taken back and the error
 * thrown, for the form to keep its text and say why.
 */
export async function addComment(
  threadId: string,
  id: string,
  draft: { text: string; anchor?: CommentAnchor; replyTo?: string },
): Promise<ArtifactComment> {
  const key = keyOf(threadId, id);
  const local: ArtifactComment = {
    id: `local-${crypto.randomUUID()}`,
    artifactId: id,
    threadId,
    revision: 0,
    author: 'user',
    text: draft.text.trim(),
    at: new Date().toISOString(),
    ...(draft.anchor ? { anchor: draft.anchor } : {}),
    ...(draft.replyTo ? { replyTo: draft.replyTo } : { resolved: false }),
    pending: true,
  };
  change(key, (comments) => [...comments, local]);
  try {
    const saved = await workflow<ArtifactComment>(threadId, 'comment_artifact', {
      id,
      text: draft.text,
      ...(draft.anchor ? { anchor: draft.anchor } : {}),
      ...(draft.replyTo ? { reply_to: draft.replyTo } : {}),
    });
    change(key, (comments) =>
      comments.map((comment) => (comment.id === local.id ? saved : comment)),
    );
    return saved;
  } catch (error) {
    change(key, (comments) => comments.filter((comment) => comment.id !== local.id));
    throw error;
  }
}

/** Resolves or reopens a conversation, shown at once and put back if the host refuses. */
export async function resolveComment(
  threadId: string,
  id: string,
  comment: ArtifactComment,
  resolved: boolean,
): Promise<void> {
  const key = keyOf(threadId, id);
  const flip = (value: boolean) =>
    change(key, (comments) =>
      comments.map((each) => (each.id === comment.id ? { ...each, resolved: value } : each)),
    );
  flip(resolved);
  try {
    const saved = await workflow<ArtifactComment>(threadId, 'resolve_artifact_comment', {
      id,
      comment: comment.id,
      resolved,
    });
    change(key, (comments) => comments.map((each) => (each.id === saved.id ? saved : each)));
  } catch (error) {
    flip(!resolved);
    throw error;
  }
}

/** Deletes one of the user's comments, with its replies; put back if the host refuses. */
export async function deleteComment(
  threadId: string,
  id: string,
  comment: ArtifactComment,
): Promise<void> {
  const key = keyOf(threadId, id);
  const entry = entries.get(key);
  const before = entry && 'comments' in entry ? entry.comments : undefined;
  change(key, (comments) =>
    comments.filter((each) => each.id !== comment.id && each.replyTo !== comment.id),
  );
  try {
    await workflow(threadId, 'delete_artifact_comment', { id, comment: comment.id });
  } catch (error) {
    if (before) change(key, () => before);
    throw error;
  }
}

/** Records that `sent` went to the agent in a message. */
export async function markSent(
  threadId: string,
  id: string,
  sent: readonly ArtifactComment[],
): Promise<void> {
  const key = keyOf(threadId, id);
  const at = new Date().toISOString();
  const ids = new Set(sent.map((comment) => comment.id));
  change(key, (comments) =>
    comments.map((each) => (ids.has(each.id) && !each.sentAt ? { ...each, sentAt: at } : each)),
  );
  const saved = await workflow<ArtifactComment[]>(threadId, 'sent_artifact_comments', {
    id,
    comments: [...ids],
  });
  const byId = new Map(saved.map((comment) => [comment.id, comment]));
  change(key, (comments) => comments.map((each) => byId.get(each.id) ?? each));
}

/** One line of `text`, at most `limit` characters, for a short mention of it. */
export function excerpt(text: string, limit = 80): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > limit ? `${line.slice(0, limit - 1).trimEnd()}…` : line;
}

/**
 * The message that hands `comments` on document `title` (`id`) to its
 * thread's agent: each comment with the passage it quotes and its id, for
 * the agent's `add_comment` (as a reply) and `resolve_comment`.
 */
export function commentsMessage(
  title: string,
  id: string,
  revision: number,
  comments: readonly ArtifactComment[],
  all: readonly ArtifactComment[] = comments,
): string {
  const one = comments.length === 1;
  const byId = new Map(all.map((comment) => [comment.id, comment]));
  const lines = [
    `${one ? 'A comment' : `${comments.length} comments`} on “${title}” (document ${id}, version ${revision}):`,
    '',
  ];
  for (const comment of comments) {
    const answered = comment.replyTo ? byId.get(comment.replyTo) : undefined;
    if (comment.author === 'agent' && comment.byThread)
      lines.push(`From the agent of thread ${comment.byThread}, reviewing:`);
    if (answered) lines.push(`In reply to “${excerpt(answered.text)}” (comment ${answered.id}):`);
    const target = elementTarget((answered ?? comment).anchor);
    if (target) {
      lines.push(`HTML element on version ${target.revision} (rendered CSS path): ${target.path}`);
      if (target.preview) lines.push(`> ${target.preview}`);
      if (target.revision !== revision)
        lines.push(
          'The page has changed. Check the target against the current HTML before editing.',
        );
    } else if (!answered && comment.anchor)
      lines.push(
        ...comment.anchor.exact
          .trim()
          .split('\n')
          .map((line) => `> ${line}`),
        '',
      );
    lines.push(comment.text.trim(), `(comment ${comment.id})`, '');
  }
  lines.push(
    one
      ? 'Please handle it, then reply to the comment and resolve it.'
      : 'Please handle them, then reply to each comment and resolve it.',
  );
  return lines.join('\n');
}

/** The text of the selection in `root` as a comment's anchor, if the selection lies in it. */
export function selectionAnchor(root: HTMLElement): CommentAnchor | undefined {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return undefined;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return undefined;
  const exact = selection.toString().trim();
  if (!exact) return undefined;
  const before = document.createRange();
  before.selectNodeContents(root);
  before.setEnd(range.startContainer, range.startOffset);
  const after = document.createRange();
  after.selectNodeContents(root);
  after.setStart(range.endContainer, range.endOffset);
  const prefix = before.toString().slice(-CONTEXT);
  const suffix = after.toString().slice(0, CONTEXT);
  return { exact, ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}) };
}

/** How many characters `a` and `b` share, counting from the ends where they meet the passage. */
function shared(a: string, b: string, fromEnd: boolean): number {
  let count = 0;
  const length = Math.min(a.length, b.length);
  while (count < length) {
    const x = fromEnd ? a[a.length - 1 - count] : a[count];
    const y = fromEnd ? b[b.length - 1 - count] : b[count];
    if (x !== y) break;
    count++;
  }
  return count;
}

/**
 * Where `anchor` is in `root` now, as a range: of every place its text
 * appears, the one whose surroundings best match its prefix and suffix.
 * Undefined when the text is no longer there.
 */
export function findAnchor(root: HTMLElement, anchor: CommentAnchor): Range | undefined {
  // White space is left out on both sides: a selection reads paragraph
  // breaks as new lines that the page's text may not hold at all.
  const squash = (value: string) => value.replace(/\s+/g, '');
  const exact = squash(anchor.exact);
  if (!exact) return undefined;
  // The text of `root` without white space, and where each character came from.
  const nodes: { node: Text; offset: number }[] = [];
  let text = '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const value = node.data;
    for (let index = 0; index < value.length; index++) {
      if (/\s/.test(value[index])) continue;
      text += value[index];
      nodes.push({ node, offset: index });
    }
  }
  let best: { at: number; score: number } | undefined;
  const prefix = squash(anchor.prefix ?? '');
  const suffix = squash(anchor.suffix ?? '');
  for (let at = text.indexOf(exact); at >= 0; at = text.indexOf(exact, at + 1)) {
    const score =
      shared(text.slice(Math.max(0, at - prefix.length), at), prefix, true) +
      shared(text.slice(at + exact.length, at + exact.length + suffix.length), suffix, false);
    if (!best || score > best.score) best = { at, score };
  }
  if (!best) return undefined;
  const start = nodes[best.at];
  const end = nodes[best.at + exact.length - 1];
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset + 1);
  return range;
}

/** Forgets every read comment, for tests. */
export function resetCommentsForTest() {
  entries.clear();
  reads.clear();
  generations.clear();
}
