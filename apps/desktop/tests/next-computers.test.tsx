// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, backend } from '../src/api';
import { setHostsForTest, type HostsState } from '../src/hosts';
import { appStore } from '../src/next/data/store';
import { ComputersGroups } from '../src/next/settings/ComputersPage';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/api', () => ({ backend: vi.fn(), act: vi.fn(), workflow: vi.fn() }));
vi.mock('../src/openLink', () => ({ openWebUrl: vi.fn(async () => {}) }));

const computers: Partial<HostsState> = {
  self: { id: 'mac', name: 'studio' },
  hosts: [
    {
      id: 'mini',
      name: 'mac-mini',
      state: 'connected',
      rttMs: 9,
      transport: 'iroh',
      irohPath: 'direct',
    },
    { id: 'desk', name: 'desk', state: 'reconnecting', error: 'ssh: timed out' },
    { name: 'old', state: 'incompatible', needsUpdate: true },
    { id: 'lap', name: 'laptop', state: 'connected', inbound: true },
  ],
  config: {
    defaultHost: 'mac-mini',
    hosts: [
      { name: 'mac-mini', workspace: '/Users/sam/Code', command: [] },
      { name: 'desk', workspace: '', command: [] },
      { name: 'old', workspace: '', command: [] },
    ],
  },
  irohHosts: {
    sshPort: 22,
    allow: [{ endpoint: 'f6e5d4c3b2a1', name: 'laptop' }],
    linked: [],
    dial: [{ host: 'mac-mini', endpoint: 'e', relays: [], addrs: [], fallbackSsh: true }],
  },
};

let root: Root;
let container: HTMLDivElement;
/** What the daemon answers, by operation; a function may refuse. */
let answers: Record<string, unknown>;

const row = (name: string) =>
  [...container.querySelectorAll<HTMLElement>('.srow')].find(
    (each) => each.querySelector('b bdi')?.textContent === name,
  );
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll('button')].find(
    (each) => each.textContent === name || each.getAttribute('aria-label') === name,
  );
async function click(name: string, within?: ParentNode) {
  const target = button(name, within);
  expect(
    target,
    `${name} in ${(within as HTMLElement | undefined)?.textContent ?? ''}`,
  ).toBeDefined();
  await react(async () => target!.click());
}
const calls = (operation: string) =>
  vi
    .mocked(backend)
    .mock.calls.filter(([method]) => method === operation)
    .map(([, input]) => input);

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  answers = { hosts: computers, ssh_hosts: { hosts: ['gpu-1'] } };
  vi.mocked(backend)
    .mockReset()
    .mockImplementation(async (method: string) => {
      const answer = answers[method];
      return typeof answer === 'function' ? (answer as () => unknown)() : (answer ?? null);
    });
  vi.mocked(act).mockReset().mockResolvedValue(undefined);
  setHostsForTest(computers);
  appStore.set({ config: { ...appStore.get().config, hostAccess: { hosts: { mini: 'off' } } } });
  container = document.createElement('div');
  container.className = 'rp';
  document.body.append(container);
  root = createRoot(container);
  await react(async () => root.render(<ComputersGroups />));
});

afterEach(async () => {
  await react(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it('says how each computer is linked, and offers the one step that fits it', async () => {
  expect(row('studio')?.textContent).toContain('This computer');
  expect(button('Make default', row('studio'))).toBeDefined();
  expect(row('mac-mini')?.textContent).toContain('Default');
  expect(row('mac-mini')?.textContent).toContain('Linked over Iroh, direct · 9 ms');
  expect(row('mac-mini')?.textContent).toContain('/Users/sam/Code');
  expect(row('desk')?.textContent).toContain('Offline · River Pilot keeps trying');
  expect(row('desk')?.textContent).toContain('ssh: timed out');
  expect(button('Reconnect', row('desk'))).toBeDefined();
  expect(row('old')?.textContent).toContain('Needs this computer’s River Pilot installed there');
  expect(button('Update River Pilot', row('old'))).toBeDefined();
  // One that linked in from there is listed, with nothing to change from here but its mark.
  expect(row('laptop')?.textContent).toContain('Linked to this computer from there');
  expect(row('laptop')?.querySelector('button:not(.mk-b)')).toBeNull();

  await click('Make default', row('studio'));
  expect(calls('set_default_host')).toEqual([{ host: '' }]);
  await click('Reconnect', row('desk'));
  expect(calls('reconnect_host')).toEqual([{ host: 'desk' }]);
});

it('keeps a refusal in the row it came from', async () => {
  answers.reconnect_host = () => {
    throw new Error('Error: desk refused the link');
  };
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  await click('Reconnect', row('desk'));
  expect(row('desk')?.querySelector('.set-err')?.textContent).toBe('desk refused the link');
});

it('asks in place before removing a computer', async () => {
  await click('More for mac-mini', row('mac-mini'));
  expect(
    [...document.querySelectorAll('[role="menu"] [role^="menuitem"]')].map(
      (item) => item.textContent,
    ),
  ).toEqual([
    'Reconnect',
    'Update River Pilot there',
    'Use direct SSH',
    'Let it run commands hereAs you, with river-pilot exec',
    'Remove…',
  ]);
  await click('Remove…');
  const asking = container.querySelector('[data-host="mac-mini"]')!;
  expect(asking.textContent).toContain('Remove mac-mini?');
  expect(document.activeElement?.textContent).toBe('Cancel');
  expect(calls('remove_host')).toEqual([]);
  await click('Remove', asking);
  expect(calls('remove_host')).toEqual([{ host: 'mac-mini' }]);
});

it('lets a computer run commands here, by its id', async () => {
  await click('More for mac-mini', row('mac-mini'));
  const toggle = document.querySelector('[role="menuitemcheckbox"]')!;
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  await react(async () => (toggle as HTMLButtonElement).click());
  expect(act).toHaveBeenCalledWith({
    action: 'set_config',
    patch: { hostAccess: { hosts: { mini: 'allow' } } },
  });
});

it('checks a new computer, installs River Pilot there only when asked, and adds it', async () => {
  answers.host_check = {
    riverPilot: 'missing',
    platform: 'linux-x86_64',
    build: '261124-3f9c2a1e',
    steps: [{ label: 'Check gpu-1', state: 'done', summary: 'gpu-1: Linux, no River Pilot' }],
  };
  answers.host_install = {
    steps: [
      { label: 'Check', state: 'done', summary: 'Checked' },
      { label: 'Upload', state: 'done', summary: 'Uploaded' },
      { label: 'Start', state: 'done', summary: 'Started' },
    ],
  };
  await click('Add a computer');
  const input = container.querySelector<HTMLInputElement>('input[aria-label="SSH destination"]')!;
  await react(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    set.call(input, ' gpu-1 ');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('Link');
  await react(async () => {});
  const sheet = document.querySelector('.sheet')!;
  expect(sheet.querySelector('h2')?.textContent).toBe('Add gpu-1');
  expect(sheet.textContent).toContain('River Pilot isn’t on gpu-1.');
  expect(calls('host_check')).toHaveLength(1);
  expect(calls('host_install')).toEqual([]);
  expect(calls('add_host')).toEqual([]);

  await click('Install and add', sheet);
  await react(async () => {});
  expect(calls('host_install')).toHaveLength(1);
  expect(calls('add_host')).toEqual([{ name: 'gpu-1', workspace: '', command: [] }]);
  expect(sheet.textContent).toContain('River Pilot runs on gpu-1.');
  expect(sheet.querySelectorAll('.hst-steps li')).toHaveLength(3);
  await click('Done', sheet);
  expect(document.querySelector('.sheet')).toBeNull();
});

it('revokes a computer allowed to reach this one only once asked', async () => {
  const allowed = [...container.querySelectorAll('[data-setting="allowed"]')][0] as HTMLElement;
  await click('Revoke laptop', allowed);
  expect(calls('host_iroh_disallow')).toEqual([]);
  await click('Revoke laptop', allowed);
  expect(calls('host_iroh_disallow')).toEqual([{ endpoint: 'f6e5d4c3b2a1' }]);
});
