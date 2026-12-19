// @vitest-environment jsdom
import { invoke } from '@tauri-apps/api/core';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { backend } from '../src/api';
import { deleteLocalHistory } from '../src/DeleteHistoryDialog';
import { DeleteRows, UpdateRows } from '../src/next/settings/PrivacyParts';
import type { UpdateStatus } from '../src/updateInstall';

vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn(), workflow: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/composerDrafts', () => ({ flushDrafts: vi.fn(async () => {}) }));
vi.mock('../src/hosts', () => ({ useHosts: () => ({ hosts: [] }) }));
vi.mock('../src/linkActions', () => ({ closeAllTaggedBrowserTabs: vi.fn(async () => {}) }));
vi.mock('../src/DeleteHistoryDialog', () => ({ deleteLocalHistory: vi.fn() }));

const INSTALLED = '261125-eb355e68';
const NEWER = '261126-77c0d2aa';
const OLDER = '261120-5afec96b';

const idle: UpdateStatus = {
  currentBuildId: INSTALLED,
  installedChannel: 'main',
  channel: 'main',
  development: false,
  available: null,
  behind: null,
  phase: 'idle',
  received: 0,
  total: null,
  error: null,
};
const ready: UpdateStatus = {
  ...idle,
  available: { buildId: NEWER, channel: 'main', notes: null },
  phase: 'ready',
};
const behind: UpdateStatus = { ...idle, channel: 'release', behind: { buildId: OLDER } };

let root: Root;
let container: HTMLDivElement;

/** The host answers each command with what it settles on; a function may refuse. */
function host(answers: Record<string, unknown>) {
  vi.mocked(invoke).mockImplementation(async (command) => {
    const answer = answers[command];
    return typeof answer === 'function' ? (answer as () => unknown)() : (answer ?? null);
  });
}

const row = (id: string) => container.querySelector(`[data-setting="${id}"]`);
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll('button')].find((button) => button.textContent === name);

async function click(name: string, within?: ParentNode) {
  const target = button(name, within);
  expect(target, `${name} in ${document.body.textContent}`).toBeDefined();
  await act(async () => target!.click());
}

async function render(node: ReactNode) {
  await act(async () => root.render(<div className="rp">{node}</div>));
  await act(async () => {});
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.mocked(invoke).mockReset();
  vi.mocked(backend).mockReset();
  vi.mocked(deleteLocalHistory).mockReset();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it('checks for an update in place and says when it was checked', async () => {
  host({ update_status: idle, check_update: idle });
  await render(<UpdateRows version="0.1.0" />);
  expect(row('version')?.textContent).toContain(`River Pilot ${INSTALLED}`);
  expect(row('version')?.textContent).toContain('On the Main channel.');
  await click('Check now', row('version')!);
  expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).toContain('check_update');
  expect(row('version')?.textContent).toMatch(/Up to date · checked \d/);
});

it('offers the staged build, and says why a restart failed without the raw prefix', async () => {
  host({
    update_status: ready,
    restart_drain: 0,
    release_restart: null,
    install_update: () => {
      throw new Error('the installer did not take over the restart');
    },
  });
  await render(<UpdateRows version="0.1.0" />);
  expect(row('version')?.textContent).toContain(`River Pilot ${NEWER} is ready`);
  await click('Restart now', row('version')!);
  await act(async () => {});
  const text = row('version')?.textContent ?? '';
  expect(text).toContain('Restart failed.');
  expect(text).toContain('the installer did not take over the restart');
  expect(text).not.toContain('Error:');
  expect(button('Try again', row('version')!)).toBeDefined();
});

it('asks before going back to an older build of the channel', async () => {
  const goingBack: UpdateStatus = {
    ...behind,
    behind: null,
    available: { buildId: OLDER, channel: 'release', notes: null, back: true },
    phase: 'ready',
  };
  host({ update_status: behind, go_back_update: goingBack, cancel_go_back: behind });
  await render(<UpdateRows version="0.1.0" />);
  expect(row('version')?.textContent).toContain(`newest build, ${OLDER}, is older`);
  await click('Go back…', row('version')!);
  expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).not.toContain('go_back_update');
  await click(`Go back to ${OLDER}`, row('version')!);
  expect(vi.mocked(invoke)).toHaveBeenCalledWith('go_back_update', { buildId: OLDER });
  expect(row('version')?.textContent).toContain(`River Pilot ${OLDER} is ready`);
  await click('Stay on this build', row('version')!);
  expect(vi.mocked(invoke)).toHaveBeenCalledWith('cancel_go_back');
});

it('shows no update buttons on a development build', async () => {
  host({ update_status: { ...idle, development: true, installedChannel: 'dev' } });
  await render(<UpdateRows version="0.1.0" />);
  expect(row('version')?.textContent).toContain('A development build doesn’t install updates.');
  expect(row('version')?.querySelectorAll('button')).toHaveLength(0);
});

it('deletes history only after asking, and keeps a refusal in the sheet', async () => {
  vi.mocked(deleteLocalHistory).mockRejectedValueOnce(new Error('Error: the daemon is busy'));
  await render(<DeleteRows />);
  await click('Delete history…', row('delete')!);
  const sheet = document.querySelector('[role="alertdialog"]')!;
  expect(sheet.textContent).toContain('Delete all local history?');
  expect(document.activeElement?.textContent).toBe('Cancel');
  expect(deleteLocalHistory).not.toHaveBeenCalled();

  await click('Delete history', sheet);
  await act(async () => {});
  expect(sheet.querySelector('[role="alert"]')?.textContent).toBe('the daemon is busy');
  expect(button('Delete history', sheet)?.disabled).toBe(false);

  // The sheet asks the backend as classic's Settings does.
  const { ask } = vi.mocked(deleteLocalHistory).mock.calls[0][0];
  await ask('request-1');
  expect(backend).toHaveBeenCalledWith('delete_local_history', { id: 'request-1' });
});

it('runs a full reset as its own operation', async () => {
  vi.mocked(deleteLocalHistory).mockReturnValueOnce(new Promise(() => {}));
  await render(<DeleteRows />);
  await click('Reset…', row('reset')!);
  const sheet = document.querySelector('[role="alertdialog"]')!;
  expect(sheet.textContent).toContain('Reset River Pilot?');
  await click('Reset everything', sheet);
  expect(button('Resetting…', sheet)?.disabled).toBe(true);
  expect(button('Cancel', sheet)?.disabled).toBe(true);
  const { ask } = vi.mocked(deleteLocalHistory).mock.calls[0][0];
  await ask('request-2');
  expect(backend).toHaveBeenCalledWith('full_reset', { id: 'request-2' });
});
