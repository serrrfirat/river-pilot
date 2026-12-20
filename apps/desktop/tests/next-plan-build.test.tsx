// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { workflow } from '../src/api';
import { ArtifactCard } from '../src/next/artifacts/ArtifactCard';
import { buildState, resetPlanBuildsForTest } from '../src/next/artifacts/PlanBuild';
import { appStore } from '../src/next/data/store';
import { resetPlanStoreForTest } from '../src/planStore';
import { report } from '../src/report';
import type { Item, PlanSummary, Thread } from '../src/types';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('../src/api', () => ({
  act: vi.fn(async () => null),
  backend: vi.fn(async () => null),
  workflow: vi.fn(async () => ({})),
  isLinkError: () => false,
}));
vi.mock('../src/report', () => ({ report: vi.fn(), reportUnscoped: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const chief = {
  id: 'chief',
  title: 'Chief of Staff',
  status: 'idle',
  delegate: true,
  warp: null,
} as unknown as Thread;

const plan: PlanSummary = {
  id: 'alerts-plan',
  threadId: chief.id,
  kind: 'plan',
  state: 'active',
  title: 'Repository alert costs',
  summary: 'Three research threads',
  revision: 2,
  at: '2026-12-20T17:59:00Z',
};

/** What the host holds: Build records the revision it started its thread on. */
let hosted: PlanSummary;
let refuse: string | undefined;

const made: Item = {
  id: 'made-plan',
  threadId: chief.id,
  kind: 'tool',
  text: '',
  state: 'complete',
  at: plan.at,
  tool: {
    name: 'create_plan',
    arguments: { name: plan.title },
    output: JSON.stringify({ id: plan.id, title: plan.title, summary: plan.summary }),
  },
} as Item;

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  hosted = { ...plan };
  refuse = undefined;
  vi.mocked(report).mockClear();
  vi.mocked(workflow).mockReset();
  vi.mocked(workflow).mockImplementation(async (_thread, operation, input) => {
    if (operation === 'plans') return { plans: [{ ...hosted }] };
    if (operation === 'build_plan') {
      if (refuse) throw new Error(refuse);
      expect(input).toEqual({ id: plan.id, revision: hosted.revision });
      hosted = { ...hosted, builtRevision: hosted.revision, buildRequest: 'build-1' };
      return {};
    }
    return null;
  });
  resetPlanStoreForTest();
  resetPlanBuildsForTest();
  appStore.set({ threads: [chief] });
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  appStore.set({ threads: [] });
  vi.unstubAllGlobals();
});

async function settle() {
  for (let round = 0; round < 3; round++)
    await act(async () => new Promise((done) => setTimeout(done, 0)));
}

const strip = () => host.querySelector('.pb')?.textContent?.replace(/\s+/g, ' ').trim();
const go = () => host.querySelector<HTMLButtonElement>('.pb-go');

it('says where a plan stands for Build, as classic reads it', () => {
  const idle = chief;
  const busy = { ...chief, status: 'running' } as Thread;
  expect(buildState(plan, idle, false)).toEqual({
    words: 'Ready to build',
    tone: 'ready',
    build: 'Build',
  });
  // Its thread may still be writing it.
  expect(buildState(plan, busy, false)).toMatchObject({
    build: 'Build',
    why: 'Once its thread finishes its turn',
  });
  // A Chief that sleeps between its checks can still build.
  expect(
    buildState(
      plan,
      { ...chief, status: 'waiting', sleep: { until: '', reminder: '', pending: false } },
      false,
    ).why,
  ).toBeUndefined();
  const built = { ...plan, builtRevision: 2, buildRequest: 'build-1' };
  expect(buildState(built, idle, false)).toMatchObject({ words: 'Built', build: 'Build again' });
  expect(buildState(built, { ...busy, requestId: 'build-1' } as Thread, false)).toEqual({
    words: 'Building',
    tone: 'busy',
  });
  // Edited since it was built: ready again.
  expect(buildState({ ...built, revision: 3 }, idle, false)).toMatchObject({ build: 'Build' });
  expect(buildState({ ...plan, state: 'completed' }, idle, false)).toEqual({
    words: 'Done',
    tone: 'done',
  });
  expect(buildState(plan, idle, true)).toEqual({ words: 'Starting the build', tone: 'busy' });
});

it('builds a plan from its card in the conversation', async () => {
  await act(async () => root.render(<ArtifactCard item={made} thread={chief} />));
  await settle();
  expect(strip()).toBe('Ready to buildBuild');
  await act(async () => go()!.click());
  await settle();
  expect(
    vi.mocked(workflow).mock.calls.filter(([, operation]) => operation === 'build_plan'),
  ).toEqual([[chief.id, 'build_plan', { id: plan.id, revision: 2 }]]);
  // Built here, before the plan list catches up.
  expect(strip()).toBe('BuiltBuild again');
});

it('sends a refused Build to the thread that owns the plan', async () => {
  refuse = 'This thread was just stopped; try Build again';
  await act(async () => root.render(<ArtifactCard item={made} thread={chief} />));
  await settle();
  await act(async () => go()!.click());
  await settle();
  expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: refuse }), chief.id);
  expect(strip()).toBe('Ready to buildBuild');
});
