// @vitest-environment jsdom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { workflow } from '../src/api';
import {
  commentsMessage,
  conversations,
  findAnchor,
  resetCommentsForTest,
  selectionAnchor,
  type ArtifactComment,
} from '../src/artifactComments';
import { CommentsPanel, CommentsTrigger, unsentComments } from '../src/ArtifactComments';
import type { CommentDraft } from '../src/ArtifactComments';
import { ThreadTitles } from '../src/hooks';
import { submit } from '../src/outbox';
import type { EditorCommands } from '../src/editorCommands';
import type { Artifact, Thread } from '../src/types';

vi.mock('../src/api', () => ({ workflow: vi.fn() }));
vi.mock('../src/outbox', async (original) => ({
  ...(await original<typeof import('../src/outbox')>()),
  submit: vi.fn(),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('../src/report', async (original) => ({
  ...(await original<typeof import('../src/report')>()),
  report: vi.fn().mockResolvedValue(undefined),
}));
// Markdown is parsed in a worker, which jsdom has not: parse it here.
vi.mock('../src/markdownParser', async () => {
  const { parseMarkdownTree } = await import('../src/markdownTree');
  return {
    cachedDocumentMarkdown: () => undefined,
    parseDocumentMarkdown: async (text: string, active: () => boolean) =>
      active() ? parseMarkdownTree(text) : undefined,
  };
});

const doc = { id: 'doc', title: 'Release notes', revision: 2 };

const comment = (fields: Partial<ArtifactComment> & { id: string }): ArtifactComment => ({
  artifactId: 'doc',
  threadId: 'thread',
  revision: 2,
  author: 'user',
  text: 'A comment.',
  at: '2026-12-18T09:00:00Z',
  ...fields,
});

/** Two open conversations, one with the agent's reply and one from a reviewing thread, and one resolved. */
const kept: ArtifactComment[] = [
  comment({
    id: 'c1',
    text: 'Say how many thumbnails it shows.',
    anchor: { exact: 'a gallery of thumbnails', prefix: 'shows them as ', suffix: '.' },
    resolved: false,
    sentAt: '2026-12-18T09:10:00Z',
  }),
  comment({ id: 'c1r', author: 'agent', text: 'It keeps 24 live.', replyTo: 'c1' }),
  comment({ id: 'c2', text: 'Link the dashboard.', resolved: false }),
  comment({
    id: 'c3',
    author: 'agent',
    byThread: 'reviewer',
    text: 'Lead with what users can do.',
    resolved: false,
  }),
  comment({ id: 'c4', text: 'Typo in the title.', resolved: true, resolvedBy: 'agent' }),
];

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  resetCommentsForTest();
  vi.mocked(workflow).mockReset();
  vi.mocked(submit).mockReset();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function click(element: Element | null | undefined) {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
}

const button = (scope: ParentNode, name: string) =>
  [...scope.querySelectorAll('button')].find(
    (candidate) =>
      candidate.getAttribute('aria-label') === name || candidate.textContent?.trim() === name,
  );

/** Types `text` into `box` as React sees typing. */
async function type(box: HTMLTextAreaElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function press(target: Element, key: string) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

/** Renders the panel with `draft` kept in state as `PlanPane` keeps it. */
async function panel(
  options: { draft?: CommentDraft; pageSelection?: string; sendBlocked?: string } = {},
) {
  const onClose = vi.fn();
  const onLocate = vi.fn(() => true as boolean | undefined);
  let draft = options.draft;
  const render = () =>
    root.render(
      <ThreadTitles.Provider value={{ reviewer: 'Review the release' }}>
        <CommentsPanel
          threadId="thread"
          document={doc}
          draft={draft}
          onDraft={(next) => {
            draft = next;
            render();
          }}
          pageSelection={options.pageSelection}
          sendBlocked={options.sendBlocked}
          onLocate={onLocate}
          onClose={onClose}
        />
      </ThreadTitles.Provider>,
    );
  await act(async () => render());
  return { onClose, onLocate };
}

const cards = () =>
  [...container.querySelectorAll('.comments-list > .comment-card')].map((card) =>
    card.getAttribute('data-comment'),
  );

it('lists open conversations with their replies, and resolved ones on request', async () => {
  vi.mocked(workflow).mockResolvedValue(kept);
  await panel();
  expect(workflow).toHaveBeenCalledWith('thread', 'artifact_comments', { id: 'doc' });
  expect(cards()).toEqual(['c1', 'c2', 'c3']);
  expect(container.querySelector('.comments-count')?.textContent).toBe('3');
  const first = container.querySelector('[data-comment="c1"]')!;
  expect(first.querySelector('.comment-quote')?.textContent).toBe('a gallery of thumbnails');
  expect(first.querySelector('.comment-replies')?.textContent).toContain('It keeps 24 live.');
  expect(first.textContent).toContain('Sent to agent');
  // Another thread's agent signs its review with that thread's title.
  expect(container.querySelector('[data-comment="c3"] .comment-reviewer')?.textContent).toBe(
    'Review the release',
  );
  // Only the user's own comments can be deleted.
  expect(button(container.querySelector('[data-comment="c3"]')!, 'Delete')).toBeUndefined();

  await click(button(container, 'Resolved 1'));
  expect(cards()).toEqual(['c4']);
  expect(container.textContent).toContain('Resolved by agent');
  expect(button(container, 'Reopen')).toBeTruthy();
});

it('shows a new comment at once and keeps its text when saving fails', async () => {
  let save: { resolve(value: ArtifactComment): void; reject(error: Error): void } | undefined;
  vi.mocked(workflow).mockImplementation(async (_thread, operation) => {
    if (operation === 'artifact_comments') return [];
    if (operation === 'comment_artifact')
      return new Promise((resolve, reject) => (save = { resolve, reject }));
    throw new Error(`unexpected ${operation}`);
  });
  await panel({ pageSelection: 'deploy dashboard' });
  expect(container.textContent).toContain('Select text in the document to comment on it.');

  await click(button(container, 'Comment on “deploy dashboard”'));
  const box = container.querySelector<HTMLTextAreaElement>('.comment-composer textarea')!;
  expect(document.activeElement).toBe(box);
  expect(container.querySelector('.comment-composer .comment-quote')?.textContent).toBe(
    'deploy dashboard',
  );
  await type(box, 'Link it here.');
  await press(box, 'Enter');
  expect(workflow).toHaveBeenCalledWith('thread', 'comment_artifact', {
    id: 'doc',
    text: 'Link it here.',
    anchor: { exact: 'deploy dashboard' },
  });
  // Pending: shown with no actions until the host has it.
  const pending = container.querySelector('.comment-card')!;
  expect(pending.textContent).toContain('Saving…');
  expect(pending.querySelector('.comment-actions')).toBeNull();
  expect(container.querySelector('.comment-composer')).toBeNull();

  await act(async () => save!.reject(new Error('The host is offline')));
  expect(container.querySelector('.comment-card')).toBeNull();
  const again = container.querySelector<HTMLTextAreaElement>('.comment-composer textarea')!;
  expect(again.value).toBe('Link it here.');
  expect(container.querySelector('.comment-composer [role="alert"]')?.textContent).toBe(
    'The host is offline',
  );

  await press(again, 'Enter');
  await act(async () =>
    save!.resolve(
      comment({
        id: 'saved',
        text: 'Link it here.',
        anchor: { exact: 'deploy dashboard' },
        resolved: false,
      }),
    ),
  );
  expect(cards()).toEqual(['saved']);
  expect(container.textContent).toContain('1 comment not sent');
});

it('replies, resolves, and deletes after asking', async () => {
  vi.mocked(workflow).mockImplementation(async (_thread, operation, input) => {
    const asked = input as { comment?: string; resolved?: boolean; text?: string };
    if (operation === 'artifact_comments') return kept;
    if (operation === 'comment_artifact')
      return comment({ id: 'r', text: asked.text!, replyTo: 'c2' });
    if (operation === 'resolve_artifact_comment')
      return { ...kept.find(({ id }) => id === asked.comment)!, resolved: asked.resolved };
    if (operation === 'delete_artifact_comment') return { deleted: 1 };
    throw new Error(`unexpected ${operation}`);
  });
  await panel();
  const second = () => container.querySelector('[data-comment="c2"]')!;

  await click(button(second(), 'Reply'));
  const box = second().querySelector<HTMLTextAreaElement>('textarea')!;
  await type(box, 'Done, see below.');
  await click(button(second(), 'Reply'));
  expect(workflow).toHaveBeenCalledWith('thread', 'comment_artifact', {
    id: 'doc',
    text: 'Done, see below.',
    reply_to: 'c2',
  });
  expect(second().querySelector('.comment-replies')?.textContent).toContain('Done, see below.');

  await click(button(second(), 'Resolve'));
  expect(workflow).toHaveBeenCalledWith('thread', 'resolve_artifact_comment', {
    id: 'doc',
    comment: 'c2',
    resolved: true,
  });
  expect(cards()).toEqual(['c1', 'c3']);

  const first = () => container.querySelector('[data-comment="c1"]')!;
  await click(button(first(), 'Delete'));
  expect(first().textContent).toContain('Delete this comment and its replies?');
  await click(button(first(), 'Keep'));
  expect(workflow).not.toHaveBeenCalledWith('thread', 'delete_artifact_comment', expect.anything());
  await click(button(first(), 'Delete'));
  await click(first().querySelector('.comment-actions.confirm .danger'));
  expect(workflow).toHaveBeenCalledWith('thread', 'delete_artifact_comment', {
    id: 'doc',
    comment: 'c1',
  });
  expect(cards()).toEqual(['c3']);
});

it('sends the comments not yet sent to the agent in one message', async () => {
  vi.mocked(workflow).mockImplementation(async (_thread, operation, input) => {
    if (operation === 'artifact_comments') return kept;
    if (operation === 'sent_artifact_comments') {
      const ids = (input as { comments: string[] }).comments;
      return kept
        .filter(({ id }) => ids.includes(id))
        .map((each) => ({ ...each, sentAt: '2026-12-19T12:00:00Z' }));
    }
    throw new Error(`unexpected ${operation}`);
  });
  vi.mocked(submit).mockResolvedValue(undefined);
  await panel();
  expect(container.textContent).toContain('2 comments not sent');

  await click(button(container, 'Send to agent'));
  const [sent] = vi.mocked(submit).mock.calls[0];
  expect(sent).toMatchObject({ threadId: 'thread', delivery: 'queue', attachments: [] });
  expect(sent.prompt).toBe(commentsMessage('Release notes', 'doc', 2, [kept[2], kept[3]], kept));
  expect(sent.prompt).toContain('(comment c2)');
  expect(sent.prompt).toContain('From the agent of thread reviewer, reviewing:');
  expect(workflow).toHaveBeenCalledWith('thread', 'sent_artifact_comments', {
    id: 'doc',
    comments: ['c2', 'c3'],
  });
  expect(container.querySelector('.comments-send')).toBeNull();
  expect(container.querySelector('[data-comment="c2"]')?.textContent).toContain('Sent to agent');
});

it('keeps unsent comments when the message cannot go, and waits while sending is blocked', async () => {
  vi.mocked(workflow).mockResolvedValue(kept);
  vi.mocked(submit).mockRejectedValue(new Error('The thread was deleted'));
  await panel();
  await click(button(container, 'Send to agent'));
  expect(container.querySelector('.comments-send [role="alert"]')?.textContent).toBe(
    'The thread was deleted',
  );
  expect(container.textContent).toContain('2 comments not sent');
  expect(workflow).not.toHaveBeenCalledWith('thread', 'sent_artifact_comments', expect.anything());

  await act(async () => root.unmount());
  root = createRoot(container);
  await panel({ sendBlocked: 'This thread was deleted' });
  expect(button(container, 'Send to agent')?.disabled).toBe(true);
});

it('closes on Escape, but Escape in a comment box cancels only the comment', async () => {
  vi.mocked(workflow).mockResolvedValue([]);
  const { onClose } = await panel({ draft: {} });
  const box = container.querySelector('textarea')!;
  await press(box, 'Escape');
  expect(onClose).not.toHaveBeenCalled();
  expect(container.querySelector('textarea')).toBeNull();
  await press(container.querySelector('.comments-panel')!, 'Escape');
  expect(onClose).toHaveBeenCalled();
});

it('says so on a host that predates comments, and the button steps aside', async () => {
  vi.mocked(workflow).mockRejectedValue(
    new Error('Unknown River Pilot operation: artifact_comments'),
  );
  await act(async () =>
    root.render(
      <>
        <CommentsTrigger threadId="thread" id="doc" open={false} onToggle={() => {}} />
        <CommentsPanel
          threadId="thread"
          document={doc}
          onDraft={() => {}}
          onLocate={() => true}
          onClose={() => {}}
        />
      </>,
    ),
  );
  expect(container.querySelector('.comments-trigger')).toBeNull();
  expect(container.textContent).toContain('This thread’s host keeps no comments yet.');
  expect(container.querySelector('.comments-new')).toBeNull();
});

it('counts open conversations on its button', async () => {
  vi.mocked(workflow).mockResolvedValue(kept);
  await act(async () =>
    root.render(<CommentsTrigger threadId="thread" id="doc" open onToggle={() => {}} />),
  );
  const trigger = container.querySelector('.comments-trigger')!;
  expect(trigger.getAttribute('aria-label')).toBe('Comments, 3 open');
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  expect(trigger.textContent).toBe('3');
});

it('groups replies under their comments and finds which comments are unsent', () => {
  expect(conversations(kept).map(({ comment, replies }) => [comment.id, replies.length])).toEqual([
    ['c1', 1],
    ['c2', 0],
    ['c3', 0],
    ['c4', 0],
  ]);
  // Not the agent's reply in this thread, not the sent one, not the resolved one.
  expect(unsentComments(kept).map(({ id }) => id)).toEqual(['c2', 'c3']);
  expect(
    unsentComments([...kept, comment({ id: 'p', pending: true, resolved: false })]).map(
      ({ id }) => id,
    ),
  ).toEqual(['c2', 'c3']);
});

it('quotes the passage, or the comment replied to, in the message', () => {
  const reply = comment({ id: 'u', text: 'Make it 12.', replyTo: 'c1' });
  expect(commentsMessage('Release notes', 'doc', 2, [kept[0], reply], [...kept, reply])).toBe(
    [
      '2 comments on “Release notes” (document doc, version 2):',
      '',
      '> a gallery of thumbnails',
      '',
      'Say how many thumbnails it shows.',
      '(comment c1)',
      '',
      'In reply to “Say how many thumbnails it shows.” (comment c1):',
      'Make it 12.',
      '(comment u)',
      '',
      'Please handle them, then reply to each comment and resolve it.',
    ].join('\n'),
  );
  expect(commentsMessage('Release notes', 'doc', 2, [kept[2]])).toContain(
    'Please handle it, then reply to the comment and resolve it.',
  );
});

it('anchors a selection with its surroundings and finds the right occurrence again', () => {
  const page = document.createElement('article');
  page.innerHTML =
    '<p>Checkout fails. See the dashboard.</p>\n<ul><li>Search fails.</li><li>Checkout fails.   Again.</li></ul>';
  document.body.append(page);
  const second = page.querySelectorAll('li')[1].firstChild as Text;
  const range = document.createRange();
  range.setStart(second, 0);
  range.setEnd(second, 'Checkout fails.'.length);
  document.getSelection()!.removeAllRanges();
  document.getSelection()!.addRange(range);

  const anchor = selectionAnchor(page)!;
  expect(anchor.exact).toBe('Checkout fails.');
  expect(anchor.prefix?.endsWith('Search fails.')).toBe(true);
  expect(anchor.suffix?.startsWith('   Again.')).toBe(true);

  // The second occurrence, by its surroundings, though white space differs.
  const found = findAnchor(page, { ...anchor, suffix: ' Again.' })!;
  expect(found.startContainer).toBe(second);
  expect(found.toString()).toBe('Checkout fails.');
  // With no surroundings, the first.
  expect(findAnchor(page, { exact: 'Checkout fails.' })!.startContainer).toBe(
    page.querySelector('p')!.firstChild,
  );
  // Across elements, ignoring the line break between them.
  expect(findAnchor(page, { exact: 'dashboard. Search' })?.toString()).toBe('dashboard.\nSearch');
  expect(findAnchor(page, { exact: 'Billing fails.' })).toBeUndefined();

  // A selection outside the root is not an anchor in it.
  const outside = document.createElement('p');
  outside.textContent = 'Elsewhere';
  document.body.append(outside);
  document.getSelection()!.selectAllChildren(outside);
  expect(selectionAnchor(page)).toBeUndefined();
  page.remove();
  outside.remove();
});

it('opens from the document’s Comments button and hands focus back on Escape', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.mocked(workflow).mockImplementation(async (_thread, operation) => {
    if (operation === 'artifact_comments') return kept;
    throw new Error(`unexpected ${operation}`);
  });
  const { PlanPane } = await import('../src/PlanPane');
  const actions = document.createElement('div');
  document.body.append(actions);
  const plan = {
    id: 'doc',
    threadId: 'thread',
    kind: 'brief',
    title: 'Release notes',
    summary: '',
    text: '# Release notes\n\nThe library shows them as a gallery of thumbnails.',
    revision: 2,
    at: '2026-12-18T10:20:00Z',
  } as Artifact;
  await act(async () =>
    root.render(
      <PlanPane
        plan={plan}
        thread={{ id: 'thread', cwd: '/repo', status: 'idle' } as Thread}
        commands={createRef<EditorCommands>()}
        viewActions={actions}
        view={() => {}}
        saved={() => {}}
        trashed={() => {}}
        changed={() => {}}
        openPalette={() => {}}
      />,
    ),
  );
  await act(async () => vi.dynamicImportSettled());

  const trigger = button(actions, 'Comments, 3 open')!;
  await click(trigger);
  const opened = container.querySelector('.comments-panel')!;
  expect(document.activeElement).toBe(opened);
  expect(cards()).toEqual(['c1', 'c2', 'c3']);
  await press(opened, 'Escape');
  expect(container.querySelector('.comments-panel')).toBeNull();
  expect(document.activeElement).toBe(trigger);
  actions.remove();
});
