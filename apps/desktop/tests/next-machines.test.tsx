// @vitest-environment jsdom
import { act as react, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, backend, workflow } from '../src/api';
import { DaemonCapabilities } from '../src/hooks';
import { setHostsForTest, type HostLink } from '../src/hosts';
import { cloudOf } from '../src/next/data/cloud';
import {
  setMachinesForTest,
  type Machine,
  type MachineProvider,
  type MachinesStatus,
} from '../src/next/data/machines';
import { currentPlace, resetPlace } from '../src/next/data/route';
import { appStore } from '../src/next/data/store';
import { ThreadMenu } from '../src/next/pages/ThreadMenu';
import { ThreadPage } from '../src/next/pages/ThreadPage';
import { CloudProviders, MachineRows } from '../src/next/settings/CloudMachines';
import { ComputersGroups } from '../src/next/settings/ComputersPage';
import { defaultConfig, type Thread } from '../src/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/api', async (original) => ({
  ...(await original<typeof import('../src/api')>()),
  act: vi.fn(async () => null),
  backend: vi.fn(async () => null),
  workflow: vi.fn(async () => null),
}));
vi.mock('../src/next/conversation/Conversation', () => ({ Conversation: () => null }));
vi.mock('../src/next/conversation/Composer', () => ({ Composer: () => null }));

const OWN = ['thread_move'];
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

const provider = (id: string, patch: Partial<MachineProvider> = {}): MachineProvider => ({
  id,
  name: id === 'fly' ? 'Fly Sprites' : 'Render',
  blurb: 'Machines',
  cost: `${id} costs`,
  keyUrl: 'https://example.com/keys',
  keyHelp: 'Make a key.',
  limits: id === 'fly',
  ...patch,
});
const size = { id: 'small', cpus: 2, memoryGb: 4 } as const;
const machine = (patch: Partial<Machine> = {}): Machine => ({
  name: 'fly-1',
  provider: 'fly',
  host: 'fly-host',
  size,
  state: 'asleep',
  threads: 1,
  working: 0,
  ...patch,
});
const status = (patch: Partial<MachinesStatus> = {}): MachinesStatus => ({
  providers: [provider('fly'), provider('render')],
  default: null,
  sizes: [size, { id: 'medium', cpus: 4, memoryGb: 8 }],
  machines: [],
  ...patch,
});
const connected = [provider('fly', { account: 'acme' }), provider('render', { account: 'team' })];

const link = (patch: Partial<HostLink> = {}): HostLink => ({
  id: 'fly-host',
  name: 'fly-1',
  state: 'reconnecting',
  ...patch,
});
const thread = (patch: Partial<Thread> = {}): Thread => ({
  id: 'one',
  title: 'one',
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
});

function setup(
  machines: MachinesStatus,
  cloud = '',
  links: HostLink[] = [],
  threads: Thread[] = [],
) {
  setHostsForTest({
    self: { id: 'self-id', name: 'laptop', os: 'macos' },
    hosts: links,
    config: {
      defaultHost: '',
      hosts: links.map((each) => ({ name: each.name, workspace: '', command: [] })),
    },
  });
  appStore.set({ threads, config: { ...defaultConfig, cloud: { host: cloud } } });
  setMachinesForTest(machines);
}

const show = (element: ReactElement) =>
  react(async () => {
    root.render(<DaemonCapabilities value={OWN}>{element}</DaemonCapabilities>);
  });
const button = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((each) =>
    each.textContent?.includes(text),
  );
const press = (text: string) => react(async () => button(text)!.click());
const type = (selector: string, text: string) =>
  react(async () => {
    const input = document.querySelector<HTMLInputElement>(selector)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const calls = (method: string) =>
  vi
    .mocked(backend)
    .mock.calls.filter(([name]) => name === method)
    .map(([, params]) => params);
/** An answer the test gives when it likes. */
function gate(method: string) {
  let settle!: { answer(value: unknown): void; refuse(error: Error): void };
  const held = new Promise((answer, refuse) => (settle = { answer, refuse }));
  vi.mocked(backend).mockImplementation(async (name) => (name === method ? held : null) as never);
  return settle;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
  resetPlace({ page: 'chief' });
  vi.mocked(act).mockReset().mockResolvedValue(null);
  vi.mocked(backend).mockReset().mockResolvedValue(null);
  vi.mocked(workflow).mockReset().mockResolvedValue(null);
});
afterEach(() => {
  react(() => root.unmount());
  host.remove();
  setMachinesForTest(null);
  localStorage.clear();
});

it('connects a provider with a key, asks which account pays, and keeps a refused key', async () => {
  setup(status());
  await show(<CloudProviders />);
  await press('Add key');
  await type('input', 'wrong-key');
  vi.mocked(backend).mockRejectedValue(new Error('Fly did not accept the key.'));
  await press('Check key');
  expect(host.textContent).toContain('Fly did not accept the key.');
  expect(document.querySelector<HTMLInputElement>('input')!.value).toBe('wrong-key');

  await type('input', 'good-key-1');
  vi.mocked(backend).mockResolvedValue({
    ...status(),
    choose: [
      { id: 'a', name: 'acme' },
      { id: 'b', name: 'home' },
    ],
  });
  await press('Check key');
  expect(host.textContent).toContain('reaches more than one account');

  vi.mocked(backend).mockResolvedValue(status({ providers: connected }));
  await press('Use this one');
  expect(calls('machine_connect').at(-1)).toEqual({
    provider: 'fly',
    key: 'good-key-1',
    account: 'a',
  });
  expect(host.textContent).toContain('Connected to acme');
  expect(document.querySelector('input')).toBeNull();
});

it('leaves the provider to the user, and shows the machine before the host has answered', async () => {
  setup(status({ providers: connected }));
  await show(<MachineRows />);
  await press('New cloud machine');
  const sheet = () => document.querySelector('[role="dialog"]')!;
  expect(sheet().querySelector('[aria-checked="true"]')!.textContent).toBe('2 CPUs, 4 GB');
  expect(button('Start machine')!.disabled).toBe(true);

  await press('Fly Sprites');
  expect(sheet().textContent).toContain('fly costs');
  await type('.mc-form input', '20');
  const start = gate('machine_start');
  await press('Start machine');
  expect(calls('machine_start')).toEqual([{ provider: 'fly', size: 'small', limit: 20 }]);
  expect(host.textContent).toContain('Asking for a machine…');

  await react(async () =>
    start.answer({
      ...status({
        providers: connected,
        machines: [machine({ state: 'starting', step: 'Sending River Pilot', host: null })],
      }),
      started: 'fly-1',
    }),
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.querySelectorAll('[data-machine]')).toHaveLength(1);
  expect(host.textContent).toContain('fly-1');
  expect(host.textContent).toContain('Sending River Pilot…');
});

it('keeps a refused start in the sheet and takes the row back', async () => {
  setup(status({ providers: connected, default: 'render' }));
  await show(<MachineRows />);
  await press('New cloud machine');
  // The user's default is picked; Render can't stop a machine at an amount, so none is asked.
  expect(document.querySelector('.mc-form input')).toBeNull();
  const start = gate('machine_start');
  await press('Start machine');
  expect(document.querySelectorAll('[data-machine]')).toHaveLength(1);
  await react(async () => start.refuse(new Error('Render needs a card.')));
  expect(document.querySelector('[role="dialog"]')!.textContent).toContain('Render needs a card.');
  expect(document.querySelectorAll('[data-machine]')).toHaveLength(0);
});

it('says what goes with a machine before it is deleted', async () => {
  setup(status({ providers: connected, machines: [machine({ state: 'awake', threads: 2 })] }));
  await show(<MachineRows />);
  await react(async () =>
    document.querySelector<HTMLButtonElement>('[aria-label="More for fly-1"]')!.click(),
  );
  await press('Delete…');
  expect(host.textContent).toContain('Its 2 threads and their files go with it');
  expect(calls('machine_delete')).toEqual([]);
  const deleted = gate('machine_delete');
  await press('Delete');
  expect(host.textContent).toContain('Deleting…');
  await react(async () => deleted.answer(status({ providers: connected })));
  expect(document.querySelectorAll('[data-machine]')).toHaveLength(0);
});

it('lists a machine with the cloud, not among the other computers', async () => {
  setup(status({ providers: connected, machines: [machine()] }), 'fly-host', [
    link(),
    link({ id: 'mini', name: 'mac-mini', state: 'connected' }),
  ]);
  await show(<ComputersGroups />);
  expect([...document.querySelectorAll('[data-setting="hosts"]')]).toHaveLength(1);
  expect(document.querySelector('[data-machine="fly-1"]')!.textContent).toContain('Asleep');
  expect(host.textContent).toContain('continues on fly-1');
});

it('takes a thread on a sleeping machine, and waits for one still being set up', () => {
  setup(status(), 'fly-host', [link()]);
  const hosts = {
    self: { id: 'self-id', name: 'laptop' },
    hosts: [link()],
    config: { defaultHost: '', hosts: [] },
  } as never;
  expect(cloudOf('fly-host', hosts, OWN, status({ machines: [machine()] }))).toEqual({
    id: 'fly-host',
    name: 'fly-1',
  });
  expect(cloudOf('fly-host', hosts, OWN, status())!.blocked).toContain('isn’t answering');
  expect(cloudOf('', hosts, OWN, status())).toBeUndefined();
  const next = machine({ state: 'starting', step: 'Sending River Pilot', host: null });
  expect(cloudOf('', hosts, OWN, status({ machines: [next] }))).toEqual({
    id: '',
    name: 'fly-1',
    blocked: 'Setting it up: sending River Pilot',
    starting: 'sending River Pilot',
  });
  // The one just started counts before the setting names it; a failed one doesn't.
  const [ready, failed] = [
    machine({ state: 'asleep' }),
    machine({ state: 'failed', problem: 'No card.' }),
  ];
  expect(cloudOf('', hosts, OWN, status({ machines: [ready] }), 'fly-1')!.id).toBe('fly-host');
  expect(cloudOf('', hosts, OWN, status({ machines: [ready] }))).toBeUndefined();
  expect(cloudOf('', hosts, OWN, status({ machines: [failed] }), 'fly-1')).toBeUndefined();
});

it('wakes a sleeping machine once when a thread on it is opened', async () => {
  const one = thread({ host: 'fly-host' });
  setup(status({ providers: connected, machines: [machine()] }), 'fly-host', [link()], [one]);
  const page = <ThreadPage id="one" tab="conversation" projects={[]} needs={[]} />;
  const woken = gate('machine_wake');
  await show(page);
  expect(calls('machine_wake')).toEqual([{ name: 'fly-1' }]);
  expect(host.textContent).toContain('waking…');
  expect(host.textContent).not.toContain('Not answering');
  await react(async () =>
    woken.answer(status({ providers: connected, machines: [machine({ state: 'awake' })] })),
  );
  // It goes back to sleep with the thread still open, and is left asleep.
  await react(async () =>
    setMachinesForTest(status({ providers: connected, machines: [machine()] })),
  );
  await show(page);
  expect(calls('machine_wake')).toHaveLength(1);
  expect(host.textContent).toContain('asleep');
});

it('starts a machine from a thread’s menu, then sends the thread once it is ready', async () => {
  const one = thread();
  setup(status({ providers: [connected[0], provider('render')] }), '', [], [one]);
  vi.mocked(workflow).mockResolvedValue({ repository: 'https://github.com/a/app' });
  await show(<ThreadMenu thread={one} />);
  await react(async () =>
    document.querySelector<HTMLButtonElement>('[aria-label="More for this thread"]')!.click(),
  );
  await press('Continue in cloud…');
  const start = gate('machine_start');
  await press('Start machine');
  await react(async () =>
    start.answer({
      ...status({
        providers: connected,
        machines: [machine({ state: 'starting', step: 'Linking it', host: null })],
      }),
      started: 'fly-1',
    }),
  );
  const sheet = () => document.querySelector('[role="dialog"]')!.textContent;
  expect(sheet()).toContain('Setting it up: linking it');
  expect(button('Continue in cloud')!.disabled).toBe(true);
  expect(act).not.toHaveBeenCalled();

  await react(async () =>
    setup(
      status({ providers: connected, machines: [machine({ state: 'awake' })] }),
      'fly-host',
      [link({ state: 'connected', daemon: { os: 'linux', capabilities: OWN } })],
      [one],
    ),
  );
  vi.mocked(act).mockResolvedValue(thread({ id: 'two', host: 'fly-host' }));
  await press('Continue in cloud');
  expect(vi.mocked(act).mock.calls[0][0]).toMatchObject({ host: 'fly-host', carry: true });
  expect(currentPlace().route).toEqual({ page: 'thread', id: 'two' });
});

it('shows nothing of cloud machines on a host without them', async () => {
  setup(status());
  setMachinesForTest(null);
  await show(
    <>
      <CloudProviders />
      <MachineRows />
    </>,
  );
  expect(host.textContent).toBe('');
  expect(currentPlace().settings).toBeNull();
});
