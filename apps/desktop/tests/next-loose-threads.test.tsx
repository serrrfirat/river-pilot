// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, workflow } from '../src/api';
import type { HumanNeed } from '../src/NeedsYou';
import { looseOf, projectsOf, type Project } from '../src/next/data/model';
import {
  moveIntoProject,
  settleJoining,
  useJoining,
  withJoining,
} from '../src/next/data/moveThread';
import { offerUndo } from '../src/next/data/projectClose';
import { currentPlace, resetPlace } from '../src/next/data/route';
import { appStore } from '../src/next/data/store';
import { NoProject } from '../src/next/pages/NoProject';
import { Rail } from '../src/next/rail/Rail';
import type { Thread, Warp } from '../src/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/api', () => ({
  act: vi.fn(async () => null),
  backend: vi.fn(async () => null),
  workflow: vi.fn(),
}));

const HOME = '/home/dev/Projects';
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function thread(id: string, patch: Partial<Thread> = {}): Thread {
  return {
    id,
    title: id,
    cwd: HOME,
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

const launch: Warp = { id: 'w1', name: 'Launch', color: 2 };
const threads = [
  thread('quick', { title: 'What does EADDRINUSE mean?' }),
  thread('busy', { title: 'Summarize the incidents', status: 'running', position: 1 }),
  thread('app', { title: 'Fix the login form', cwd: `${HOME}/app` }),
  thread('shipping', { title: 'Ship the beta', warp: 'w1' }),
];
const sources = { threads, warps: [launch], repoUrls: {} };
const loose = looseOf(sources, undefined, HOME);
const projects = projectsOf(sources, undefined, HOME);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  appStore.set({ notices: [], alerts: {}, threads });
  resetPlace({ page: 'chief' });
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  react(() => root.unmount());
  host.remove();
  localStorage.clear();
  offerUndo(null);
  vi.mocked(act).mockClear();
  vi.mocked(workflow).mockReset();
});

const button = (label: string) =>
  host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const looseRows = () =>
  [...host.querySelectorAll('.tg-free .tr-t')].map((each) => each.textContent);
const renderRail = (needs: HumanNeed[] = []) =>
  react(() =>
    root.render(
      <Rail projects={projects} crew={[]} loose={loose} needs={needs} closed={[]} away={false} />,
    ),
  );

it('lists the threads in no project after the projects, each on its own row', () => {
  renderRail();
  const tree = host.querySelector('.rail-tree')!;
  const parts = [...tree.children].map((each) =>
    each.classList.contains('tgp')
      ? each.getAttribute('aria-label')
      : each.classList.contains('tg-free')
        ? 'Threads'
        : each.classList.contains('tg-start')
          ? 'Start'
          : '?',
  );
  expect(parts).toEqual(['Launch', 'app', 'Start', 'Threads']);
  expect(looseRows()).toEqual(['What does EADDRINUSE mean?', 'Summarize the incidents']);
  // Each is its own row, closed from it as any thread is.
  expect(button('Close What does EADDRINUSE mean?')).not.toBeNull();
});

it('folds them as a card folds, keeping what needs you, and opens while one is on screen', () => {
  renderRail([{ id: 'n', threadId: 'quick' }] as unknown as HumanNeed[]);
  const fold = host.querySelector<HTMLButtonElement>('.tg-fb')!;
  expect(fold.getAttribute('aria-expanded')).toBe('true');
  react(() => fold.click());
  expect(looseRows()).toEqual([]);
  expect(host.querySelector('.tg-free .tg-ct')?.getAttribute('aria-label')).toBe(
    '1 needs you, 1 working',
  );
  expect(JSON.parse(localStorage.getItem('river-pilot-next-folded')!)).toEqual(['loose']);

  // A thread of theirs on screen shows them, as a new one opened from ⌘N is.
  react(() => resetPlace({ page: 'thread', id: 'busy' }));
  renderRail();
  expect(looseRows()).toEqual(['What does EADDRINUSE mean?', 'Summarize the incidents']);
});

it('starts a new thread in no project from its +, in the projects folder', async () => {
  appStore.set({ config: { ...appStore.get().config, defaultWorkspace: HOME } });
  vi.mocked(workflow).mockImplementation(async (id) => thread(id));
  renderRail();
  await react(async () => button('New thread in no project')!.click());
  const [id, operation, input] = vi.mocked(workflow).mock.calls[0];
  expect(operation).toBe('create');
  expect(input).toMatchObject({ title: 'New thread', untitled: true, cwd: HOME });
  expect(input).not.toHaveProperty('warp', expect.anything());
  expect(currentPlace().route).toEqual({ page: 'thread', id });
});

it('moves a thread into a named project from its header at once, and Undo takes it out', async () => {
  const quick = threads[0];
  await react(async () => root.render(<NoProject thread={quick} projects={projects} />));
  const opener = host.querySelector<HTMLButtonElement>('.np-b')!;
  expect(opener.textContent).toBe('No project');
  react(() => opener.click());
  const items = [...document.querySelectorAll<HTMLButtonElement>('.np-pop [role="menuitem"]')];
  expect(items.map((item) => item.textContent)).toEqual(['Launch1 thread', 'app1 thread']);
  expect(document.activeElement).toBe(items[0]);

  await react(async () => items[0].click());
  expect(document.querySelector('.np-pop')).toBeNull();
  expect(act).toHaveBeenCalledWith({ action: 'assign_warp', id: 'quick', warp: 'w1' });
  // It shows in the project from the frame it moves, before the host says so.
  expect(appStore.get().threads.find((each) => each.id === 'quick')?.warp).toBe('w1');

  // The sidebar's Undo takes it out again.
  renderUndo();
  expect(host.querySelector('.rail-undo')?.textContent).toBe('Moved to LaunchUndo');
  await react(async () => host.querySelector<HTMLButtonElement>('.rail-undo button')!.click());
  expect(act).toHaveBeenLastCalledWith({ action: 'assign_warp', id: 'quick', warp: null });
});

it('makes a folder’s project a named one to take a thread, showing it there meanwhile', async () => {
  const app = projects.find((project) => project.key === 'cwd:app')!;
  let made: (warp: Warp) => void = () => {};
  vi.mocked(act).mockImplementationOnce(
    () => new Promise<Warp>((resolve) => (made = resolve)) as never,
  );
  // What the sidebar would show: the host's rows as they stand, with the move laid over them.
  let rows = { threads, warps: [launch], repoUrls: {} };
  function Shown() {
    const joining = useJoining();
    const shown = withJoining(
      projectsOf(rows, undefined, HOME),
      looseOf(rows, undefined, HOME),
      joining,
    );
    return (
      <p>
        {shown.projects.map((project) => `${project.name}:${project.roots.length}`).join(' ')} |{' '}
        {shown.loose.map((branch) => branch.thread.id).join(' ')}
      </p>
    );
  }
  await react(async () => root.render(<Shown />));
  expect(host.textContent).toBe('Launch:1 app:1 | quick busy');

  let moving: Promise<void> = Promise.resolve();
  await react(async () => {
    moving = moveIntoProject(threads[0], app);
  });
  expect(act).toHaveBeenCalledWith({
    action: 'create_warp',
    name: 'app',
    color: app.hue,
    threads: ['app', 'quick'],
  });
  expect(host.textContent).toBe('Launch:1 app:2 | busy');

  await react(async () => {
    made({ id: 'w9', name: 'app', color: app.hue } as Warp);
    await moving;
  });
  // The host's rows have it in the new project: the window lets go of its own copy, and
  // nothing moves on screen.
  rows = {
    threads: threads.map((each) =>
      each.id === 'quick' || each.id === 'app' ? { ...each, warp: 'w9' } : each,
    ),
    warps: [launch, { id: 'w9', name: 'app', color: app.hue }],
    repoUrls: {},
  };
  await react(async () => settleJoining(rows.threads, projectsOf(rows, undefined, HOME)));
  await react(async () => root.render(<Shown />));
  expect(host.textContent).toBe('Launch:1 app:2 | busy');

  renderUndo();
  await react(async () => host.querySelector<HTMLButtonElement>('.rail-undo button')!.click());
  expect(act).toHaveBeenLastCalledWith({ action: 'delete_warp', warp: 'w9' });
});

it('says nothing and moves nothing when the host refuses the move', async () => {
  vi.mocked(act).mockRejectedValueOnce(new Error('refused'));
  const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
  await moveIntoProject(threads[0], projects[0]);
  expect(appStore.get().threads.find((each) => each.id === 'quick')?.warp).toBeNull();
  renderUndo();
  expect(host.querySelector('.rail-undo')).toBeNull();
  debug.mockRestore();
});

function renderUndo() {
  react(() =>
    root.render(<Rail projects={[] as Project[]} crew={[]} needs={[]} closed={[]} away={false} />),
  );
}
