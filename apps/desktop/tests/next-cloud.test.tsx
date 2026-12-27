// @vitest-environment jsdom
import { act as react, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, workflow } from '../src/api';
import { composerDraft } from '../src/composerDrafts';
import { DaemonCapabilities } from '../src/hooks';
import { setHostsForTest, type HostLink } from '../src/hosts';
import { SettingsContext } from '../src/next/settings/parts';
import { ComputersGroups } from '../src/next/settings/ComputersPage';
import { CarryNote } from '../src/next/pages/CarryNote';
import { workWords } from '../src/next/pages/CarrySheet';
import { ThreadMenu } from '../src/next/pages/ThreadMenu';
import { startInCloud } from '../src/next/data/cloud';
import { currentPlace, resetPlace } from '../src/next/data/route';
import { appStore } from '../src/next/data/store';
import type { Thread } from '../src/types';
import { defaultConfig } from '../src/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/api', async (original) => ({
  ...(await original<typeof import('../src/api')>()),
  act: vi.fn(async () => null),
  backend: vi.fn(async () => null),
  workflow: vi.fn(async () => null),
}));

const OWN = ['thread_move'];
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function thread(id: string, patch: Partial<Thread> = {}): Thread {
  return {
    id,
    title: id,
    cwd: '/work/app',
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

const server = (patch: Partial<HostLink> = {}): HostLink => ({
  id: 'server-id',
  name: 'server',
  state: 'connected',
  daemon: { os: 'linux', capabilities: ['thread_move'] },
  ...patch,
});

function setup(cloud: string | undefined, links: HostLink[], threads: Thread[]) {
  setHostsForTest({
    self: { id: 'self-id', name: 'laptop', os: 'macos' },
    hosts: links,
    config: {
      defaultHost: '',
      hosts: links.map((link) => ({ name: link.name, workspace: '', command: [] })),
    },
  });
  appStore.set({
    threads,
    config: { ...defaultConfig, cloud: cloud === undefined ? undefined : { host: cloud } },
  });
}

const show = (element: ReactElement, own = OWN) =>
  react(async () => {
    root.render(<DaemonCapabilities value={own}>{element}</DaemonCapabilities>);
  });
const button = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((each) =>
    each.textContent?.includes(text),
  );
const press = (text: string) => react(async () => button(text)!.click());
const openMenu = () =>
  react(async () =>
    document.querySelector<HTMLButtonElement>('[aria-label="More for this thread"]')!.click(),
  );

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
  resetPlace({ page: 'chief' });
  vi.mocked(act).mockReset().mockResolvedValue(null);
  vi.mocked(workflow).mockReset().mockResolvedValue(null);
});
afterEach(() => {
  react(() => root.unmount());
  host.remove();
  localStorage.clear();
});

it('continues a working thread in the cloud, says what goes along, and has it go on there', async () => {
  const one = thread('one', { title: 'Fix the login', status: 'running' });
  setup('server-id', [server()], [one]);
  vi.mocked(workflow).mockResolvedValue({
    repository: 'https://github.com/a/app',
    changed: 1,
    unpushed: 2,
    left: ['.env'],
    leftCount: 1,
    workers: 2,
  });
  vi.mocked(act).mockImplementation(async (action) =>
    action.action === 'fork_to_host' ? thread('two', { host: 'server-id' }) : null,
  );
  await show(<ThreadMenu thread={one} />);
  await openMenu();
  await press('Continue in cloud…');

  const sheet = document.querySelector('[role="dialog"]')!.textContent;
  expect(sheet).toContain('a/app');
  expect(sheet).toContain('1 changed file not committed yet, 2 commits not pushed yet');
  expect(sheet).toContain('.env');
  expect(sheet).toContain('2 threads working for it move too');
  expect(sheet).toContain('Its turn stops here and picks up there');
  expect(act).not.toHaveBeenCalled();

  await press('Continue in cloud');
  expect(act).toHaveBeenCalledWith({
    action: 'fork_to_host',
    id: 'one',
    host: 'server-id',
    carry: true,
  });
  expect(currentPlace().route).toEqual({ page: 'thread', id: 'two' });
});

it('moves a worker or a thread that keeps going, and says which of its threads stayed', async () => {
  const one = thread('one', { parent: 'lead', persistent: { tickSecs: 3600 } });
  setup('server-id', [server()], [one]);
  vi.mocked(workflow).mockResolvedValue({ repository: 'https://x/y', changed: 0, unpushed: 0 });
  vi.mocked(act).mockResolvedValue({
    ...thread('two', { host: 'server-id' }),
    carried: { along: [], stayed: [{ id: 's', title: 'Docs', why: 'No folder' }] },
  });
  await show(<ThreadMenu thread={one} />);
  await openMenu();
  await press('Continue in cloud…');
  await press('Continue in cloud');
  const sheet = document.querySelector('[role="dialog"]')!.textContent;
  expect(sheet).toContain('One thread couldn’t move');
  expect(sheet).toContain('No folder');
  await press('Open it');
  expect(currentPlace().route).toEqual({ page: 'thread', id: 'two' });
});

it('takes words waiting in the message box to where a thread went on, whoever moved it', async () => {
  const gone = thread('gone', { placement: 'retired', draft: 'half a thought' });
  const next = thread('next', {
    host: 'server-id',
    forkedFrom: { threadId: 'gone', eventSeq: 1, moved: true },
  });
  setup('server-id', [server()], [gone, next]);
  await show(<CarryNote thread={next} />);
  expect(composerDraft(next).text).toBe('half a thought');
  expect(composerDraft(gone).text).toBe('');
});

it('shows the move at once and keeps a refusal in the sheet, to try again', async () => {
  const one = thread('one');
  setup('server-id', [server()], [one]);
  vi.mocked(workflow).mockResolvedValue({ repository: 'https://x/y', changed: 0, unpushed: 0 });
  let refuse!: (error: Error) => void;
  vi.mocked(act).mockReturnValue(new Promise((_, no) => (refuse = no)));
  await show(<ThreadMenu thread={one} />);
  await openMenu();
  await press('Continue in cloud…');
  await press('Continue in cloud');
  expect(button('Sending to server…')!.disabled).toBe(true);
  await react(async () => refuse(new Error('no room left')));
  expect(document.querySelector('[role="alert"]')!.textContent).toBe('no room left');
  expect(button('Continue in cloud')!.disabled).toBe(false);
});

it('says why a thread can’t go, with nothing to press', async () => {
  const one = thread('one');
  setup('server-id', [server()], [one]);
  vi.mocked(workflow).mockResolvedValue({ refused: 'It belongs to this computer' });
  await show(<ThreadMenu thread={one} />);
  await openMenu();
  await press('Continue in cloud…');
  const sheet = document.querySelector('[role="dialog"]')!;
  expect(sheet.textContent).toContain('It belongs to this computer.');
  expect(sheet.querySelector('.btn.pri')).toBeNull();
});

it('asks for a cloud first, and names what keeps the chosen one from taking a thread', async () => {
  const one = thread('one');
  setup('', [server()], [one]);
  await show(<ThreadMenu thread={one} />);
  await openMenu();
  expect(button('Continue in cloud…')!.textContent).toContain('Choose your cloud in Settings');
  await react(async () => setup('server-id', [server({ daemon: { capabilities: [] } })], [one]));
  expect(button('Continue in cloud…')!.disabled).toBe(true);
  expect(button('Continue in cloud…')!.textContent).toContain('Update River Pilot on server first');
  await react(async () => setup('server-id', [server({ state: 'reconnecting' })], [one]));
  expect(button('Continue in cloud…')!.textContent).toContain('server isn’t answering');
});

it('brings a thread on another computer back to this one', async () => {
  const away = thread('away', { host: 'server-id' });
  setup('', [server()], [away]);
  vi.mocked(workflow).mockResolvedValue({ repository: 'https://x/y', changed: 0, unpushed: 1 });
  vi.mocked(act).mockResolvedValue(thread('back'));
  await show(<ThreadMenu thread={away} />);
  await openMenu();
  await press('Continue on this computer…');
  await press('Continue on this computer');
  expect(act).toHaveBeenCalledWith(
    expect.objectContaining({ action: 'fork_to_host', id: 'away', host: 'self-id', carry: true }),
  );
});

it('offers nothing on an older daemon', async () => {
  const one = thread('one');
  setup(undefined, [server()], [one]);
  await show(<ThreadMenu thread={one} />, []);
  await openMenu();
  expect(button('Continue in cloud')).toBeUndefined();
});

it('links a closed thread to where it goes on, and offers a failed project setup again', async () => {
  const gone = thread('gone', { placement: 'retired' });
  const next = thread('next', {
    host: 'server-id',
    forkedFrom: { threadId: 'gone', eventSeq: 1, moved: true },
    setup: { state: 'failed', detail: 'fatal: could not read Username' },
  });
  setup('server-id', [server()], [gone, next]);
  await show(<CarryNote thread={gone} />);
  expect(host.textContent).toContain('This thread continues on server');
  await press('Open it');
  expect(currentPlace().route).toEqual({ page: 'thread', id: 'next' });

  await show(<CarryNote thread={next} />);
  expect(host.textContent).not.toContain('fatal');
  await press('Try again');
  expect(workflow).toHaveBeenCalledWith('next', 'retry_setup');
});

it('picks the cloud in Settings from the computers this one links to', async () => {
  setup('', [server(), server({ id: 'in', name: 'phone-dialed', inbound: true })], []);
  await show(
    <SettingsContext value="">
      <ComputersGroups />
    </SettingsContext>,
  );
  const select = document.querySelector<HTMLSelectElement>('[data-setting="cloud"] select')!;
  expect([...select.options].map((option) => option.text)).toEqual(['Not chosen', 'server']);
  await react(async () => {
    select.value = 'server-id';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(act).toHaveBeenCalledWith({
    action: 'set_config',
    patch: { cloud: { host: 'server-id' } },
  });
});

it('starts a thread in the cloud and leaves no copy here, also when it can’t', async () => {
  setup('server-id', [server()], []);
  vi.mocked(workflow).mockImplementation(async (id) => thread(id!));
  vi.mocked(act).mockImplementation(async (action) =>
    action.action === 'fork_to_host' ? thread('there', { host: 'server-id' }) : null,
  );
  expect(await startInCloud({ cwd: '/work/app' }, 'Add a dark mode', 'server-id', null)).toBe(
    'there',
  );
  const made = vi.mocked(workflow).mock.calls[0][0];
  expect(act).toHaveBeenCalledWith({ action: 'delete_thread', id: made });

  vi.mocked(act).mockClear();
  vi.mocked(act).mockImplementation(async (action) => {
    if (action.action === 'fork_to_host') throw new Error('no origin');
    return null;
  });
  await expect(startInCloud({ cwd: '/work/app' }, '', 'server-id', null)).rejects.toThrow(
    'no origin',
  );
  expect(act).toHaveBeenCalledWith(expect.objectContaining({ action: 'delete_thread' }));
});

it('puts unfinished work in words', () => {
  expect(workWords({ changed: 0, unpushed: 0 })).toBe('Nothing unfinished: its work is all pushed');
  expect(workWords({ changed: 2, unpushed: 0 })).toBe('2 changed files not committed yet');
});
