// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act } from '../src/api';
import { warpRows } from '../src/lab/host';
import type { Batch } from '../src/rows';
import { captainOf, projectsOf } from '../src/next/data/model';
import { offerUndo, undo, useUndoable } from '../src/next/data/projectClose';
import {
  editProject,
  nameProblem,
  settleEdits,
  ungroupProject,
  useProjectEdits,
  withEdits,
} from '../src/next/data/projectEdit';
import { appStore } from '../src/next/data/store';
import { Rail } from '../src/next/rail/Rail';
import type { Action, Thread, Warp } from '../src/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn() }));
vi.mock('../src/api', () => ({
  act: vi.fn(async () => null),
  backend: vi.fn(),
  workflow: vi.fn(),
}));

function thread(id: string, patch: Partial<Thread> = {}): Thread {
  return {
    id,
    title: id,
    cwd: '/home/dev/Projects/payments',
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
    warp: 'payments',
    ...patch,
  };
}

const payments: Warp = { id: 'payments', name: 'Payments', color: 2 };
const search: Warp = { id: 'search', name: 'Search', color: 4 };
const actions = () => vi.mocked(act).mock.calls.map(([action]) => action as Action);
const state = (threads: Thread[], warps: Warp[] = [payments, search]) =>
  ({ threads, warps, repoUrls: {} }) as Parameters<typeof projectsOf>[0];

beforeEach(() => {
  vi.mocked(act).mockReset();
  vi.mocked(act).mockImplementation(async () => null);
});

afterEach(() => {
  offerUndo(null);
  localStorage.clear();
});

it('names the real captain: a standing thread, not the one that started the most', () => {
  const starter = thread('starter', { title: 'River Pilot development' });
  const child = thread('child', { parent: 'starter' });
  const [plain] = projectsOf(state([starter, child]), undefined);
  // Starting threads makes no captain.
  expect(captainOf(plain)).toBeUndefined();
  const captain = thread('cap', { title: 'Payments captain', persistent: { tickSecs: 3600 } });
  const worker = thread('w', { parent: 'cap' });
  const [led] = projectsOf(state([starter, child, captain, worker]), undefined);
  expect(captainOf(led)?.id).toBe('cap');
  // A thread others report to leads them, when no standing thread does.
  const boss = thread('boss');
  const [reported] = projectsOf(state([boss, thread('r', { reportsTo: 'boss' })]), undefined);
  expect(captainOf(reported)?.id).toBe('boss');
});

it('refuses a name another project has, whatever its case', () => {
  expect(nameProblem('  ', [payments], null)).toBe('Give it a name.');
  expect(nameProblem('search', [payments, search], 'payments')).toBe(
    'Another project is already called “Search”.',
  );
  expect(nameProblem('Payments', [payments, search], 'payments')).toBeUndefined();
});

it('renames a warp in place, showing the new name before the host does', async () => {
  const [project] = projectsOf(state([thread('a')]), undefined);
  let pending: ReadonlyMap<string, { name: string; hue: number }> = new Map();
  function Probe() {
    pending = useProjectEdits();
    return null;
  }
  const host = document.createElement('div');
  const root = createRoot(host);
  react(() => root.render(<Probe />));
  await react(async () => editProject(project, { name: 'Billing', hue: 5 }));
  expect(actions()).toEqual([
    { action: 'update_warp', warp: 'payments', name: 'Billing', color: 5 },
  ]);
  expect(withEdits([project], pending)[0]).toMatchObject({ name: 'Billing', hue: 5 });
  // Once the host shows it, the edit lets go.
  react(() => settleEdits([{ ...project, name: 'Billing', hue: 5 }]));
  expect(pending.size).toBe(0);
  react(() => root.unmount());
});

it("makes a folder's threads a warp when they get a name", async () => {
  const loose = [thread('a', { warp: null }), thread('b', { warp: null, parent: 'a' })];
  const [folder] = projectsOf(state(loose), undefined);
  expect(folder.key.startsWith('cwd:')).toBe(true);
  vi.mocked(act).mockImplementation(async () => ({ id: 'w9', name: 'Ledger', color: 1 }));
  await editProject(folder, { name: 'Ledger', hue: 1 });
  expect(actions()).toEqual([{ action: 'create_warp', name: 'Ledger', color: 1, threads: ['a'] }]);
});

it('ungroups a warp with Undo, which groups the same threads again', async () => {
  const [project] = projectsOf(state([thread('a'), thread('b')]), undefined);
  let shown: ReturnType<typeof useUndoable> = null;
  function Probe() {
    shown = useUndoable();
    return null;
  }
  const host = document.createElement('div');
  const root = createRoot(host);
  react(() => root.render(<Probe />));
  await react(async () => ungroupProject(project));
  expect(actions()).toEqual([{ action: 'delete_warp', warp: 'payments' }]);
  expect(shown).toMatchObject({ said: 'Ungrouped', title: 'Payments' });
  await react(async () => undo(shown!));
  expect(actions()[1]).toEqual({
    action: 'create_warp',
    name: 'Payments',
    color: 2,
    threads: ['a', 'b'],
  });
  react(() => root.unmount());
});

it('opens a project menu on a right click on its card, and names from it', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const threads = [thread('a', { title: 'Fix refund webhooks' })];
  appStore.set({ threads, warps: [payments, search] });
  const projects = projectsOf(state(threads), undefined);
  const host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  const panel = document.createElement('main');
  panel.className = 'panel';
  host.append(panel);
  const root = createRoot(host.appendChild(document.createElement('div')));
  react(() =>
    root.render(<Rail projects={projects} crew={[]} needs={[]} closed={[]} away={false} />),
  );
  const header = host.querySelector('.tgp[aria-label="Payments"] .tg-h')!;
  react(() => {
    header.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 90, clientY: 40 }),
    );
  });
  const menu = host.querySelector<HTMLElement>('.menu-pop.is-at')!;
  expect(menu.getAttribute('aria-label')).toBe('Payments');
  expect([...menu.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual([
    'Open the project pageNeeds you, the work under way, and what is done',
    'Rename and recolour',
    'UngroupIts threads stay, each back with its folder',
    'Close the projectEvery thread in it goes to Closed, and Reopen brings them back',
  ]);
  expect(document.activeElement).toBe(menu.querySelector('[role="menuitem"]'));
  react(() => (menu.querySelectorAll('[role="menuitem"]')[1] as HTMLButtonElement).click());
  expect(host.querySelector('.menu-pop.is-at')).toBeNull();
  const field = document.querySelector<HTMLInputElement>('.sheet input.fld')!;
  expect(field.value).toBe('Payments');
  react(() => root.unmount());
  host.remove();
});

it('renames, makes and ungroups warps in the lab as the host does', () => {
  const rows: Batch = {
    through: 10,
    entries: [
      { seq: 1, tbl: 'warps', key: 'payments', row: { id: 'payments', body: payments } },
      { seq: 2, tbl: 'threads', key: 'a', row: { id: 'a', body: thread('a', { warp: null }) } },
      {
        seq: 3,
        tbl: 'threads',
        key: 'b',
        row: { id: 'b', body: thread('b', { warp: null, parent: 'a' }) },
      },
      { seq: 4, tbl: 'threads', key: 'c', row: { id: 'c', body: thread('c') } },
    ],
  };
  const renamed = warpRows(rows, { action: 'update_warp', warp: 'payments', name: 'Billing' });
  expect(renamed.warp).toEqual({ ...payments, name: 'Billing' });
  const made = warpRows(rows, { action: 'create_warp', name: 'Ledger', threads: ['a'] });
  expect(made.moved.entries.map((entry) => entry.key)).toEqual([made.warp!.id, 'a', 'b']);
  expect(() => warpRows(rows, { action: 'create_warp', name: 'payments', threads: [] })).toThrow();
  const gone = warpRows(rows, { action: 'delete_warp', warp: 'payments' });
  expect(gone.moved.entries.map((entry) => [entry.key, entry.row && 'row'])).toEqual([
    ['payments', null],
    ['c', 'row'],
  ]);
});
