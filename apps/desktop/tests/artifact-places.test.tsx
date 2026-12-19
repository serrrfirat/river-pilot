// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { workflow } from '../src/api';
import { resetArtifactPlacesForTest } from '../src/artifactPlaces';
import { BriefList } from '../src/BriefList';
import { resetBriefStateForTest } from '../src/briefState';
import { resetPlanStoreForTest, usePlanIndex } from '../src/planStore';
import type { PlanSummary, Thread, Warp } from '../src/types';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/api', () => ({
  workflow: vi.fn(async () => ({})),
  isLinkError: () => false,
}));

type Update = { id: string; threadId: string; pinned?: boolean; folder?: string };
type Reply = { updated: unknown[]; unsupported: string[]; failed: unknown[] };

/** What the host holds; `plans` reads it and `set_brief_states` keeps updates in it. */
let hosted: PlanSummary[] = [];
/** Answers the next `set_brief_states` some other way, once. */
let answerOnce: ((updates: Update[]) => Promise<Reply> | Reply) | undefined;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.mocked(workflow).mockReset();
  vi.mocked(workflow).mockImplementation(async (_thread, operation, input) => {
    if (operation === 'plans') return { plans: hosted.map((plan) => ({ ...plan })) };
    if (operation !== 'set_brief_states') throw new Error(`Unexpected ${operation}`);
    const { updates } = input as { updates: Update[] };
    const answer = answerOnce;
    answerOnce = undefined;
    if (answer) return answer(updates);
    return {
      updated: updates.map((update) => {
        const known = hosted.find((each) => each.id === update.id)!;
        if (update.pinned !== undefined) known.pinned = update.pinned || undefined;
        if (update.folder !== undefined) known.folder = update.folder || undefined;
        return {
          id: update.id,
          threadId: update.threadId,
          pinned: known.pinned === true,
          folder: known.folder ?? '',
        };
      }),
      unsupported: [],
      failed: [],
    };
  });
  localStorage.clear();
  resetBriefStateForTest();
  resetArtifactPlacesForTest();
  resetPlanStoreForTest();
  answerOnce = undefined;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const artifact = (
  id: string,
  title: string,
  at: string,
  place: { pinned?: boolean; folder?: string } = {},
): PlanSummary => ({
  id,
  threadId: 'chief',
  kind: 'brief',
  title,
  summary: '',
  revision: 1,
  at,
  createdAt: at,
  unread: false,
  ...place,
});

const threads = [
  { id: 'chief', title: 'Captain', status: 'idle', warp: null } as unknown as Thread,
];
const warps: Warp[] = [];

const library = [
  artifact('a1', 'Newest note', '2026-12-18T10:00:00Z'),
  artifact('a2', 'Launch plan', '2026-12-17T10:00:00Z', { folder: 'Launch' }),
  artifact('a3', 'Oldest pinned', '2026-12-10T10:00:00Z', { pinned: true, folder: 'Launch' }),
  artifact('a4', 'Retro', '2026-12-12T10:00:00Z'),
];

const titles = () =>
  [...container.querySelectorAll('.file-list-entry .brief-title')].map((cell) => cell.textContent);
const button = (label: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (item) => item.textContent === label,
  )!;
const folderSelect = () =>
  container.querySelector<HTMLSelectElement>('select[aria-label="Folder"]');

/** The library as the app shows it: its index read from the host through the plan store. */
function Library({ fail }: { fail(error: unknown): void }) {
  const { index, error, retry } = usePlanIndex(true, threads, warps);
  return (
    <BriefList
      index={index}
      error={error}
      retry={retry}
      threadId="chief"
      open={vi.fn()}
      fail={fail}
    />
  );
}

async function render(plans: PlanSummary[], fail = vi.fn()) {
  hosted = plans.map((plan) => ({ ...plan }));
  await act(async () => root.render(<Library fail={fail} />));
  return fail;
}

const columns = () =>
  [...container.querySelectorAll<HTMLButtonElement>('th button')].map((each) => each.textContent);
const choose = (select: HTMLSelectElement, value: string) =>
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
const placeCalls = () =>
  vi.mocked(workflow).mock.calls.filter(([, operation]) => operation === 'set_brief_states');

it('keeps pinned artifacts above the rest in every sort, with a rule under the last', async () => {
  await render(library);
  expect(titles()).toEqual(['Oldest pinned', 'Newest note', 'Launch plan', 'Retro']);
  const rows = [...container.querySelectorAll('.file-list-entry')];
  expect(rows.map((row) => row.classList.contains('file-list-pin-end'))).toEqual([
    true,
    false,
    false,
    false,
  ]);
  const titleHeader = [...container.querySelectorAll<HTMLButtonElement>('th button')].find(
    (each) => each.textContent === 'Title',
  )!;
  act(() => titleHeader.click());
  expect(titles()).toEqual(['Oldest pinned', 'Launch plan', 'Newest note', 'Retro']);
  expect(button('Unpin Oldest pinned').classList.contains('active')).toBe(true);
});

it('pins in the same frame and asks the host to keep it, without a new revision', async () => {
  await render(library);
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const keep = vi.mocked(workflow).getMockImplementation()!;
  answerOnce = async (updates) => {
    await held;
    return (await keep('', 'set_brief_states', { updates })) as Reply;
  };
  act(() => button('Pin Retro').click());
  // Before the host answers: Retro is newer than the other pinned artifact.
  expect(titles()).toEqual(['Retro', 'Oldest pinned', 'Newest note', 'Launch plan']);
  expect(button('Unpin Retro').classList.contains('active')).toBe(true);
  await act(async () => {});
  expect(button('Unpin Retro').classList.contains('active')).toBe(true);
  expect(placeCalls()).toEqual([
    ['', 'set_brief_states', { updates: [{ id: 'a4', threadId: 'chief', pinned: true }] }],
  ]);
  await act(async () => release());
  expect(titles()).toEqual(['Retro', 'Oldest pinned', 'Newest note', 'Launch plan']);
  expect(hosted.find((each) => each.id === 'a4')).toMatchObject({ pinned: true, revision: 1 });
});

it('takes a pin back and says why when the host refuses it or predates pins', async () => {
  const fail = await render(library);
  answerOnce = () => ({
    updated: [],
    unsupported: [],
    failed: [{ id: 'a4', error: 'This thread was deleted' }],
  });
  await act(async () => button('Pin Retro').click());
  expect(titles()).toEqual(['Oldest pinned', 'Newest note', 'Launch plan', 'Retro']);
  expect(fail).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'This thread was deleted' }),
  );

  // A host from before pins answers with the brief's other state only.
  answerOnce = () => ({
    updated: [{ id: 'a4', threadId: 'chief', unread: false, archived: false }],
    unsupported: [],
    failed: [],
  });
  await act(async () => button('Pin Retro').click());
  expect(titles()).toEqual(['Oldest pinned', 'Newest note', 'Launch plan', 'Retro']);
  expect(fail).toHaveBeenLastCalledWith(
    expect.objectContaining({ message: expect.stringContaining('without pins and folders') }),
  );
});

it('filters by folder, counting only that folder, and shows the Folder column', async () => {
  await render(library);
  expect(columns()).toEqual(['Warp', 'Thread', 'Title', 'Folder', 'Time']);
  const select = folderSelect()!;
  expect([...select.options].map((option) => option.textContent)).toEqual([
    'All folders',
    'Launch',
    'Not in a folder',
  ]);
  choose(select, 'folder:Launch');
  expect(titles()).toEqual(['Oldest pinned', 'Launch plan']);
  expect(container.querySelector('.brief-filters button')?.textContent).toBe('All2');
  expect(container.querySelector('.brief-folder-filter')?.hasAttribute('data-active')).toBe(true);
  choose(select, 'none');
  expect(titles()).toEqual(['Newest note', 'Retro']);
});

it('shows no folder filter or column while nothing is in a folder', async () => {
  await render(library.map((each) => ({ ...each, folder: undefined })));
  expect(folderSelect()).toBeNull();
  expect(columns()).toEqual(['Warp', 'Thread', 'Title', 'Time']);
});

it('moves an artifact to a folder from its menu, and out of it again', async () => {
  await render(library);
  act(() => button('Move Launch plan to a folder').click());
  expect(menuItem('Launch').getAttribute('aria-current')).toBe('true');
  await act(async () => menuItem('Remove from folder').click());
  expect(workflow).toHaveBeenLastCalledWith('', 'set_brief_states', {
    updates: [{ id: 'a2', threadId: 'chief', folder: '' }],
  });
  expect(
    container.querySelector('tr[aria-label="Launch plan"] [data-column="folder"]')?.textContent,
  ).toBe('—');

  act(() => button('Move Retro to a folder').click());
  expect(menuItem('Remove from folder')).toBeUndefined();
  await act(async () => menuItem('Launch').click());
  expect(workflow).toHaveBeenLastCalledWith('', 'set_brief_states', {
    updates: [{ id: 'a4', threadId: 'chief', folder: 'Launch' }],
  });
  expect(
    container.querySelector('tr[aria-label="Retro"] [data-column="folder"]')?.textContent,
  ).toBe('Launch');
});

it('names a new folder in place, refusing names the library cannot keep', async () => {
  await render(library);
  act(() => button('Move Retro to a folder').click());
  act(() => menuItem('New folder…').click());
  const prompt = document.querySelector<HTMLFormElement>('form[aria-label="New folder"]')!;
  const input = prompt.querySelector('input')!;
  const move = prompt.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(document.activeElement).toBe(input);
  expect(move.disabled).toBe(true);

  const type = (value: string) =>
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  type('x'.repeat(61));
  expect(prompt.querySelector('[role="alert"]')?.textContent).toBe(
    'A folder name is at most 60 characters',
  );
  expect(move.disabled).toBe(true);

  type('  Retros  ');
  expect(prompt.querySelector('[role="alert"]')).toBeNull();
  await act(async () => move.click());
  expect(workflow).toHaveBeenLastCalledWith('', 'set_brief_states', {
    updates: [{ id: 'a4', threadId: 'chief', folder: 'Retros' }],
  });
  expect(document.querySelector('form[aria-label="New folder"]')).toBeNull();
  expect([...folderSelect()!.options].map((option) => option.textContent)).toContain('Retros');
});

it('pins and files a selection at once', async () => {
  await render(library);
  const check = (title: string) =>
    act(() =>
      container.querySelector<HTMLInputElement>(`input[aria-label="Select ${title}"]`)!.click(),
    );
  const bulk = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('.brief-bulk-actions button')].find(
      (each) => each.textContent === label,
    );
  check('Newest note');
  check('Retro');
  expect(bulk('Unpin')).toBeUndefined();
  await act(async () => bulk('Pin')!.click());
  expect(workflow).toHaveBeenLastCalledWith('', 'set_brief_states', {
    updates: [
      { id: 'a1', threadId: 'chief', pinned: true },
      { id: 'a4', threadId: 'chief', pinned: true },
    ],
  });
  expect(titles()).toEqual(['Newest note', 'Retro', 'Oldest pinned', 'Launch plan']);

  check('Newest note');
  check('Launch plan');
  act(() => bulk('Move to folder')!.click());
  // The two are in different folders, so neither is marked.
  expect(document.querySelector('[role="menuitem"][aria-current="true"]')).toBeNull();
  await act(async () => menuItem('Launch').click());
  // Launch plan is there already, so only Newest note moves.
  expect(workflow).toHaveBeenLastCalledWith('', 'set_brief_states', {
    updates: [{ id: 'a1', threadId: 'chief', folder: 'Launch' }],
  });
});
