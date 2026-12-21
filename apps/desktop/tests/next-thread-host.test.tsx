// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { backend } from '../src/api';
import { setHostsForTest, type HostLink } from '../src/hosts';
import { looseOf, projectsOf } from '../src/next/data/model';
import { markOf, setHostMark } from '../src/next/data/hostMarks';
import { resetPlace } from '../src/next/data/route';
import { appStore } from '../src/next/data/store';
import { Rail } from '../src/next/rail/Rail';
import { HeadHost, useWhere } from '../src/next/ui/ThreadHost';
import type { Thread } from '../src/types';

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

const box: HostLink = {
  id: 'box-id',
  name: 'build-box',
  state: 'connected',
  rttMs: 38,
  transport: 'ssh_fallback',
  daemon: { os: 'linux' },
};
const mini: HostLink = {
  id: 'mini-id',
  name: 'mac-mini',
  state: 'connected',
  transport: 'iroh',
  irohPath: 'direct',
  daemon: { os: 'macos' },
};
const threads = [
  thread('here', { title: 'Fix the login form' }),
  thread('there', { title: 'Time the desktop specs', host: 'box-id', position: 1 }),
  thread('mini', { title: 'Nightly evals', host: 'mini-id', position: 2 }),
];
const sources = { threads, warps: [], repoUrls: {} };

function hostsWith(links: HostLink[]) {
  setHostsForTest({
    self: { id: 'self-id', name: 'MacBook Pro', os: 'macos' },
    hosts: links,
    config: {
      defaultHost: '',
      hosts: links.map((link) => ({ name: link.name, workspace: '', command: [] })),
    },
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  appStore.set({ notices: [], alerts: {}, threads });
  resetPlace({ page: 'chief' });
  hostsWith([box, mini]);
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  react(() => root.unmount());
  host.remove();
  localStorage.clear();
  vi.mocked(backend).mockClear();
});

const renderRail = () =>
  react(() =>
    root.render(
      <Rail
        projects={projectsOf(sources, undefined, HOME)}
        crew={[]}
        loose={looseOf(sources, undefined, HOME)}
        needs={[]}
        closed={[]}
        away={false}
      />,
    ),
  );
const row = (title: string) =>
  host.querySelector<HTMLButtonElement>(`.tr-b[aria-label^="${title}"]`)!;

it('marks only the threads that run on another computer, each with its computer’s mark', () => {
  renderRail();
  expect(row('Fix the login form').querySelector('.tr-host')).toBeNull();
  expect(row('Fix the login form').getAttribute('aria-label')).not.toContain(' On ');
  const there = row('Time the desktop specs');
  expect(there.querySelector('.tr-host')?.getAttribute('title')).toBe('On build-box');
  expect(there.getAttribute('aria-label')).toContain('. On build-box.');
  // A Mac elsewhere reads as a desktop and Linux as a server, until another mark is picked.
  const boxMark = there.querySelector('.tr-host')!.innerHTML;
  const miniMark = row('Nightly evals').querySelector('.tr-host')!.innerHTML;
  expect(boxMark).not.toBe(miniMark);
  react(() => setHostMark('box-id', 'monitor'));
  expect(row('Time the desktop specs').querySelector('.tr-host')!.innerHTML).toBe(miniMark);
  expect(JSON.parse(localStorage.getItem('river-pilot-next-host-marks')!)).toEqual({
    'box-id': 'monitor',
  });
});

it('turns a mark amber when its computer stops answering, and says so', () => {
  renderRail();
  react(() =>
    hostsWith([{ ...box, state: 'reconnecting', quietSince: '2026-12-21T14:02:00Z' }, mini]),
  );
  const there = row('Time the desktop specs');
  expect(there.querySelector('.tr-host')?.classList.contains('is-down')).toBe(true);
  expect(there.getAttribute('aria-label')).toContain('On build-box, which isn’t answering');
  expect(row('Nightly evals').querySelector('.tr-host.is-down')).toBeNull();
});

it('counts a thread whose computer is not linked at all as one not answering', () => {
  hostsWith([mini]);
  renderRail();
  expect(row('Time the desktop specs').querySelector('.tr-host.is-down')).not.toBeNull();
});

function Head({ of }: { of: Thread }) {
  return <HeadHost thread={of} where={useWhere(of)} />;
}

it('names the computer in the header, and opens to how it is linked', () => {
  react(() => root.render(<Head of={threads[1]} />));
  const chip = host.querySelector<HTMLButtonElement>('.host-chip')!;
  expect(chip.textContent).toBe('build-box');
  expect(chip.getAttribute('aria-label')).toBe('Runs on build-box');
  react(() => chip.click());
  const card = document.querySelector('.host-pop')!;
  expect(card.textContent).toContain('Linux');
  expect(card.textContent).toContain('SSH, as Iroh couldn’t connect · answers in 38 ms');
  expect(card.textContent).toContain(`build-box:${HOME}`);
  expect([...card.querySelectorAll('button')].map((each) => each.textContent)).toEqual([
    'Computers',
  ]);
});

it('says this computer quietly for a thread that runs here', () => {
  react(() => root.render(<Head of={threads[0]} />));
  const chip = host.querySelector('.host-chip')!;
  expect(chip.classList.contains('is-here')).toBe(true);
  expect(chip.textContent).toBe('MacBook Pro');
});

it('offers Reconnect for a computer that stopped answering', async () => {
  hostsWith([{ ...box, state: 'reconnecting' }, mini]);
  react(() => root.render(<Head of={threads[1]} />));
  const chip = host.querySelector<HTMLButtonElement>('.host-chip')!;
  expect(chip.classList.contains('is-down')).toBe(true);
  react(() => chip.click());
  const reconnect = [...document.querySelectorAll<HTMLButtonElement>('.host-pop button')].find(
    (each) => each.textContent === 'Reconnect',
  )!;
  await react(async () => reconnect.click());
  expect(vi.mocked(backend)).toHaveBeenCalledWith('reconnect_host', { host: 'build-box' });
});

it('picks a default mark from what the computer says it is', () => {
  expect(markOf({}, '', 'macos')).toBe('laptop');
  expect(markOf({}, 'a', 'macos')).toBe('monitor');
  expect(markOf({}, 'a', 'linux')).toBe('server');
  expect(markOf({}, 'a', undefined)).toBe('server');
  expect(markOf({ a: 'laptop' }, 'a', 'linux')).toBe('laptop');
});
