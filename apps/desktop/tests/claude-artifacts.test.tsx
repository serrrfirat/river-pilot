// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openUrl } from '@tauri-apps/plugin-opener';
import { backend, workflow } from '../src/api';
import type { ClaudeAccountStatus } from '../src/ClaudeAccount';
import { ClaudeArtifactsDialog } from '../src/ClaudeArtifactsDialog';
import { claudeKey, openedAt, resetArtifactOpenedForTests } from '../src/artifactOpened';
import {
  CLAUDE_ARTIFACTS_KEY,
  changedAt,
  claudeTimes,
  forgetClaudeArtifacts,
  listedAgo,
  parseWhen,
  resetClaudeArtifactsForTests,
  type ClaudeArtifact,
} from '../src/claudeArtifacts';
import { resetBriefStateForTest } from '../src/briefState';
import { ArtifactsPage } from '../src/next/artifacts/ArtifactsPage';
import { Palette } from '../src/next/palette/Palette';
import { resetPlanStoreForTest } from '../src/planStore';
import { currentPlace, resetPlace } from '../src/next/data/route';

vi.mock('../src/api', () => ({
  act: vi.fn(),
  backend: vi.fn(),
  workflow: vi.fn(async () => ({ plans: [] })),
  isLinkError: () => false,
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn(async () => {}) }));

const signedIn: ClaudeAccountStatus = {
  installed: true,
  signedIn: true,
  email: 'sam@example.com',
  plan: 'Max',
  pending: false,
  installing: false,
  url: null,
  error: null,
};

const LISTED: ClaudeArtifact[] = [
  { url: 'https://claude.ai/artifacts/1', title: 'Q1 roadmap', updated: '2 hours ago' },
  { url: 'https://claude.ai/artifacts/2', title: 'Pricing copy', updated: '9 Dec' },
  { url: 'https://claude.ai/artifacts/3', title: 'Mascot directions', updated: '18 Nov' },
];

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let status: ClaudeAccountStatus;
let calls: string[];
let list: () => Promise<unknown>;
let copies: { id: string; threadId: string; url: string }[];
const close = vi.fn();

const text = () => document.body.textContent ?? '';
const button = (label: string | RegExp) =>
  [...document.body.querySelectorAll('button')].find((each) =>
    typeof label === 'string' ? each.textContent === label : label.test(each.textContent ?? ''),
  );
const listings = () => calls.filter((method) => method === 'claude_artifacts_list').length;

async function click(target: HTMLElement | undefined, what = 'it') {
  expect(target, `no ${what} in: ${text()}`).toBeTruthy();
  await act(async () => target!.click());
}

async function render(node: React.ReactNode) {
  await act(async () => root.render(node));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  HTMLDialogElement.prototype.showModal = vi.fn();
  HTMLDialogElement.prototype.close = vi.fn();
  localStorage.clear();
  resetPlanStoreForTest();
  resetBriefStateForTest();
  resetClaudeArtifactsForTests();
  resetArtifactOpenedForTests();
  status = { ...signedIn };
  calls = [];
  list = async () => ({ artifacts: LISTED });
  copies = [];
  vi.mocked(openUrl).mockClear();
  vi.mocked(backend).mockImplementation(async (method: string) => {
    calls.push(method);
    if (method === 'claude_account_status') return status;
    if (method === 'claude_account_begin') return (status = { ...status, pending: true });
    if (method === 'claude_artifacts_list') return list();
    if (method === 'claude_artifacts_copies') return { copies };
    throw new Error(`unexpected ${method}`);
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  close.mockReset();
  vi.useRealTimers();
});

it('lists the claude.ai artifacts to look at, each opening on claude.ai', async () => {
  await render(<ClaudeArtifactsDialog close={close} />);
  expect(listings()).toBe(1);
  expect(text()).toContain('Q1 roadmap');
  expect(text()).toContain('Each opens on claude.ai');
  // Only to look at: nothing to pick or bring over.
  expect(document.body.querySelector('input[type="checkbox"]')).toBeNull();
  expect(text()).not.toMatch(/import/i);

  await click(button(/^Pricing copy/), 'Pricing copy');
  expect(openUrl).toHaveBeenCalledWith('https://claude.ai/artifacts/2');
  expect(calls).not.toContain('claude_artifacts_import');

  // The listing is kept on this computer: it shows at once next time, and a fresh one isn't
  // asked for again.
  expect(JSON.parse(localStorage.getItem(CLAUDE_ARTIFACTS_KEY)!).artifacts).toEqual(LISTED);
  await click(button('Done'), 'Done');
  expect(close).toHaveBeenCalled();
  await render(null);
  resetClaudeArtifactsForTests();
  await render(<ClaudeArtifactsDialog close={close} />);
  expect(text()).toContain('Mascot directions');
  expect(listings()).toBe(1);

  // Refresh asks again; the list stays shown meanwhile.
  let answer!: (value: unknown) => void;
  list = () => new Promise((resolve) => (answer = resolve));
  await click(button('Refresh'), 'Refresh');
  expect(text()).toContain('Looking on claude.ai…');
  expect(text()).toContain('Q1 roadmap');
  await act(async () => answer({ artifacts: LISTED.slice(0, 1) }));
  expect(text()).not.toContain('Pricing copy');
  expect(text()).toContain('Listed just now');
});

it('asks to sign in with Claude first, then lists them', async () => {
  status = { ...signedIn, signedIn: false, email: null, plan: null };
  await render(<ClaudeArtifactsDialog close={close} />);
  expect(text()).toContain('Sign in with Claude to see the artifacts you made on claude.ai');
  expect(listings()).toBe(0);
  await click(button('Sign in with Claude'), 'Sign in');
  expect(calls).toContain('claude_account_begin');
});

it('says a listing failed without its raw words, and tries again', async () => {
  const debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
  list = async () => {
    throw new Error('Claude Code ended without finishing (exit status: 1)');
  };
  await render(<ClaudeArtifactsDialog close={close} />);
  expect(text()).toContain('Claude Code couldn’t list them just now.');
  expect(text()).not.toContain('exit status');
  list = async () => ({ artifacts: LISTED });
  await click(button('Try again'), 'Try again');
  expect(text()).toContain('Q1 roadmap');
  debug.mockRestore();
});

it('shows them in the new app as Artifacts › On claude.ai', async () => {
  resetPlace({ page: 'chief', tab: 'artifacts', claude: true });
  await render(
    <div className="rp">
      <ArtifactsPage chief={undefined} projects={[]} claude />
    </div>,
  );
  expect(listings()).toBe(1);
  const on = button(/^On claude\.ai/);
  expect(on?.getAttribute('aria-pressed')).toBe('true');
  expect(on?.textContent).toBe('On claude.ai · 3');
  expect(text()).toContain('Each opens on claude.ai, in your browser.');
  // Only claude.ai's: no folders or starters, which are River Pilot's.
  expect(text()).not.toContain('Start one');
  await click(button(/^Mascot directions/), 'Mascot directions');
  expect(openUrl).toHaveBeenCalledWith('https://claude.ai/artifacts/3');
  // Opened, it counts as just opened when the library orders them.
  expect(openedAt(claudeKey('https://claude.ai/artifacts/3'))).toBeGreaterThan(Date.now() - 5000);

  // The library's own filters go back to the library.
  await click(button(/^All/), 'All');
  expect(currentPlace().route).toEqual({ page: 'chief', tab: 'artifacts' });

  // Signed out, it says where to sign in instead.
  status = { ...signedIn, signedIn: false };
  await render(null);
  await render(
    <div className="rp">
      <ArtifactsPage chief={undefined} projects={[]} claude />
    </div>,
  );
  expect(text()).toContain('Sign in with Claude to see the artifacts you made on claude.ai.');
  await click(button('Sign in from Settings'), 'Sign in from Settings');
  expect(currentPlace().settings).toBe('models');
});

it('offers to archive the copies an earlier import left in the library, with Undo', async () => {
  const brief = (id: string, title: string) => ({
    id,
    threadId: 'chief-1',
    kind: 'brief',
    title,
    summary: '',
    revision: 1,
    at: '2026-12-20T09:19:00Z',
  });
  vi.mocked(workflow).mockImplementation(async (_thread: string, operation: string) =>
    operation === 'plans'
      ? { plans: [brief('b1', 'Spring Menu copy'), brief('b2', 'Made here')] }
      : {},
  );
  copies = [{ id: 'b1', threadId: 'chief-1', url: 'https://claude.ai/artifacts/1' }];
  resetPlace({ page: 'chief', tab: 'artifacts' });
  await render(
    <div className="rp">
      <ArtifactsPage chief={undefined} projects={[]} />
    </div>,
  );
  expect(text()).toContain('An earlier version copied 1 copy of your claude.ai artifacts');
  await click(button('Archive the copies'), 'Archive the copies');
  expect(text()).toContain('Archived 1 copy.');
  const archived = vi
    .mocked(workflow)
    .mock.calls.filter(([, operation]) => operation === 'set_brief_state');
  expect(archived).toHaveLength(1);
  expect(archived[0][2]).toMatchObject({ id: 'b1', archived: true });
  await click(button('Undo'), 'Undo');
  expect(
    vi.mocked(workflow).mock.calls.filter(([, operation]) => operation === 'set_brief_state'),
  ).toHaveLength(2);
  vi.mocked(workflow).mockImplementation(async () => ({ plans: [] }));
});

it('lists both kinds in All by when each was last opened or changed, and searches both', async () => {
  const hour = 3_600_000;
  const brief = (id: string, title: string, at: number, summary = '') => ({
    id,
    threadId: 'chief-1',
    kind: 'brief',
    title,
    summary,
    revision: 1,
    at: new Date(at).toISOString(),
  });
  const now = Date.now();
  vi.mocked(workflow).mockImplementation(async (_thread: string, operation: string) =>
    operation === 'plans'
      ? {
          plans: [
            brief('fresh', 'Deploy failures', now - hour, 'Checkout is the outlier'),
            brief('stale', 'Launch checklist', now - 30 * 24 * hour),
          ],
        }
      : {},
  );
  // Opened here a minute ago, the stale one goes first.
  localStorage.setItem('river-pilot-artifact-opened', JSON.stringify({ stale: now - 60_000 }));
  resetArtifactOpenedForTests();
  resetPlace({ page: 'chief', tab: 'artifacts' });
  await render(
    <div className="rp">
      <ArtifactsPage chief={undefined} projects={[]} />
    </div>,
  );
  const titles = () =>
    [...document.body.querySelectorAll('.gal-t b, .br b')].map((each) => each.textContent);
  await click(button(/^All ·/), 'All');
  expect(button(/^All ·/)?.textContent).toBe('All · 5');
  // claude.ai says "2 hours ago", "9 Dec" and "18 Nov": they fall in among River Pilot's.
  expect(titles()).toEqual([
    'Launch checklist',
    'Deploy failures',
    'Q1 roadmap',
    'Pricing copy',
    'Mascot directions',
  ]);

  const search = document.body.querySelector<HTMLInputElement>(
    'input[aria-label="Search artifacts"]',
  );
  const type = async (words: string) => {
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(search, words);
      search!.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  await type('outlier');
  expect(titles()).toEqual(['Deploy failures']);
  await type('pri co');
  expect(titles()).toEqual(['Pricing copy']);
  await type('nothing like it');
  expect(text()).toContain('No artifact matches “nothing like it”.');
  await click(button('Clear the search'), 'Clear the search');
  expect(titles()).toHaveLength(5);
  vi.mocked(workflow).mockImplementation(async () => ({ plans: [] }));
});

it('finds every artifact in ⌘K, claude.ai ones too, by name or summary', async () => {
  const brief = (id: string, title: string, extra: object = {}) => ({
    id,
    threadId: 'chief-1',
    kind: 'brief',
    title,
    summary: '',
    revision: 1,
    at: '2026-12-20T09:19:00Z',
    ...extra,
  });
  vi.mocked(workflow).mockImplementation(async (_thread: string, operation: string) =>
    operation === 'plans'
      ? {
          plans: [
            brief('fresh', 'Deploy failures', { summary: 'Checkout is the outlier' }),
            brief('away', 'Proactive fin', { archived: true }),
          ],
        }
      : {},
  );
  localStorage.setItem(CLAUDE_ARTIFACTS_KEY, JSON.stringify({ artifacts: LISTED, at: Date.now() }));
  resetClaudeArtifactsForTests();
  // jsdom has no layout to scroll.
  Element.prototype.scrollIntoView = vi.fn();
  const onClose = vi.fn();
  await render(
    <div className="rp">
      <Palette
        projects={[]}
        crew={[]}
        chief={undefined}
        closed={[]}
        onNewThread={() => {}}
        onClose={onClose}
      />
    </div>,
  );
  const rows = () =>
    [...document.body.querySelectorAll('.pal-row')].map((row) => row.textContent ?? '');
  // Opened empty, it lists what is kept, not what is archived.
  expect(rows().some((row) => row.startsWith('Deploy failures'))).toBe(true);
  expect(rows().some((row) => row.startsWith('Proactive fin'))).toBe(false);
  const box = document.body.querySelector<HTMLInputElement>('.pal-in input')!;
  const type = async (words: string) => {
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(box, words);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  await type('pro');
  expect(rows()).toContain('Proactive finArchived artifact');
  await type('outlier');
  expect(rows()).toContain('Deploy failuresArtifact');
  await type('pri');
  expect(rows()).toContain('Pricing copyOn claude.ai');
  await click(
    [...document.body.querySelectorAll<HTMLElement>('.pal-row')].find((row) =>
      row.textContent?.startsWith('Pricing copy'),
    ),
    'Pricing copy',
  );
  expect(onClose).toHaveBeenCalled();
  expect(openUrl).toHaveBeenCalledWith('https://claude.ai/artifacts/2');
  vi.mocked(workflow).mockImplementation(async () => ({ plans: [] }));
});

it('reads when claude.ai says they changed, and orders the ones it can’t read by their place', () => {
  const now = Date.UTC(2026, 11, 20, 12);
  expect(parseWhen('2 hours ago', now)).toBe(now - 2 * 3_600_000);
  expect(parseWhen('yesterday', now)).toBeLessThan(now - 12 * 3_600_000);
  expect(parseWhen('2026-12-09T10:20:00Z', now)).toBe(Date.UTC(2026, 11, 9, 10, 20));
  expect(new Date(parseWhen('9 Dec', now)!).getFullYear()).toBe(2026);
  // A month and day still to come this year was last year.
  expect(new Date(parseWhen('24 Dec', now)!).getFullYear()).toBe(2025);
  expect(parseWhen('a while back', now)).toBeUndefined();
  // Listed newest first: one with no time readable is no newer than the one below it.
  const times = claudeTimes(
    [
      { url: 'https://claude.ai/artifacts/a', title: 'A', updated: '' },
      { url: 'https://claude.ai/artifacts/b', title: 'B', updated: '3 days ago' },
    ],
    now,
  );
  expect(times[1]).toBe(now - 3 * 86_400_000);
  expect(times[0]).toBeGreaterThanOrEqual(times[1]!);
});

it('forgets the listing when the user signs out of Claude', async () => {
  localStorage.setItem(CLAUDE_ARTIFACTS_KEY, JSON.stringify({ artifacts: LISTED, at: 1 }));
  resetClaudeArtifactsForTests();
  forgetClaudeArtifacts();
  expect(localStorage.getItem(CLAUDE_ARTIFACTS_KEY)).toBeNull();
});

it('words when they changed and when they were listed', () => {
  const when = (at: string) => `on ${at.slice(0, 10)}`;
  expect(changedAt('2 hours ago', when)).toBe('2 hours ago');
  expect(changedAt('2026-12-09T10:20:00Z', when)).toBe('on 2026-12-09');
  const now = Date.UTC(2026, 11, 20, 12);
  expect(listedAgo(now - 20_000, now)).toBe('Listed just now');
  expect(listedAgo(now - 7 * 60_000, now)).toBe('Listed 7 min ago');
  expect(listedAgo(now - 60 * 60_000, now)).toBe('Listed 1 hour ago');
  expect(listedAgo(now - 3 * 86_400_000, now)).toBe('Listed 3 days ago');
});
