// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { backend } from '../src/api';
import { DaemonCapabilities } from '../src/hooks';
import { setHostsForTest } from '../src/hosts';
import { openWebUrl } from '../src/openLink';
import { ProtectedThreads, type Protection } from '../src/next/settings/ProtectedThreads';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/api', () => ({ backend: vi.fn(), act: vi.fn(), workflow: vi.fn() }));
vi.mock('../src/openLink', () => ({ openWebUrl: vi.fn(async () => {}) }));

const OWN = ['host_protection'];
const off: Protection = {
  on: false,
  stuck: false,
  repositories: [],
  pushToDefaultBranch: false,
  token: 'missing',
};
let server: Protection;
let save: (params: { token: string }) => Promise<Protection>;
let root: Root;
let container: HTMLDivElement;

const button = (name: string) =>
  [...container.querySelectorAll('button')].find(
    (each) => each.textContent === name || each.getAttribute('aria-label') === name,
  )!;
const click = (name: string) => react(async () => button(name).click());
const show = () =>
  react(async () =>
    root.render(
      <DaemonCapabilities value={OWN}>
        <ProtectedThreads />
      </DaemonCapabilities>,
    ),
  );
async function paste(token: string) {
  const input = container.querySelector('input')!;
  await react(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, token);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  server = { ...off, on: true, repositories: ['me/app'] };
  save = async () => (server = { ...server, token: 'saved' });
  vi.mocked(backend)
    .mockReset()
    .mockImplementation(async (method: string, params?: unknown) => {
      const asked = params as { host?: string; token: string };
      if (method === 'host_protection') return asked.host === 'box' ? server : off;
      if (method === 'host_protection_token') return save(asked);
      return null;
    });
  const link = (id: string, capabilities: string[]) => ({
    id,
    name: id,
    state: 'connected' as const,
    daemon: { capabilities },
  });
  setHostsForTest({
    self: { id: 'mac', name: 'studio' },
    hosts: [link('box', OWN), link('older', [])],
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await react(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it('lists only computers that protect their threads, and says what each may do', async () => {
  await show();
  expect(container.querySelectorAll('.srow')).toHaveLength(1);
  expect(container.textContent).toContain(
    'boxThreads there can’t read its keys. They can push branches to me/app once it has a GitHub token.',
  );
  // One that doesn't know the question is not asked it.
  expect(vi.mocked(backend).mock.calls).toEqual([
    ['host_protection', {}],
    ['host_protection', { host: 'box' }],
  ]);
});

it('saves a token on that computer, and keeps the form while it is refused', async () => {
  await show();
  await click('Add the GitHub token on box');
  await click('Make one on GitHub');
  expect(vi.mocked(openWebUrl)).toHaveBeenCalledWith(
    'https://github.com/settings/personal-access-tokens/new?name=River+Pilot+threads&target_name=me&contents=write&pull_requests=write',
  );
  expect(button('Save').disabled).toBe(true);

  let refuse!: (reason: Error) => void;
  save = () => new Promise((_, reject) => (refuse = reject));
  await paste(' github_pat_first ');
  await click('Save');
  // At once, before the other computer answers.
  expect(container.textContent).toContain('Checking');
  await react(async () => refuse(new Error('This token doesn’t give access to me/app')));
  expect(container.querySelector('.set-err')?.textContent).toBe(
    'This token doesn’t give access to me/app',
  );
  expect(container.querySelector('input')!.value).toBe(' github_pat_first ');

  save = async () => (server = { ...server, token: 'saved' });
  await paste('github_pat_second');
  await click('Save');
  expect(vi.mocked(backend)).toHaveBeenLastCalledWith('host_protection_token', {
    host: 'box',
    token: 'github_pat_second',
  });
  expect(container.querySelector('input')).toBeNull();
  expect(container.textContent).toContain('They can push branches to me/app.');
  expect(button('Replace the GitHub token on box')).toBeDefined();
});

it('says when GitHub stopped taking the token, or no command runs', async () => {
  server.token = 'refused';
  await show();
  expect(container.textContent).toContain('GitHub no longer accepts its token');
  await react(async () => root.unmount());
  root = createRoot(container);
  server = { ...server, stuck: true };
  await show();
  expect(container.textContent).toContain('Needs you there says what to do');
});
