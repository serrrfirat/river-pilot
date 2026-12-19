// @vitest-environment jsdom
import { invoke } from '@tauri-apps/api/core';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { workflow } from '../src/api';
import { artifactView, setUnchosenArtifactView } from '../src/artifactView';
import { BriefList } from '../src/BriefList';
import { resetBriefStateForTest } from '../src/briefState';
import type { PlanIndex } from '../src/planStore';
import type { Artifact, PlanSummary, Thread } from '../src/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../src/api', () => ({
  workflow: vi.fn(async () => ({})),
  isLinkError: () => false,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;

const summary = (
  id: string,
  title: string,
  at: string,
  options: { unread?: boolean; summary?: string } = {},
): PlanSummary => ({
  id,
  threadId: 'design',
  kind: 'brief',
  title,
  summary: options.summary ?? '',
  revision: 1,
  at,
  createdAt: at,
  unread: options.unread,
});

const index: PlanIndex = {
  threads: [{ id: 'design', title: 'Settings redesign', status: 'idle' } as unknown as Thread],
  warps: [],
  plans: [
    summary('page', 'Deploy failures', '2026-12-18T10:00:00Z', { unread: true }),
    summary('notes', 'Review notes', '2026-12-17T10:00:00Z'),
    summary('gone', 'Lost page', '2026-12-16T10:00:00Z', { summary: 'Was a chart.' }),
  ],
};

const bodies: Record<string, Partial<Artifact> | null> = {
  page: { html: '<!doctype html><title>Deploy failures</title><h1>142 deploys</h1>' },
  notes: { text: '# Review notes\n\n- **Keep** the [sidebar](https://example.com) layout\n' },
  gone: null,
};

let opened: { html: string; allowScripts: boolean; allowImages: boolean }[];
let closed: string[];

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  localStorage.clear();
  resetBriefStateForTest();
  setUnchosenArtifactView('gallery');
  opened = [];
  closed = [];
  vi.mocked(workflow).mockReset();
  vi.mocked(workflow).mockImplementation(async (_thread: string, operation: string, input) => {
    if (operation !== 'plan') return {};
    const { id } = input as { id: string };
    const body = bodies[id];
    return body === null ? null : { ...summary(id, id, '2026-12-18T10:00:00Z'), text: '', ...body };
  });
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
    if (command === 'page_preview_open') {
      opened.push(args as (typeof opened)[number]);
      return { session: `s${opened.length}`, url: `river-pilot-page://s${opened.length}/` };
    }
    if (command === 'page_preview_close') closed.push((args as { session: string }).session);
    return undefined;
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  setUnchosenArtifactView('list');
  vi.unstubAllGlobals();
});

const render = (open = vi.fn(), openInNewTab = vi.fn()) =>
  act(() =>
    root.render(
      <BriefList
        index={index}
        error=""
        retry={vi.fn()}
        threadId="design"
        open={open}
        openInNewTab={openInNewTab}
      />,
    ),
  );

const settle = () =>
  act(async () => {
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();
  });

const planReads = () =>
  vi
    .mocked(workflow)
    .mock.calls.filter(([, operation]) => operation === 'plan')
    .map(([, , input]) => (input as { id: string }).id);

const tiles = () => [...container.querySelectorAll<HTMLButtonElement>('.artifact-tile-open')];
const page = (tile: HTMLElement) => tile.querySelector<HTMLElement>('.artifact-tile-page')!;

it('shows artifacts as tiles, newest first, each drawing its own page without scripts', async () => {
  const open = vi.fn();
  const openInNewTab = vi.fn();
  render(open, openInNewTab);
  expect(container.querySelector('table')).toBeNull();
  expect(tiles().map((tile) => tile.getAttribute('aria-label'))).toEqual([
    'Deploy failures (unread)',
    'Review notes',
    'Lost page',
  ]);
  expect(tiles()[0].querySelector('.artifact-tile-meta')?.textContent).toContain(
    'Settings redesign',
  );
  // Before a page is read, its tile shows the outline of one.
  expect(tiles().map((tile) => page(tile).dataset.state)).toEqual([
    'loading',
    'loading',
    'loading',
  ]);

  await settle();
  // An HTML page draws in an offline frame with no scripts and no images.
  expect(opened).toHaveLength(1);
  expect(opened[0]).toMatchObject({ allowScripts: false, allowImages: false });
  expect(opened[0].html).toContain('142 deploys');
  const frame = page(tiles()[0]).querySelector('iframe')!;
  expect(frame.getAttribute('src')).toBe('river-pilot-page://s1/');
  expect(frame.getAttribute('sandbox')).toBe('');
  expect(frame.getAttribute('aria-hidden')).toBe('true');
  // It stays behind the outline until the frame has drawn.
  expect(page(tiles()[0]).dataset.state).toBe('loading');
  act(() => {
    frame.dispatchEvent(new Event('load'));
  });
  expect(page(tiles()[0]).dataset.state).toBe('ready');

  // A Markdown artifact shows its opening as plain text, without its marks.
  expect(page(tiles()[1]).dataset.state).toBe('ready');
  expect(page(tiles()[1]).textContent).toContain('Keep the sidebar layout');
  expect(page(tiles()[1]).textContent).not.toMatch(/[*#[\]]/);
  // One whose body is gone still shows its title and summary, and still opens.
  expect(page(tiles()[2]).dataset.state).toBe('missing');
  expect(page(tiles()[2]).textContent).toBe('Lost pageWas a chart.');

  act(() => tiles()[1].click());
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ id: 'notes' }), [
    'page',
    'notes',
    'gone',
  ]);
  act(() => {
    tiles()[0].dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }));
  });
  expect(openInNewTab).toHaveBeenCalledWith(expect.objectContaining({ id: 'page' }), [
    'page',
    'notes',
    'gone',
  ]);
});

it('switches between the gallery and the table, keeps the choice, and closes page previews', async () => {
  render();
  await settle();
  expect(opened).toHaveLength(1);
  const view = (label: string) =>
    container.querySelector<HTMLButtonElement>(
      `[aria-label="Artifacts view"] button[aria-label="${label}"]`,
    )!;
  expect(view('Gallery').getAttribute('aria-pressed')).toBe('true');

  act(() => view('List').click());
  expect(container.querySelector('.artifact-gallery')).toBeNull();
  expect(
    [...container.querySelectorAll('.file-list-entry .brief-title')].map(
      (cell) => cell.textContent,
    ),
  ).toEqual(['Deploy failures', 'Review notes', 'Lost page']);
  expect(view('List').getAttribute('aria-pressed')).toBe('true');
  expect(artifactView.get()).toBe('list');
  expect(localStorage.getItem('river-pilot-artifact-view')).toBe('list');
  // Leaving the gallery gives its preview session back to the host.
  expect(closed).toEqual(['s1']);

  // Back on the gallery, pages already read draw at once without being read again; only the
  // one whose body was gone asks once more.
  const reads = planReads().length;
  act(() => view('Gallery').click());
  expect(page(tiles()[1]).dataset.state).toBe('ready');
  await settle();
  expect(planReads().slice(reads)).toEqual(['gone']);
  expect(opened).toHaveLength(2);
});

it('holds at most 24 page previews at once and hands a freed one to a waiting tile', async () => {
  const many: PlanIndex = {
    ...index,
    plans: Array.from({ length: 30 }, (_, n) =>
      summary(`p${n}`, `Page ${n}`, `2026-12-${String(18 - (n % 10)).padStart(2, '0')}T10:00:00Z`),
    ),
  };
  for (const plan of many.plans) bodies[plan.id] = { html: `<h1>${plan.title}</h1>` };
  const show = (list: PlanIndex) =>
    act(() =>
      root.render(
        <BriefList
          index={list}
          error=""
          retry={vi.fn()}
          threadId="design"
          open={vi.fn()}
          openInNewTab={vi.fn()}
        />,
      ),
    );
  show(many);
  await settle();
  expect(opened).toHaveLength(24);

  // One page leaves the library: its preview closes and a waiting tile takes its place.
  show({ ...many, plans: many.plans.filter((plan) => plan.id !== 'p0') });
  await settle();
  expect(closed).toEqual(['s1']);
  expect(opened).toHaveLength(25);

  // Leaving the gallery closes every preview and opens none for tiles that were still waiting.
  act(() =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="Artifacts view"] button[aria-label="List"]')!
      .click(),
  );
  await settle();
  expect(opened).toHaveLength(25);
  expect(closed).toHaveLength(25);
});
