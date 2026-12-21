// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { TalkFold } from '../src/next/conversation/TalkFold';
import { latestReview, reviewOfPr, verdictOf } from '../src/next/data/verdict';
import type { Item, PullRequest } from '../src/types';

vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn(), workflow: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const HEAD = '3f9a1c2e7b4d5a6c8e9f0a1b2c3d4e5f6a7b8c9d';
const BASE = '91be0d4c';

let seq = 0;
const report = (text: string, fields: Partial<Item> = {}): Item => ({
  id: `r${++seq}`,
  threadId: 'author',
  kind: 'peer',
  state: 'complete',
  from: 'reviewer',
  text,
  at: '2026-12-21T19:30:00.000Z',
  peer: { kind: 'result', requestId: `req${seq}` },
  ...fields,
});
const pr = { number: 42, headRefOid: HEAD, title: 'Fix the ledger' } as PullRequest;

afterEach(() => {
  document.body.innerHTML = '';
});

it("reads a report's last verdict line, however it is set", () => {
  expect(verdictOf('No findings.\n\nVerdict: approved')).toBe('approved');
  expect(verdictOf('**Verdict:** Changes asked — one blocker')).toBe('changes');
  expect(verdictOf('> verdict - changes requested')).toBe('changes');
  expect(verdictOf('Verdict: changes asked\n…then fixed.\nVerdict: approved')).toBe('approved');
  // A word in passing is no verdict.
  expect(verdictOf('The verdict is still out; approved once CI passes.')).toBeUndefined();
  expect(verdictOf('Blockers: none')).toBeUndefined();
});

it('takes the newest report with a verdict, from another thread only', () => {
  const older = report('Verdict: changes asked');
  const newer = report('Verdict: approved');
  const mine = { ...report('Verdict: approved'), kind: 'assistant', from: undefined } as Item;
  expect(latestReview([older, newer, mine])?.verdict).toBe('approved');
  expect(latestReview([report('Still reading', { peer: { kind: 'progress' } })])).toBeUndefined();
});

it('speaks for a pull request only when the review names the commit it holds now', () => {
  const current = report(`Reviewed ${HEAD.slice(0, 7)} against ${BASE}.\n\nVerdict: approved`);
  expect(reviewOfPr([current], pr)?.verdict).toBe('approved');
  // Pushed again since: the verdict was on an older commit.
  const stale = report(`Reviewed 0badc0de against ${BASE}.\n\nVerdict: approved`);
  expect(reviewOfPr([stale], pr)).toBeUndefined();
  // Names no commit at all: nothing ties it to what the pull request holds.
  expect(reviewOfPr([report('Verdict: approved')], pr)).toBeUndefined();
  // A long report comes in parts: the commit in the first, the verdict in the last.
  const first = report(`Head ${HEAD}\n\nFindings…`, {
    peer: { kind: 'result', requestId: 'long' },
  });
  const last = report('…\n\nVerdict: changes asked', {
    peer: { kind: 'result', requestId: 'long' },
  });
  expect(reviewOfPr([first, last], pr)?.verdict).toBe('changes');
});

it("leads the folded line with the reviewer's verdict", async () => {
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  const names = { reviewer: 'Review: fix-ledger' };
  const run = (text: string) => ({ kind: 'talk' as const, id: 't', entries: [report(text)] });
  await act(async () =>
    root.render(<TalkFold run={run('Verdict: approved')} names={names} cwd="/" />),
  );
  const line = document.querySelector('.tk .wf-h')!;
  expect(line.querySelector('.tk-v')?.textContent).toBe('Approved');
  expect(line.querySelector('.tk-i.is-approved')).not.toBeNull();
  expect(line.textContent).toContain('Heard from Review: fix-ledger');

  await act(async () =>
    root.render(
      <TalkFold run={run('One blocker.\n\nVerdict: changes asked')} names={names} cwd="/" />,
    ),
  );
  expect(document.querySelector('.tk-v')?.textContent).toBe('Changes asked');

  // Talk with no verdict stays the quiet line it was.
  await act(async () =>
    root.render(<TalkFold run={run('Done with the migration.')} names={names} cwd="/" />),
  );
  expect(document.querySelector('.tk-v')).toBeNull();
  expect(document.querySelector('.tk-i')?.className).toBe('tk-i');
  await act(async () => root.unmount());
});
