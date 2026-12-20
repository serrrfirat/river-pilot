// @vitest-environment jsdom
import { act, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { workflow } from '../src/api';
import { BriefList } from '../src/BriefList';
import { FileList, type FileColumn } from '../src/FileList';
import { resetBriefStateForTest } from '../src/briefState';
import { resetArtifactPlacesForTest } from '../src/artifactPlaces';
import { rememberSavedPlan, resetPlanStoreForTest, type PlanIndex } from '../src/planStore';
import type { Artifact, PlanSummary } from '../src/types';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/api', () => ({ workflow: vi.fn(async () => ({})), isLinkError: () => false }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COUNT = 256;
const SAMPLES = 7;
const PERF = process.env.ARTIFACT_PERF === '1';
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
  localStorage.clear();
  resetBriefStateForTest();
  resetArtifactPlacesForTest();
  resetPlanStoreForTest();
  vi.mocked(workflow).mockReset().mockResolvedValue({});
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const summaries: PlanSummary[] = Array.from({ length: COUNT }, (_, i) => {
  const at = new Date(Date.UTC(2026, 11, 1) + i * 60_000).toISOString();
  return {
    id: `brief-${i}`,
    threadId: 'chief',
    kind: 'brief',
    title: `Artifact ${i}`,
    summary: 'Synthetic artifact interaction fixture',
    revision: 1,
    at,
    createdAt: at,
    unread: true,
  };
});
const index: PlanIndex = { plans: summaries, threads: [], warps: [] };
const bodies: Artifact[] = summaries.map((summary, i) => ({
  ...summary,
  text: `Body ${i} ${'artifact text '.repeat(24)}`,
  state: 'active',
}));
const render = (profit: (duration: number) => void, data: PlanIndex = index) => (
  <Profiler id="artifact-list" onRender={(_id, _phase, actualDuration) => profit(actualDuration)}>
    <BriefList index={data} error="" retry={vi.fn()} threadId="chief" open={vi.fn()} />
  </Profiler>
);
function row(i: number): HTMLElement {
  return Array.from(container.querySelectorAll<HTMLElement>('.file-list-entry')).find(
    (entry) =>
      entry.getAttribute('aria-label')?.startsWith(`Artifact ${i} `) ||
      entry.getAttribute('aria-label') === `Artifact ${i}`,
  )!;
}
function button(label: string, scope: ParentNode = document): HTMLButtonElement {
  return Array.from(scope.querySelectorAll<HTMLButtonElement>('button')).find(
    (item) => item.textContent === label || item.getAttribute('aria-label') === label,
  )!;
}
function rowCheckbox(id: string): HTMLInputElement {
  return container.querySelector<HTMLInputElement>(`input[aria-label="Select ${id}"]`)!;
}
function input(search: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(search, value);
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function settle(milliseconds = 0) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
  });
}
function report(scenario: string, samples: number[], unit = 'React Profiler actualDuration (ms)') {
  if (!PERF) return;
  const sorted = [...samples].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
  console.log(
    `[artifact-latency] ${scenario}: ${samples.map((n) => n.toFixed(2)).join(',')}ms; median=${median.toFixed(2)}ms; p95=${p95.toFixed(2)}ms; n=${samples.length}; unit=${unit}`,
  );
}

describe('artifact interaction latency', () => {
  it('marks a brief read before its slow owner daemon replies', async () => {
    let finish!: () => void;
    vi.mocked(workflow).mockReturnValue(
      new Promise((resolve) => {
        finish = () => resolve({});
      }),
    );
    act(() => root.render(render(() => {})));
    act(() => row(0).querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    expect(row(0).classList.contains('brief-unread')).toBe(true);
    act(() => button('Mark read').click());
    expect(row(0).classList.contains('brief-unread')).toBe(false);
    expect(vi.mocked(workflow)).toHaveBeenCalledTimes(1);
    finish();
    await settle();
  });

  it('removes an archived brief before its slow owner daemon replies', async () => {
    let finish!: () => void;
    vi.mocked(workflow).mockReturnValue(
      new Promise((resolve) => {
        finish = () => resolve({});
      }),
    );
    act(() => root.render(render(() => {})));
    act(() => button('Archive Artifact 1', row(1)).click());
    expect(row(1)).toBeUndefined();
    expect(container.querySelectorAll('.file-list-entry')).toHaveLength(COUNT - 1);
    finish();
    await settle();
  });

  it('reflects a folder change while its owner write is unresolved', async () => {
    // Drain the user-preferences write so the artifact write is the blocked one.
    await settle();
    act(() => root.render(render(() => {})));
    await settle();
    let finish!: () => void;
    vi.mocked(workflow).mockReturnValue(
      new Promise((resolve) => {
        finish = () => resolve({});
      }),
    );
    act(() => button('Move Artifact 1 to a folder', row(1)).click());
    act(() => button('New folder…').click());
    const form = document.querySelector<HTMLFormElement>('form[aria-label="New folder"]')!;
    input(form.querySelector<HTMLInputElement>('input')!, 'Latency fixture');
    act(() => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    expect(row(1).textContent).toContain('Latency fixture');
    expect(document.querySelector('form[aria-label="New folder"]')).toBeNull();
    await settle();
    expect(vi.mocked(workflow)).toHaveBeenLastCalledWith('', 'set_brief_states', {
      updates: [{ id: 'brief-1', threadId: 'chief', folder: 'Latency fixture' }],
    });
    finish();
    await settle();
  });

  it('skips unchanged row cells when only selection changes', () => {
    const rows = [{ id: 'a' }, { id: 'b' }];
    const renderCell = vi.fn((row: { id: string }) => <span>{row.id}</span>);
    const columns: FileColumn<{ id: string }>[] = [
      { id: 'id', label: 'ID', value: (row) => row.id, cell: renderCell },
    ];
    const library = (selectedKeys: ReadonlySet<string>) => (
      <FileList
        label="Artifacts"
        rows={rows}
        columns={columns}
        preferenceKey="artifact-cell-test"
        defaultSort="id"
        rowKey={(row) => row.id}
        rowLabel={(row) => row.id}
        searchText={(row) => row.id}
        open={vi.fn()}
        selection={{ selectedKeys, onToggle: vi.fn(), onToggleAll: vi.fn() }}
        empty="No artifacts"
      />
    );
    act(() => root.render(library(new Set())));
    renderCell.mockClear();
    act(() => root.render(library(new Set(['a']))));
    expect(rowCheckbox('a').checked).toBe(true);
    expect(renderCell).not.toHaveBeenCalled();
  });

  it('rerenders only a changed row when artifact metadata changes', () => {
    let rows = [
      { id: 'a', title: 'Before' },
      { id: 'b', title: 'Unchanged' },
    ];
    const renderCell = vi.fn((row: { id: string; title: string }) => <span>{row.title}</span>);
    const columns: FileColumn<(typeof rows)[number]>[] = [
      { id: 'title', label: 'Title', value: (row) => row.title, cell: renderCell },
    ];
    const library = () => (
      <FileList
        label="Artifacts"
        rows={rows}
        columns={columns}
        preferenceKey="artifact-cell-update-test"
        defaultSort="title"
        rowKey={(row) => row.id}
        rowLabel={(row) => row.title}
        searchText={(row) => row.title}
        open={vi.fn()}
        empty="No artifacts"
      />
    );
    act(() => root.render(library()));
    renderCell.mockClear();
    rows = [{ ...rows[0], title: 'After' }, rows[1]];
    act(() => root.render(library()));
    expect(container.textContent).toContain('After');
    expect(container.textContent).not.toContain('Before');
    expect(renderCell).toHaveBeenCalledTimes(1);
    expect(renderCell).toHaveBeenCalledWith(expect.objectContaining({ title: 'After' }));
  });

  it('shows replacement brief metadata instead of reusing its former row', async () => {
    act(() => root.render(render(() => {})));
    expect(container.querySelector('.brief-title')?.textContent).toBe('Artifact 255');
    const changed: PlanIndex = {
      ...index,
      plans: [
        { ...summaries[0], title: 'Renamed artifact', summary: 'New metadata' },
        ...summaries.slice(1),
      ],
    };
    act(() => root.render(render(() => {}, changed)));
    const renamed = [...container.querySelectorAll<HTMLElement>('.brief-title')].find(
      (element) => element.textContent === 'Renamed artifact',
    );
    expect(renamed).toBeDefined();
    expect(renamed?.parentElement?.getAttribute('title')).toBe('New metadata');
  });

  it('measures React commits without using host wall times as assertions', async () => {
    const commits: number[] = [];
    act(() => root.render(render((duration) => commits.push(duration))));
    await settle(20);
    const selection: number[] = [];
    const pin: number[] = [];
    const read: number[] = [];
    for (let i = 0; i < SAMPLES; i++) {
      const before = commits.length;
      act(() => row(i).querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
      // Measure only the action commit; separately clearing selection is harness setup.
      selection.push(commits.slice(before).reduce((sum, value) => sum + value, 0));
      act(() => button('Clear selection').click());
    }
    for (let i = 0; i < SAMPLES; i++) {
      const before = commits.length;
      act(() => button(`Pin Artifact ${i}`, row(i)).click());
      expect(button(`Unpin Artifact ${i}`, row(i)).getAttribute('title')).toBe('Unpin');
      await settle();
      pin.push(commits.slice(before).reduce((sum, value) => sum + value, 0));
    }
    for (let i = 0; i < SAMPLES; i++) {
      act(() => row(i).querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
      const before = commits.length;
      const unread = row(i).classList.contains('brief-unread');
      act(() => button(unread ? 'Mark read' : 'Mark unread').click());
      expect(row(i).classList.contains('brief-unread')).toBe(!unread);
      read.push(commits.slice(before).reduce((sum, value) => sum + value, 0));
      if (button('Clear selection')) act(() => button('Clear selection').click());
      await settle();
    }
    for (const body of bodies) rememberSavedPlan(body);
    await settle(50);
    const searchCommit: number[] = [];
    const searchInput: number[] = [];
    for (let i = 0; i < SAMPLES; i++) {
      const before = commits.length;
      const started = performance.now();
      input(container.querySelector<HTMLInputElement>('input[type="search"]')!, `Body ${i}`);
      searchInput.push(performance.now() - started);
      await settle(120);
      expect(row(i).textContent).toContain(`Artifact ${i}`);
      searchCommit.push(commits.slice(before).reduce((sum, value) => sum + value, 0));
    }
    report('checkbox selection React actualDuration', selection);
    report('pin (immediate backend mock) React actualDuration total', pin);
    report('mark read/unread (immediate backend mock) React actualDuration total', read);
    report('search input setter + synchronous React act', searchInput, 'host performance.now (ms)');
    report('warm-search result: deferred React actualDuration total', searchCommit);
    expect(
      [...selection, ...pin, ...read, ...searchInput, ...searchCommit].every(Number.isFinite),
    ).toBe(true);
    expect(selection).toHaveLength(SAMPLES);
    expect(pin).toHaveLength(SAMPLES);
    expect(read).toHaveLength(SAMPLES);
  });

  it('keeps warm body search edits local without fetching unchanged artifacts', async () => {
    for (const body of bodies) rememberSavedPlan(body);
    act(() => root.render(render(() => {})));
    input(container.querySelector<HTMLInputElement>('input[type="search"]')!, `Body ${COUNT - 1}`);
    await settle(120);
    expect(row(COUNT - 1).textContent).toContain(`Artifact ${COUNT - 1}`);
    const oldCalls = vi.mocked(workflow).mock.calls.length;
    const needle = `Body ${COUNT - 1} artifact`;
    input(container.querySelector<HTMLInputElement>('input[type="search"]')!, needle);
    await settle(120);
    expect(vi.mocked(workflow).mock.calls.length).toBe(oldCalls);
    expect(container.querySelector('input[type="search"]')).toHaveProperty('value', needle);
  });
});
