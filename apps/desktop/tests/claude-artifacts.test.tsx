// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openUrl } from '@tauri-apps/plugin-opener';
import { backend, workflow } from '../src/api';
import type { ClaudeAccountStatus } from '../src/ClaudeAccount';
import { ClaudeArtifactsDialog } from '../src/ClaudeArtifacts';
import {
  CLAUDE_ARTIFACTS_KEY,
  changedAt,
  listedAgo,
  resetClaudeArtifactsForTests,
  type ClaudeArtifact,
} from '../src/claudeArtifacts';
import { resetBriefStateForTest } from '../src/briefState';
import { ArtifactsPage } from '../src/next/artifacts/ArtifactsPage';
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
  // Only the list: no view switch, folders or starters for claude.ai.
  expect(document.body.querySelector('[aria-label="Artifacts view"]')).toBeNull();
  await click(button(/^Mascot directions/), 'Mascot directions');
  expect(openUrl).toHaveBeenCalledWith('https://claude.ai/artifacts/3');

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
