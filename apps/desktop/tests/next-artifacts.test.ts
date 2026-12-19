// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetArtifactPlacesForTest } from '../src/artifactPlaces';
import { resetBriefStateForTest } from '../src/briefState';
import {
  closeBeside,
  openBeside,
  resetBesideForTest,
  setBesideWidth,
  toggleBeside,
} from '../src/next/artifacts/beside';
import {
  libraryCounts,
  libraryItems,
  libraryRows,
  madeDocument,
} from '../src/next/artifacts/library';
import { whenOf } from '../src/next/ui/time';
import type { Item, PlanSummary } from '../src/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const brief = (id: string, extra: Partial<PlanSummary> = {}): PlanSummary => ({
  id,
  threadId: 'thread-1',
  kind: 'brief',
  title: id,
  summary: '',
  revision: 1,
  at: '2026-12-18T10:00:00Z',
  ...extra,
});

const summaries = [
  brief('old', { at: '2026-12-10T10:00:00Z', pinned: true, folder: 'Launch' }),
  brief('new', { at: '2026-12-18T10:00:00Z', unread: true, folder: 'Launch' }),
  brief('middle', { at: '2026-12-15T10:00:00Z', unread: true }),
  brief('kept away', { archived: true }),
  brief('thrown out', { trashed: true }),
  brief('a plan', { kind: 'plan' }),
];

afterEach(() => {
  resetBesideForTest();
  resetArtifactPlacesForTest();
  resetBriefStateForTest();
  sessionStorage.clear();
  localStorage.clear();
});

describe('the Artifacts library', () => {
  it('keeps artifacts, not plans or the trash, pinned first and then the newest', () => {
    const items = libraryItems(summaries);
    expect(items.map((item) => item.brief.id)).toEqual(['old', 'new', 'middle', 'kept away']);
    expect(libraryRows(items, 'all', null).map((item) => item.brief.id)).toEqual([
      'old',
      'new',
      'middle',
    ]);
  });

  it('shows unread, archived and one folder apart, and counts each', () => {
    const items = libraryItems(summaries);
    expect(libraryRows(items, 'unread', null).map((item) => item.brief.id)).toEqual([
      'new',
      'middle',
    ]);
    expect(libraryRows(items, 'archived', null).map((item) => item.brief.id)).toEqual([
      'kept away',
    ]);
    expect(libraryRows(items, 'all', 'Launch').map((item) => item.brief.id)).toEqual([
      'old',
      'new',
    ]);
    expect(libraryCounts(items, null)).toEqual({ unread: 2, all: 3, archived: 1 });
    expect(libraryCounts(items, 'Launch')).toEqual({ unread: 1, all: 2, archived: 0 });
  });

  it('finds the artifact a finished create_brief call made, and nothing while it runs', () => {
    const made: Item = {
      id: 'call',
      threadId: 'thread-1',
      kind: 'tool',
      text: '',
      state: 'complete',
      tool: {
        name: 'create_brief',
        arguments: {},
        output: JSON.stringify({ id: 'page', title: 'Deploys', summary: 'By service' }),
      },
    };
    expect(madeDocument(made)).toEqual({
      id: 'page',
      title: 'Deploys',
      summary: 'By service',
      kind: 'brief',
    });
    expect(madeDocument({ ...made, state: 'running' })).toBeUndefined();
    expect(madeDocument({ ...made, tool: { ...made.tool!, name: 'read_file' } })).toBeUndefined();
  });
});

describe('an artifact beside the chat', () => {
  it('opens one per conversation, replaces it, and closes on a second press', () => {
    openBeside('chat', 'page');
    expect(JSON.parse(sessionStorage.getItem('river-pilot-next-beside')!)).toEqual({
      chat: 'page',
    });
    openBeside('chat', 'other');
    openBeside('elsewhere', 'page');
    expect(JSON.parse(sessionStorage.getItem('river-pilot-next-beside')!)).toEqual({
      chat: 'other',
      elsewhere: 'page',
    });
    toggleBeside('chat', 'other');
    closeBeside('elsewhere');
    expect(JSON.parse(sessionStorage.getItem('river-pilot-next-beside')!)).toEqual({});
  });

  it('keeps the width the user dragged to, never narrower than a page can read', () => {
    setBesideWidth(200, true);
    expect(localStorage.getItem('river-pilot-next-artifact-width')).toBe('360');
    setBesideWidth(611.6, true);
    expect(localStorage.getItem('river-pilot-next-artifact-width')).toBe('612');
  });
});

describe('when an artifact changed', () => {
  const now = new Date('2026-12-19T15:00:00');
  it('says the time today, the day this week, and the date before that', () => {
    expect(whenOf('2026-12-18T09:00:00', now)).toBe('Yesterday');
    expect(whenOf('2026-12-16T09:00:00', now)).toBe(
      new Date('2026-12-16T09:00:00').toLocaleDateString(undefined, { weekday: 'long' }),
    );
    expect(whenOf('2026-12-01T09:00:00', now)).toBe(
      new Date('2026-12-01T09:00:00').toLocaleDateString(undefined, {
        day: 'numeric',
        month: 'short',
      }),
    );
  });
});
