// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { act as action } from '../src/api';
import { repositoryName } from '../src/CloneRepository';
import { WorkingFolder } from '../src/WorkingFolder';

vi.mock('../src/api', () => ({ act: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../src/fileDialog', () => ({ openFileDialog: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  vi.mocked(action).mockResolvedValue(undefined);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.mocked(invoke).mockReset();
  vi.mocked(action).mockReset();
});

function button(name: string): HTMLButtonElement {
  const found = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
  if (!found) throw new Error(`no button ${name}`);
  return found;
}

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

it('reads the repository names people paste the way the host does', () => {
  expect(repositoryName('owner/repo')).toBe('repo');
  expect(repositoryName('github.com/owner/repo')).toBe('repo');
  expect(repositoryName(' https://github.com/owner/repo.git ')).toBe('repo');
  expect(repositoryName('https://github.com/owner/repo/')).toBe('repo');
  expect(repositoryName('git@github.com:owner/repo.git')).toBe('repo');
  expect(repositoryName('gitlab.com/group/sub/proj')).toBe('proj');
  for (const refused of ['', 'repo', '--upload-pack=x', 'a/b/c', '/local/path', 'o/r extra'])
    expect(repositoryName(refused)).toBeUndefined();
});

it('clones a repository during setup and makes its folder the working folder', async () => {
  let finish!: (path: string) => void;
  vi.mocked(invoke).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
  act(() => root.render(<WorkingFolder current="" firstRun />));

  act(() => button('Clone a repository…').click());
  const field = host.querySelector<HTMLInputElement>('#clone-repository-url')!;
  act(() => type(field, 'owner/repo'));
  expect(host.textContent).toContain('~/Projects/repo');

  act(() => button('Clone').click());
  // Git is running: the field holds, and the way to close it is shut.
  expect(invoke).toHaveBeenCalledWith('clone_repository', {
    repository: 'owner/repo',
    parent: null,
  });
  expect(button('Cloning…').disabled).toBe(true);
  expect(button('Clone a repository…').disabled).toBe(true);
  expect(field.disabled).toBe(true);

  await act(async () => finish('/home/me/Projects/repo'));
  expect(action).toHaveBeenCalledWith({
    action: 'set_config',
    patch: { defaultWorkspace: '/home/me/Projects/repo' },
  });
  expect(host.querySelector('#clone-repository-url')).toBeNull();
});

it("keeps the field and shows Git's reason when a clone fails", async () => {
  vi.mocked(invoke).mockRejectedValueOnce("Repository 'https://github.com/o/r/' not found");
  act(() => root.render(<WorkingFolder current="" firstRun />));
  act(() => button('Clone a repository…').click());
  const field = host.querySelector<HTMLInputElement>('#clone-repository-url')!;
  act(() => type(field, 'o/r'));
  await act(async () => button('Clone').click());

  expect(host.querySelector('[role="alert"]')?.textContent).toBe(
    "Repository 'https://github.com/o/r/' not found",
  );
  expect(field.value).toBe('o/r');
  expect(field.disabled).toBe(false);
  expect(action).not.toHaveBeenCalled();
});
