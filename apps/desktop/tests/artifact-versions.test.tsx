// @vitest-environment jsdom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { workflow } from '../src/api';
import { resetVersionsForTest } from '../src/artifactVersions';
import { PlanPane } from '../src/PlanPane';
import type { EditorCommands } from '../src/editorCommands';
import type { Artifact, Thread } from '../src/types';

vi.mock('../src/api', () => ({ workflow: vi.fn() }));
vi.mock('../src/report', async (original) => ({
  ...(await original<typeof import('../src/report')>()),
  report: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
// Markdown is parsed in a worker, which jsdom has not: parse it here.
vi.mock('../src/markdownParser', async () => {
  const { parseMarkdownTree } = await import('../src/markdownTree');
  return {
    cachedDocumentMarkdown: () => undefined,
    parseDocumentMarkdown: async (text: string, active: () => boolean) =>
      active() ? parseMarkdownTree(text) : undefined,
  };
});

const thread = { id: 'thread', cwd: '/repo', status: 'idle' } as Thread;

/** Three revisions of one Markdown artifact, newest first. */
const kept: Artifact[] = [
  {
    id: 'doc',
    threadId: 'thread',
    kind: 'brief',
    title: 'Deploy failures by service',
    summary: 'Last 7 days.',
    text: '# Deploy failures by service\n\nCheckout failed 9 times.',
    revision: 3,
    at: '2026-12-18T10:20:00Z',
  },
  {
    id: 'doc',
    threadId: 'thread',
    kind: 'brief',
    title: 'Deploy failures this week',
    summary: 'Checkout fails most.',
    text: '# Deploy failures this week\n\nCheckout failed 7 times.',
    revision: 2,
    at: '2026-12-18T09:05:00Z',
  },
  {
    id: 'doc',
    threadId: 'thread',
    kind: 'brief',
    title: 'Deploy failures',
    summary: 'First pass.',
    text: '# Deploy failures\n\nCheckout failed 6 times.',
    revision: 1,
    at: '2026-12-17T16:40:00Z',
  },
];
const listed = kept.map(({ revision, at, title, summary, text }) => ({
  revision,
  at,
  title,
  summary,
  html: false,
  bytes: text.length,
}));

let container: HTMLDivElement;
let actions: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  resetVersionsForTest();
  vi.mocked(workflow).mockReset();
  container = document.createElement('div');
  actions = document.createElement('div');
  document.body.append(actions, container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  actions.remove();
  vi.unstubAllGlobals();
});

async function open(plan: Artifact, saved = vi.fn()) {
  await act(async () =>
    root.render(
      <PlanPane
        plan={plan}
        thread={thread}
        commands={createRef<EditorCommands>()}
        viewActions={actions}
        view={() => {}}
        saved={saved}
        trashed={() => {}}
        changed={() => {}}
        openPalette={() => {}}
      />,
    ),
  );
  await act(async () => vi.dynamicImportSettled());
  return saved;
}

async function click(element: Element | null | undefined) {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
}

const button = (scope: ParentNode, name: string) =>
  [...scope.querySelectorAll('button')].find(
    (candidate) =>
      candidate.getAttribute('aria-label') === name || candidate.textContent?.trim() === name,
  );

it('lists kept versions, shows an earlier one with its changes, and restores it', async () => {
  vi.mocked(workflow).mockImplementation(async (_thread, operation, input) => {
    const asked = input as { revision?: number };
    if (operation === 'artifact_versions') return listed;
    if (operation === 'artifact_version')
      return kept.find((body) => body.revision === asked.revision);
    if (operation === 'update_note') return { ...kept[2], revision: 4, at: '2026-12-19T12:00:00Z' };
    throw new Error(`unexpected ${operation}`);
  });
  const saved = await open(kept[0]);

  await click(button(actions, 'Versions'));
  const rows = [...document.querySelectorAll('.versions-row')];
  expect(rows.map((row) => row.getAttribute('data-revision'))).toEqual(['3', '2', '1']);
  expect(rows[0].textContent).toContain('Current');
  expect(rows[2].textContent).toContain('First version');
  expect(rows[1].textContent).toContain('Titled “Deploy failures this week”');
  // The version shown is the current one, and it has focus.
  expect(rows[0].getAttribute('aria-current')).toBe('true');
  expect(document.activeElement).toBe(rows[0]);

  await click(rows[2]);
  expect(document.querySelector('.versions-popover')).toBeNull();
  const banner = container.querySelector('.version-banner')!;
  expect(banner.textContent).toContain('Version 1');
  expect(document.activeElement).toBe(banner);
  expect(container.textContent).toContain('Checkout failed 6 times.');
  expect(container.textContent).not.toContain('Checkout failed 9 times.');
  // The view toggle acts on the current version, so it steps aside.
  expect(actions.querySelector('.document-view-toggle')).toBeNull();

  await click(button(banner, 'Newer version'));
  expect(container.textContent).toContain('Checkout failed 7 times.');
  await click(button(banner, 'Older version'));
  expect(button(banner, 'Older version')?.disabled).toBe(true);

  await click(button(banner, 'Changes'));
  const changes = container.querySelector('.version-changes')!;
  expect(changes.textContent).toContain('Version 1 → current');
  expect(changes.textContent).toContain('Checkout failed 6 times.');
  expect(changes.textContent).toContain('Checkout failed 9 times.');

  await click(button(banner, 'Restore'));
  expect(workflow).toHaveBeenCalledWith('thread', 'update_note', {
    id: 'doc',
    revision: 3,
    name: 'Deploy failures',
    overview: 'First pass.',
    plan: '# Deploy failures\n\nCheckout failed 6 times.',
  });
  expect(saved).toHaveBeenCalledWith(expect.objectContaining({ revision: 4 }));
  expect(container.querySelector('.version-banner')).toBeNull();
  expect(document.activeElement).toBe(button(actions, 'Versions'));
});

it('leaves an earlier version on Escape', async () => {
  vi.mocked(workflow).mockImplementation(async (_thread, operation, input) => {
    if (operation === 'artifact_versions') return listed;
    return kept.find((body) => body.revision === (input as { revision: number }).revision);
  });
  await open(kept[0]);
  await click(button(actions, 'Versions'));
  await click(document.querySelector('.versions-row[data-revision="2"]'));
  const banner = container.querySelector('.version-banner')!;
  await act(async () => {
    banner.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(container.querySelector('.version-banner')).toBeNull();
  expect(container.textContent).toContain('Checkout failed 9 times.');
});

it('reads versions from a host without the lighter reads', async () => {
  vi.mocked(workflow).mockImplementation(async (_thread, operation) => {
    if (operation === 'artifact_versions' || operation === 'artifact_version')
      throw new Error(`Unknown River Pilot operation: ${operation}`);
    if (operation === 'revisions') return kept;
    throw new Error(`unexpected ${operation}`);
  });
  await open(kept[0]);
  await click(button(actions, 'Versions'));
  expect(
    [...document.querySelectorAll('.versions-row')].map((row) => row.getAttribute('data-revision')),
  ).toEqual(['3', '2', '1']);
  await click(document.querySelector('.versions-row[data-revision="2"]'));
  expect(container.textContent).toContain('Checkout failed 7 times.');
  // The whole revisions were read once, for the list, and kept for the version.
  expect(vi.mocked(workflow).mock.calls.filter(([, op]) => op === 'revisions')).toHaveLength(1);
});

it('turns a page back into Markdown when restoring a Markdown version', async () => {
  // Windows shows pages as Markdown, which keeps this test off the page preview.
  vi.stubGlobal('navigator', { ...navigator, platform: 'Win32' });
  const page: Artifact = {
    ...kept[0],
    html: '<!DOCTYPE html><html><body><h1>Deploy failures by service</h1></body></html>',
  };
  vi.mocked(workflow).mockImplementation(async (_thread, operation, input) => {
    if (operation === 'artifact_versions')
      return [{ ...listed[0], html: true }, ...listed.slice(1)];
    if (operation === 'artifact_version')
      return kept.find((body) => body.revision === (input as { revision: number }).revision);
    if (operation === 'update_note') return { ...kept[1], revision: 4 };
    throw new Error(`unexpected ${operation}`);
  });
  await open(page);
  await click(button(actions, 'Versions'));
  await click(document.querySelector('.versions-row[data-revision="2"]'));
  await click(button(container, 'Restore'));
  expect(workflow).toHaveBeenCalledWith(
    'thread',
    'update_note',
    expect.objectContaining({ revision: 3, format: 'markdown' }),
  );
});

it('keeps Restore for when unsaved edits are saved or discarded', async () => {
  vi.mocked(workflow).mockImplementation(async (_thread, operation, input) => {
    if (operation === 'artifact_versions') return listed;
    return kept.find((body) => body.revision === (input as { revision: number }).revision);
  });
  localStorage.setItem(
    'river-pilot-plan-draft-thread-doc',
    JSON.stringify({
      revision: 3,
      name: 'Deploy failures by service',
      overview: 'Last 7 days.',
      plan: '# Unsaved edit',
      todos: [],
    }),
  );
  await open(kept[0]);
  await click(button(actions, 'Versions'));
  await click(document.querySelector('.versions-row[data-revision="1"]'));
  const restore = button(container, 'Restore')!;
  expect(restore.disabled).toBe(true);
  expect(restore.title).toBe('Save or discard your edits first');
});

it('offers versions only once a document has more than one', async () => {
  await open({ ...kept[2] });
  expect(button(actions, 'Versions')).toBeUndefined();
});
