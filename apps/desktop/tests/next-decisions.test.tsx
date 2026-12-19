// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { workflow } from '../src/api';
import { classifyLink } from '../src/linkClassifier';
import { markdownUrl } from '../src/markdownTree';
import { askChief, send } from '../src/next/data/actions';
import { justDecided, resetDecisions, type Decision } from '../src/next/data/decisions';
import type { Project } from '../src/next/data/model';
import { currentPlace, resetPlace } from '../src/next/data/route';
import { appStore } from '../src/next/data/store';
import { DecisionCard, DecisionsTab } from '../src/next/pages/Decisions';
import type { Thread } from '../src/types';

vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn(), workflow: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/next/data/actions', () => ({ send: vi.fn(async () => {}), askChief: vi.fn() }));
vi.mock('../src/openLink', () => ({
  openWebUrl: vi.fn(async () => {}),
  safeWebUrl: (url?: string) => url,
}));

function thread(id: string, patch: Partial<Thread> = {}): Thread {
  return {
    id,
    title: id,
    cwd: '/home/dev/Projects/web',
    model: '',
    effort: '',
    window: 0,
    contextWindow: null,
    instructions: '',
    placement: 'active',
    hold: '',
    position: 0,
    draft: '',
    document: '',
    scroll: 0,
    status: 'idle',
    unread: false,
    untitled: false,
    queuePaused: false,
    warp: null,
    ...patch,
  };
}

const chief = thread('chief', { title: 'Chief of Staff', delegate: true, persistent: {} as never });
const review = thread('review', { title: 'Review the retries' });
const dark = thread('dark', { title: 'Dark mode' });
const project: Project = {
  key: 'cwd:/home/dev/Projects/web',
  name: 'web',
  warp: null,
  cwd: '/home/dev/Projects/web',
  roots: [
    { thread: review, children: [] },
    { thread: dark, children: [] },
  ],
  hue: 0,
};
const minutes = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
const decision = (fields: Partial<Decision> & Pick<Decision, 'id' | 'title'>): Decision => ({
  at: minutes(30),
  threadId: dark.id,
  threadTitle: dark.title,
  by: 'agent',
  why: 'Because.',
  refs: [],
  ...fields,
});
let listed: Decision[] = [];

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // jsdom lays nothing out.
  Element.prototype.scrollIntoView = vi.fn();
  resetDecisions();
  resetPlace({ page: 'project', key: project.key });
  appStore.set({ threads: [chief, review, dark], repoUrls: {} });
  listed = [
    decision({
      id: 'sent-back',
      at: minutes(10),
      threadId: review.id,
      threadTitle: review.title,
      title: 'Sent the retry fix back',
      why: 'A retry could charge twice.',
      under: 'Reviewers send work back on their own.',
      refs: ['https://github.com/acme/web/pull/41', '8a4f21c9'],
    }),
    decision({
      id: 'system-theme',
      at: minutes(20),
      title: 'Followed the system theme',
      undo: 'It starts in light mode again.',
    }),
    decision({
      id: 'need:lodash',
      need: 'lodash',
      at: minutes(40),
      by: 'you',
      where: 'needs',
      title: 'Upgrade lodash now?',
      result: 'Upgrade now',
    }),
    decision({
      id: 'second-review',
      at: minutes(60),
      threadId: chief.id,
      threadTitle: chief.title,
      title: 'Started a second review',
      about: [review.id],
    }),
  ];
  vi.mocked(workflow).mockImplementation((async (
    _thread: string,
    operation: string,
    input: { threads?: string[]; ids?: string[] },
  ) => {
    if (operation !== 'decisions') throw new Error(`unexpected ${operation}`);
    return {
      decisions: listed.filter(
        (each) =>
          (!input.threads ||
            input.threads.includes(each.threadId) ||
            !!each.about?.some((id) => input.threads!.includes(id))) &&
          (!input.ids || input.ids.includes(each.id)),
      ),
    };
  }) as typeof workflow);
  vi.mocked(send).mockClear();
  vi.mocked(askChief).mockClear();
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  react(() => root.unmount());
  host.remove();
});

async function render(node: React.ReactNode) {
  await react(async () => {
    root.render(node);
  });
  await react(async () => {
    await Promise.resolve();
  });
}

const rows = () => [...host.querySelectorAll('.dc-row b')].map((title) => title.textContent);
const button = (name: string | RegExp) =>
  [...host.querySelectorAll('button')].find((each) =>
    typeof name === 'string'
      ? each.textContent?.trim() === name
      : name.test(each.textContent ?? ''),
  ) as HTMLButtonElement;
const click = (element: Element) =>
  react(async () => {
    (element as HTMLElement).click();
    await Promise.resolve();
  });

it('lists a project’s decisions, newest first, with who made each and a filter by who', async () => {
  await render(<DecisionsTab project={project} />);
  expect(workflow).toHaveBeenCalledWith('', 'decisions', {
    threads: ['dark', 'review'],
    limit: 200,
  });
  expect(rows()).toEqual([
    'Sent the retry fix back',
    'Followed the system theme',
    'Upgrade lodash now?',
    'Started a second review',
  ]);
  const by = [...host.querySelectorAll('.dc-by')].map((each) => each.textContent);
  expect(by).toEqual([
    'Review the retries, under your orders',
    'Dark mode, under your orders',
    'You, in Needs you',
    'Chief of Staff, under your orders',
  ]);
  expect(host.querySelector('.dc .badge.ok')?.textContent).toBe('Upgrade now');
  expect(button(/^All · 4/).getAttribute('aria-pressed')).toBe('true');

  await click(button(/^By you · 1/));
  expect(rows()).toEqual(['Upgrade lodash now?']);
  await click(button(/^By agents · 3/));
  expect(rows()).toHaveLength(3);

  // Nothing to search here: the Chief finds one from a question.
  expect(host.querySelector('input')).toBeNull();
  await click(button('Ask your Chief of Staff'));
  expect(askChief).toHaveBeenCalledWith(chief, 'In web, why did ');
});

it('opens a row in place with its orders, what it rests on, and Undo only where it can be undone', async () => {
  await render(<DecisionsTab project={project} />);
  const first = host.querySelector<HTMLButtonElement>('[data-decision="sent-back"]')!;
  await click(first);
  expect(first.getAttribute('aria-expanded')).toBe('true');
  const more = document.getElementById(first.getAttribute('aria-controls')!)!;
  expect(more.textContent).toContain('Reviewers send work back on their own.');
  expect(more.querySelector('.pr-reference')?.textContent).toBe('#41');
  expect(more.querySelector('.commit-link')?.textContent).toBe('8a4f21c');
  expect(button('Undo')).toBeUndefined();

  const theme = host.querySelector<HTMLButtonElement>('[data-decision="system-theme"]')!;
  await click(theme);
  expect(first.getAttribute('aria-expanded')).toBe('false');
  await click(button('Undo'));
  expect(send).toHaveBeenCalledWith(
    { id: 'dark' },
    expect.stringContaining('“Followed the system theme”: It starts in light mode again.'),
  );
  expect(vi.mocked(send).mock.calls[0][1]).toContain('undoes system-theme');
  expect(host.querySelector('[role="status"]')?.textContent).toContain(
    'Asked Dark mode to undo it.',
  );
  expect(button('Undo')).toBeUndefined();

  await click(button(/^Open the thread/));
  expect(currentPlace().route).toEqual({ page: 'thread', id: 'dark' });
});

it('shows a decision made in Needs you at once, then the host’s own record of it', async () => {
  await render(<DecisionsTab project={project} />);
  await react(async () => {
    justDecided(
      { id: 'flag', threadId: review.id, title: 'Ship behind a flag?', threadTitle: review.title },
      { q: { selected: ['Behind a flag'], text: 'Safer.' } },
    );
  });
  expect(rows()[0]).toBe('Ship behind a flag?');
  expect(host.querySelector('.dc time')?.textContent).toBe('Just now');
  expect(host.querySelector('.dc .badge.ok')?.textContent).toBe('Behind a flag');
  expect(host.querySelector('.dc .dc-why')?.textContent).toBe('Safer.');

  // A skipped card decided nothing.
  const none = justDecided(
    { id: 'skip', threadId: review.id, title: 'Skipped', threadTitle: review.title },
    { q: { selected: [], text: '', skipped: true } },
  );
  none();
  expect(rows()).not.toContain('Skipped');

  // Once the host lists it, the list has it once.
  listed = [
    decision({
      id: 'need:flag',
      by: 'you',
      where: 'needs',
      threadId: review.id,
      title: 'Ship behind a flag?',
      result: 'Behind a flag',
      at: minutes(0),
    }),
    ...listed,
  ];
  await render(null);
  await render(<DecisionsTab project={project} />);
  expect(rows().filter((title) => title === 'Ship behind a flag?')).toHaveLength(1);
});

it('says what lands in an empty project, and offers Show all when a filter is empty', async () => {
  listed = [];
  await render(<DecisionsTab project={project} />);
  expect(host.textContent).toContain(
    'No decisions yet. When you decide something for web in Needs you, or an agent decides under your orders, it lands here with its reason.',
  );
  listed = [decision({ id: 'only', title: 'Only an agent’s' })];
  await render(null);
  await render(<DecisionsTab project={project} />);
  await click(button(/^By you · 0/));
  expect(host.textContent).toContain('None by you in web yet.');
  await click(button('Show all'));
  expect(rows()).toEqual(['Only an agent’s']);
});

it('opens the decision an answer pointed to, and focuses it', async () => {
  await render(<DecisionsTab project={project} focus="system-theme" />);
  const row = host.querySelector<HTMLButtonElement>('[data-decision="system-theme"]')!;
  expect(row.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(row);
});

it('shows a decision an answer links as a card that opens it in its project', async () => {
  expect(classifyLink('decision:system-theme')).toEqual({ kind: 'decision', id: 'system-theme' });
  expect(classifyLink('decision:need:lodash')).toEqual({ kind: 'decision', id: 'need:lodash' });
  expect(markdownUrl('decision:system-theme', 'href')).toBe('decision:system-theme');

  await render(<DecisionCard id="second-review" label="the words" projects={[project]} />);
  expect(workflow).toHaveBeenLastCalledWith('', 'decisions', {
    ids: ['second-review'],
    limit: 1,
  });
  const card = host.querySelector('.dref')!;
  expect(card.querySelector('b')?.textContent).toBe('Started a second review');
  expect(card.textContent).toContain('Chief of Staff, under your orders');
  expect(card.textContent).toContain('· web');
  await click(button('Open in web’s decisions'));
  expect(currentPlace().route).toEqual({
    page: 'project',
    key: project.key,
    tab: 'decisions',
    decision: 'second-review',
  });

  listed = [];
  await render(<DecisionCard id="gone" label="the words" projects={[project]} />);
  expect(host.textContent).toBe('the words');
});
