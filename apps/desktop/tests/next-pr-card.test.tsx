// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { workflow } from '../src/api';
import type { HumanNeed } from '../src/NeedsYou';
import { leadOf, standingOf } from '../src/next/data/prRundown';
import { appStore } from '../src/next/data/store';
import { NeedsPage } from '../src/next/pages/NeedsPage';
import { usePrWordsAhead } from '../src/next/pages/PrCard';
import type { PullRequest, Thread } from '../src/types';

vi.mock('../src/api', () => ({
  act: vi.fn(),
  backend: vi.fn(async () => null),
  workflow: vi.fn(),
  isLinkError: () => false,
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));

const chief = {
  id: 'chief',
  title: 'Chief of Staff',
  cwd: '/home/dev/Documents/Chief of Staff',
  status: 'idle',
  placement: 'active',
  delegate: true,
} as Thread;
const BODY =
  '<!-- template -->\n## Summary\n\nTotals counted `today` twice.\n\n```ts\nconst secret = 1;\n```\n\n- [x] Checked';
const pull = (number: number) =>
  ({
    id: `pr${number}`,
    threadId: 'captain',
    url: `https://github.com/acme/app/pull/${number}`,
    title: 'fix(dashboard): count days once',
    number,
    state: 'OPEN',
    checks: 'passed',
    reviewDecision: 'APPROVED',
    headRefOid: '3f9a1c2e',
    error: null,
  }) as PullRequest;
const need = (number: number, more: Partial<HumanNeed> = {}) =>
  ({
    id: `pr_approval:${number}`,
    kind: 'pr_approval',
    declaredKind: 'pr_approval',
    dismissed: false,
    version: '',
    title: `Dashboard total · #${number}`,
    url: pull(number).url,
    threadId: 'captain',
    threadTitle: 'Captain',
    since: '2026-12-22T07:05:00Z',
    action: 'merge',
    pr: pull(number),
    ...more,
  }) as HumanNeed;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let rundown: () => Promise<unknown>;
const asked = () => vi.mocked(workflow).mock.calls.filter(([, op]) => op === 'pr_rundown').length;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.mocked(workflow)
    .mockReset()
    .mockImplementation(async (_, operation, input) => {
      if (operation === 'pr_rundown') return rundown();
      const number = Number(
        String((input as { url: string }).url)
          .split('/')
          .pop(),
      );
      return { pr: { ...pull(number), body: BODY } };
    });
  appStore.set({ threads: [chief], notices: [], needsHuman: [] });
  host = document.createElement('div');
  host.className = 'rp';
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  react(() => root.unmount());
  host.remove();
  appStore.set({ threads: [] });
});
const show = (needs: HumanNeed[]) =>
  react(async () => root.render(<NeedsPage needs={needs} projects={[]} />));

it('tells the change in plain words, with the description folded and GitHub a quiet link', async () => {
  let write!: (value: unknown) => void;
  rundown = () => new Promise((resolve) => (write = resolve));
  await show([need(1)]);
  expect(host.querySelector('.prb .ic-sk')).not.toBeNull();
  await react(async () =>
    write({ title: '', body: BODY, rundown: 'A week no longer shows as eight days.' }),
  );
  expect(host.querySelector('.prb-lead')?.textContent).toBe(
    'A week no longer shows as eight days.',
  );
  expect(host.querySelector('.prb-now')?.textContent).toBe(
    'Checks passed and a reviewer approved it. Captain is waiting for your go-ahead to merge it.',
  );
  expect(host.querySelector('.dec-bar .pri')).toBeNull();
  expect(host.querySelector('.dec-bar .link')?.textContent).toBe('Open on GitHub');
  expect(host.textContent).not.toContain('const secret');
  await react(async () => host.querySelector<HTMLButtonElement>('.prb-own > button')!.click());
  expect(host.querySelector('.prb-own .md-body')?.textContent).toContain('Checked');
  expect(host.querySelector('.prb-own .md-body')?.textContent).not.toContain('template');
});

it('leads with the description when no rundown can be written, as on an older host', async () => {
  rundown = () => Promise.reject(new Error('Unknown River Pilot operation: pr_rundown'));
  await show([need(2)]);
  expect(host.querySelector('.prb-lead')?.textContent).toBe('Totals counted today twice.');
});

it('asks for no rundown when the thread explained it', async () => {
  rundown = () => Promise.resolve(null);
  await show([need(3, { context: 'A week showed as eight days.' })]);
  expect(asked()).toBe(0);
  expect(host.querySelector('.dec-ctx')?.textContent).toBe('A week showed as eight days.');
  expect(host.querySelector('.prb-lead')).toBeNull();
});

function Ahead({ needs, open }: { needs: HumanNeed[]; open?: boolean }) {
  usePrWordsAhead(needs);
  return open ? <NeedsPage needs={needs} projects={[]} /> : null;
}

it('has the rundowns before Needs you opens, a few at a time, and each once', async () => {
  const writes: ((value: unknown) => void)[] = [];
  rundown = () => new Promise((resolve) => writes.push(resolve));
  const needs = [
    ...[11, 12, 13, 14].map((number) => need(number)),
    need(15, { context: 'Said already.' }),
    need(16, { dismissed: true }),
  ];
  const render = (open = false) =>
    react(async () => root.render(<Ahead needs={[...needs]} open={open} />));
  const answer = { title: '', body: BODY, rundown: 'Days count once.' };
  await render();
  expect(asked()).toBe(3);
  await react(async () => writes[0](answer));
  expect(asked()).toBe(4);
  await react(async () => writes.slice(1).forEach((write) => write(answer)));
  await render();
  expect(asked()).toBe(4);
  // Opened, the card has its words in its first frame.
  react(() => root.render(<Ahead needs={needs} open />));
  expect(host.querySelector('.ic-sk')).toBeNull();
  expect(host.querySelector('.prb-lead')?.textContent).toBe('Days count once.');
  expect(asked()).toBe(4);
});

it('does not ask again and again for a rundown that failed', async () => {
  rundown = () => Promise.reject(new Error('The link is down'));
  const needs = [need(21)];
  for (let round = 0; round < 3; round++)
    await react(async () => root.render(<Ahead needs={[...needs]} />));
  expect(asked()).toBe(1);
});

it('takes the first plain words of a description', () => {
  expect(leadOf('# Title\n\n| a |\n| - |\n\n- Fix search\n- Clip labels')).toBe(
    'Fix search. Clip labels.',
  );
  expect(leadOf('## Only\n\n```\ncode\n```')).toBe('');
  expect(leadOf(`${'One plain sentence here. '.repeat(40)}`).length).toBeLessThanOrEqual(361);
});

it('says how it stands', () => {
  const words = (more: Partial<PullRequest>, action: HumanNeed['action']) =>
    standingOf({ ...pull(4), reviewDecision: '', ...more }, action, undefined, 'Captain').words;
  expect(words({ checks: 'failed' }, 'checks failed')).toBe('Some checks failed.');
  expect(words({ reviewDecision: 'CHANGES_REQUESTED' }, 'changes requested')).toBe(
    'Checks passed, but the reviewer asked for changes.',
  );
  expect(words({ checks: 'none' }, 'conflict')).toBe(
    'It clashes with newer work and has to be updated first.',
  );
  expect(words({ checks: 'none' }, 'pending')).toBe('Captain brought this to you.');
});
