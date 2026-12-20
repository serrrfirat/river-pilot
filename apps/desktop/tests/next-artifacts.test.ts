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
  libraryEntries,
  libraryItems,
  libraryRows,
  madeDocument,
  matchesQuery,
  searchEntries,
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
    expect(libraryCounts(items, null)).toEqual({ unread: 2, all: 3, claude: 0, archived: 1 });
    expect(libraryCounts(items, 'Launch')).toEqual({ unread: 1, all: 2, claude: 0, archived: 0 });
    // The user's claude.ai artifacts count in All, but not in a folder: claude.ai has none.
    expect(libraryCounts(items, null, 4)).toMatchObject({ all: 7, claude: 4 });
    expect(libraryCounts(items, 'Launch', 4)).toMatchObject({ all: 2, claude: 0 });
  });

  it('finds an artifact by the start of any word in its name, summary or folder', () => {
    expect(matchesQuery('pro fin', 'Proactive fin')).toBe(true);
    expect(matchesQuery('fin pro', 'Proactive fin')).toBe(true);
    expect(matchesQuery('ro', 'Growth by route')).toBe(true);
    expect(matchesQuery('ro', 'Growth')).toBe(false);
    expect(matchesQuery('duration', 'Fix formatDuration rounding')).toBe(true);
    expect(matchesQuery('', 'Anything')).toBe(true);
    expect(matchesQuery('?', 'Anything')).toBe(false);
    const items = libraryItems(summaries);
    const entries = libraryEntries(items, [], 'all', null);
    expect(searchEntries(entries, 'launch').map((entry) => entry.kind)).toEqual(['here', 'here']);
  });

  it('puts the user’s claude.ai artifacts among River Pilot’s by time, only in All', () => {
    const items = libraryItems(summaries);
    const claude = [
      {
        artifact: { url: 'https://claude.ai/artifacts/1', title: 'From claude.ai', updated: '' },
        at: Date.parse('2099-01-01T00:00:00Z'),
      },
    ];
    const all = libraryEntries(items, claude, 'all', null);
    // Pinned first, then the newest, wherever it was made.
    expect(all.map((entry) => entry.kind)).toEqual(['here', 'claude', 'here', 'here']);
    expect(libraryEntries(items, claude, 'claude', null).map((entry) => entry.kind)).toEqual([
      'claude',
    ]);
    expect(libraryEntries(items, claude, 'unread', null).some((e) => e.kind === 'claude')).toBe(
      false,
    );
    expect(libraryEntries(items, claude, 'all', 'Launch').some((e) => e.kind === 'claude')).toBe(
      false,
    );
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
