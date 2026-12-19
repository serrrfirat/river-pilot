// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { workflow } from '../src/api';
import { artifactWindowTarget, openArtifactWindow } from '../src/artifactWindow';
import { ArtifactWindow } from '../src/artifactWindow/ArtifactWindow';
import { BriefBar } from '../src/BriefBar';
import { resetPlanStoreForTest } from '../src/planStore';
import type { Artifact } from '../src/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>();
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => {
    const set = listeners.get(name) ?? new Set();
    set.add(handler);
    listeners.set(name, set);
    return () => set.delete(handler);
  }),
}));
const win = {
  setTitle: vi.fn(async () => {}),
  setTheme: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  isFullscreen: vi.fn(async () => false),
  onResized: vi.fn(async () => () => {}),
};
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => win }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('../src/api', () => ({
  workflow: vi.fn(),
  backend: vi.fn(async () => undefined),
  isLinkError: () => false,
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

function emit(name: string, payload: unknown) {
  for (const handler of listeners.get(name) ?? []) handler({ payload });
}

const notes = (revision: number, title: string): Artifact => ({
  id: 'notes',
  threadId: 'owner',
  kind: 'brief',
  title,
  summary: 'For the changelog.',
  text: `# ${title}\n\nArtifacts open in a window of their own.`,
  revision,
  at: '2026-12-19T10:00:00Z',
});

let root: Root;
let host: HTMLDivElement;

async function settle() {
  for (let turn = 0; turn < 6; turn++)
    await act(async () => await new Promise((r) => setTimeout(r)));
}

beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  localStorage.clear();
  resetPlanStoreForTest();
  listeners.clear();
  vi.mocked(workflow).mockReset();
  vi.mocked(invoke).mockClear();
  win.setTitle.mockClear();
  win.close.mockClear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('opening an artifact in its own window', () => {
  it('asks the host for the window, in the mode the app is in', async () => {
    document.documentElement.dataset.theme = 'dark';
    await openArtifactWindow({
      id: 'notes',
      threadId: 'owner',
      host: null,
      title: 'Release notes',
      threadTitle: 'Write the release notes',
    });
    expect(invoke).toHaveBeenCalledWith('open_artifact_window', {
      threadId: 'owner',
      artifactId: 'notes',
      host: null,
      title: 'Release notes',
      threadTitle: 'Write the release notes',
      dark: true,
    });
  });

  it('keeps a window that could not be made out of the way', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    vi.mocked(invoke).mockRejectedValueOnce(new Error('no window'));
    await expect(
      openArtifactWindow({ id: 'notes', threadId: 'owner', title: 'Notes' }),
    ).resolves.toBeUndefined();
    expect(debug).toHaveBeenCalled();
    debug.mockRestore();
  });

  it('reads what the window shows from its address', () => {
    expect(
      artifactWindowTarget('?thread=owner&artifact=notes&host=peer&from=Fix+%2312+%26+ship'),
    ).toEqual({ id: 'notes', threadId: 'owner', host: 'peer', threadTitle: 'Fix #12 & ship' });
    expect(artifactWindowTarget('?thread=owner&artifact=notes')).toEqual({
      id: 'notes',
      threadId: 'owner',
      host: null,
    });
    expect(artifactWindowTarget('?thread=owner')).toBeUndefined();
    expect(artifactWindowTarget('?artifact=notes&thread=%20')).toBeUndefined();
  });

  it('offers the window from the artifact bar', () => {
    const open = vi.fn();
    const brief = { id: 'notes', threadId: 'owner', title: 'Release notes', at: '', revision: 1 };
    act(() => root.render(<BriefBar brief={brief} onOpenWindow={open} />));
    host.querySelector<HTMLButtonElement>('[aria-label="Open in its own window"]')!.click();
    expect(open).toHaveBeenCalledOnce();
    act(() => root.render(<BriefBar brief={brief} />));
    expect(host.querySelector('[aria-label="Open in its own window"]')).toBeNull();
  });
});

describe('the artifact’s own window', () => {
  it('shows the artifact and follows its saves', async () => {
    vi.mocked(workflow).mockResolvedValue(notes(1, 'Release notes'));
    act(() =>
      root.render(
        <ArtifactWindow
          id="notes"
          threadId="owner"
          host={null}
          threadTitle="Write the release notes"
        />,
      ),
    );
    await settle();
    expect(workflow).toHaveBeenCalledWith('', 'plan', { id: 'notes', threadId: 'owner' });
    expect(host.querySelector('.artifact-window-title')?.textContent).toBe('Release notes');
    expect(host.querySelector('.markdown')?.textContent).toContain('a window of their own');
    expect(win.setTitle).toHaveBeenLastCalledWith('Release notes');

    // The owner saves a new version: the window reads it again.
    vi.mocked(workflow).mockResolvedValue(notes(2, 'Release notes, final'));
    act(() =>
      emit('river-pilot-rows', {
        entries: [{ seq: 9, tbl: 'artifacts', key: 'notes', thread: 'owner', row: {} }],
        through: 9,
      }),
    );
    await settle();
    expect(host.querySelector('.artifact-window-title')?.textContent).toBe('Release notes, final');
    expect(win.setTitle).toHaveBeenLastCalledWith('Release notes, final');

    // Another thread's artifact changing reads nothing.
    const reads = vi.mocked(workflow).mock.calls.length;
    act(() =>
      emit('river-pilot-rows', {
        entries: [{ seq: 10, tbl: 'artifacts', key: 'other', thread: 'elsewhere', row: {} }],
        through: 10,
      }),
    );
    await settle();
    expect(vi.mocked(workflow).mock.calls.length).toBe(reads);
  });

  it('goes back to the thread that made it', async () => {
    vi.mocked(workflow).mockResolvedValue(notes(1, 'Release notes'));
    act(() =>
      root.render(
        <ArtifactWindow
          id="notes"
          threadId="owner"
          host={null}
          threadTitle="Write the release notes"
        />,
      ),
    );
    await settle();
    const owner = host.querySelector<HTMLButtonElement>('.artifact-window-owner')!;
    expect(owner.textContent).toContain('Write the release notes');
    act(() => owner.click());
    expect(invoke).toHaveBeenCalledWith('show_artifact_thread', { threadId: 'owner' });
  });

  it('says so when the artifact is gone, and closes', async () => {
    vi.mocked(workflow).mockResolvedValue(null);
    act(() => root.render(<ArtifactWindow id="notes" threadId="owner" host={null} />));
    await settle();
    expect(host.textContent).toContain('This artifact is gone.');
    act(() => host.querySelector<HTMLButtonElement>('.artifact-window-status button')!.click());
    expect(win.close).toHaveBeenCalled();
  });

  it('offers to try again when the artifact did not open', async () => {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    vi.mocked(workflow).mockRejectedValueOnce(new Error('daemon away'));
    act(() => root.render(<ArtifactWindow id="notes" threadId="owner" host={null} />));
    await settle();
    expect(host.textContent).toContain('This artifact didn’t open.');
    expect(host.textContent).not.toContain('daemon away');
    vi.mocked(workflow).mockResolvedValue(notes(1, 'Release notes'));
    act(() => host.querySelector<HTMLButtonElement>('.artifact-window-status button')!.click());
    await settle();
    expect(host.querySelector('.artifact-window-title')?.textContent).toBe('Release notes');
  });
});
