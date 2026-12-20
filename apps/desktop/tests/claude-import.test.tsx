// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { backend } from '../src/api';
import type { ClaudeAccountStatus } from '../src/ClaudeAccount';
import { ClaudeImportDialog } from '../src/ClaudeImport';
import { ClaudeImportHost, openClaudeImport } from '../src/next/artifacts/ClaudeImportSheet';
import {
  CLAUDE_IMPORT_EVENT,
  importSummary,
  resetClaudeImportForTests,
  type ClaudeArtifact,
} from '../src/claudeImport';

vi.mock('../src/api', () => ({ backend: vi.fn() }));
// The host announces each change; the tests call `announce` where it would.
const listeners = new Map<string, (event: { payload: unknown }) => void>();
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.set(event, handler);
    return () => listeners.delete(event);
  }),
}));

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
  {
    url: 'https://claude.ai/artifacts/1',
    title: 'Q1 roadmap',
    updated: '2 hours ago',
    imported: null,
  },
  { url: 'https://claude.ai/artifacts/2', title: 'Pricing copy', updated: '9 Dec', imported: null },
  {
    url: 'https://claude.ai/artifacts/3',
    title: 'Offsite agenda',
    updated: '18 Nov',
    imported: 'artifact-3',
  },
];

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let status: ClaudeAccountStatus;
let calls: { method: string; params: Record<string, unknown> }[];
let list: () => Promise<unknown>;
const close = vi.fn();

const text = () => document.body.textContent ?? '';
const button = (label: string | RegExp) =>
  [...document.body.querySelectorAll('button')].find((each) =>
    typeof label === 'string' ? each.textContent === label : label.test(each.textContent ?? ''),
  );
const box = (title: string) =>
  [...document.body.querySelectorAll('label')]
    .find((each) => each.textContent?.includes(title))
    ?.querySelector('input') as HTMLInputElement;

async function click(target: HTMLElement | undefined, what = 'it') {
  expect(target, `no ${what} in: ${text()}`).toBeTruthy();
  await act(async () => target!.click());
}

async function hear(payload: unknown) {
  await act(async () => listeners.get(CLAUDE_IMPORT_EVENT)?.({ payload }));
}

async function open() {
  await act(async () => root.render(<ClaudeImportDialog threadId="thread-1" close={close} />));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  HTMLDialogElement.prototype.showModal = vi.fn();
  HTMLDialogElement.prototype.close = vi.fn();
  resetClaudeImportForTests();
  status = { ...signedIn };
  calls = [];
  list = async () => ({ artifacts: LISTED });
  vi.mocked(backend).mockImplementation(async (method: string, params: object) => {
    calls.push({ method, params: params as Record<string, unknown> });
    if (method === 'claude_account_status') return status;
    if (method === 'claude_account_begin') return (status = { ...status, pending: true });
    if (method === 'claude_artifacts_list') return list();
    if (method === 'claude_artifacts_import')
      return { started: true, total: (params as { artifacts: unknown[] }).artifacts.length };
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
});

it('lists the claude.ai artifacts, picks the new ones, and follows the import to its end', async () => {
  await open();
  expect(calls.map((call) => call.method)).toContain('claude_artifacts_list');
  expect(text()).toContain('Q1 roadmap');
  // One already brought over says so, and isn't picked again unless asked.
  expect(text()).toContain('Already here');
  expect(box('Q1 roadmap').checked).toBe(true);
  expect(box('Offsite agenda').checked).toBe(false);

  await click(box('Pricing copy'), 'Pricing copy');
  await click(button('Import'), 'Import');
  const asked = calls.find((call) => call.method === 'claude_artifacts_import');
  expect(asked?.params).toEqual({
    threadId: 'thread-1',
    artifacts: [{ url: 'https://claude.ai/artifacts/1', title: 'Q1 roadmap' }],
  });
  // It shows as under way before the host says anything.
  expect(text()).toContain('Bringing over 1 of 1: Q1 roadmap');
  expect(button('Import')?.disabled).toBe(true);

  await hear({ done: 0, total: 1, title: 'Q1 roadmap' });
  await hear({
    done: 1,
    total: 1,
    finished: true,
    results: [
      { url: 'https://claude.ai/artifacts/1', title: 'Q1 roadmap', id: 'a1', state: 'imported' },
    ],
  });
  expect(text()).toContain('Brought over 1 artifact.');
  await click(button('Done'), 'Done');
  expect(close).toHaveBeenCalled();

  // Opened again, the one just brought over is already here.
  await act(async () => root.render(<></>));
  list = async () => new Promise(() => {});
  await open();
  const row = [...document.body.querySelectorAll('li')].find((each) =>
    each.textContent?.includes('Q1 roadmap'),
  );
  expect(row?.textContent).toContain('Already here');
});

it('says which artifacts did not come over, and why', async () => {
  await open();
  await click(button('Import 2'), 'Import 2');
  await hear({
    done: 2,
    total: 2,
    finished: true,
    results: [
      { url: 'https://claude.ai/artifacts/1', title: 'Q1 roadmap', id: 'a1', state: 'updated' },
      {
        url: 'https://claude.ai/artifacts/2',
        title: 'Pricing copy',
        state: 'failed',
        reason: 'Claude Code didn’t hand over the whole page.',
      },
    ],
  });
  expect(text()).toContain('Updated 1 artifact to its newest version. 1 didn’t come over.');
  expect(text()).toContain('Claude Code didn’t hand over the whole page.');
});

it('asks to sign in with Claude first, and lists once signed in', async () => {
  status = { ...signedIn, signedIn: false, email: null, plan: null };
  await open();
  expect(calls.map((call) => call.method)).not.toContain('claude_artifacts_list');
  expect(text()).toContain('River Pilot never sees your account');
  await click(button('Sign in with Claude'), 'Sign in with Claude');
  expect(calls.map((call) => call.method)).toContain('claude_account_begin');

  status = { ...signedIn };
  await act(async () => listeners.get('river-pilot-claude-account')?.({ payload: null }));
  expect(calls.map((call) => call.method)).toContain('claude_artifacts_list');
  expect(text()).toContain('Q1 roadmap');
});

it('keeps a listing that failed in the dialog, with a way to try again', async () => {
  list = async () => {
    throw new Error('Claude Code ended without finishing (exit status: 1)');
  };
  await open();
  expect(document.body.querySelector('[role="alert"]')?.textContent).toContain(
    'Claude Code ended without finishing',
  );
  list = async () => ({ artifacts: [] });
  await click(button('Try again'), 'Try again');
  expect(text()).toContain('You have no artifacts on claude.ai yet.');
});

it('brings them into the Chief’s library from the new app’s sheet', async () => {
  await act(async () => root.render(<ClaudeImportHost chief="chief-1" />));
  expect(text()).not.toContain('Bring your claude.ai artifacts');
  await act(async () => openClaudeImport());
  expect(text()).toContain('Bring your claude.ai artifacts');
  expect(text()).toContain('Here already');
  await click(button('Bring over 2 artifacts'), 'Bring over 2 artifacts');
  const asked = calls.find((call) => call.method === 'claude_artifacts_import');
  expect(asked?.params.threadId).toBe('chief-1');
  expect(text()).toContain('Bringing over 1 of 2: Q1 roadmap');
  await hear({
    done: 2,
    total: 2,
    finished: true,
    results: [
      {
        url: 'https://claude.ai/artifacts/1',
        title: 'Q1 roadmap',
        id: 'a1',
        state: 'imported',
        linked: true,
      },
      { url: 'https://claude.ai/artifacts/2', title: 'Pricing copy', id: 'a2', state: 'imported' },
    ],
  });
  expect(text()).toContain('Brought over 2 artifacts.');
  expect(text()).toContain('Linked to its claude.ai page');
  await click(button('Done'), 'Done');
  expect(text()).not.toContain('Brought over from claude.ai');
});

it('sums an import up in words', () => {
  const result = (state: 'imported' | 'updated' | 'unchanged' | 'failed') => ({
    url: '',
    title: '',
    state,
  });
  expect(importSummary([result('imported'), result('imported'), result('unchanged')])).toBe(
    'Brought over 2 artifacts. 1 was already up to date.',
  );
  expect(importSummary([result('failed'), result('failed')])).toBe('2 didn’t come over.');
  expect(importSummary([result('updated'), result('updated')])).toBe(
    'Updated 2 artifacts to their newest versions.',
  );
});
