// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { backend } from '../src/api';
import { Markdown } from '../src/Markdown';
import { openingOf } from '../src/next/data/markdownFiles';
import { readLinksAhead, resetLinkPreviews } from '../src/next/data/linkPreviews';
import { LinkCards } from '../src/next/ui/LinkCards';

vi.mock('../src/api', () => ({
  act: vi.fn(),
  backend: vi.fn(),
  workflow: vi.fn(async () => null),
  isLinkError: () => false,
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string) =>
    command === 'preview_document'
      ? {
          kind: 'text',
          document: { path: '', content: '# Alerts plan\n\nOne text per tide.', hash: '' },
        }
      : null,
  ),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));

const CARD = 'https://app.basecamp.com/1/buckets/2/card_tables/cards/3';
const PAGE = 'https://example.com/tides';
const ready = { state: 'ready', source: 'Basecamp', title: 'Tide alerts', status: 'In review' };
let root: Root;
let host: HTMLElement;

const card = () => document.querySelector('.link-card');
const link = (words: string) =>
  [...host.querySelectorAll('a')].find((each) => each.textContent === words)!;
const over = (target: Element) =>
  act(async () => void target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  resetLinkPreviews();
  vi.mocked(backend).mockReset().mockResolvedValue(null);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () =>
    root.render(
      <>
        <div className="md-body">
          <Markdown
            text={`[Alerts](${CARD}) and [tides](${PAGE}), [plan](docs/plan.md), [code](src/tides.ts)`}
          />
        </div>
        <p id="away">away</p>
        <LinkCards projects={[]} />
      </>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('shows a card at once while the host is slow, then what the link leads to', async () => {
  let answer!: (value: unknown) => void;
  vi.mocked(backend).mockReturnValue(new Promise((resolve) => (answer = resolve)));
  await over(link('Alerts'));
  expect(card()).toBeNull();
  await pass(300);
  expect(card()!.textContent).toContain('Alerts');
  expect(card()!.querySelector('.lc-wait')).not.toBeNull();
  await act(async () => answer(ready));
  expect(card()!.textContent).toContain('Tide alerts');
  expect(card()!.textContent).toContain('In review');
});

it('stays while the pointer crosses onto it, and goes when the pointer leaves', async () => {
  vi.mocked(backend).mockResolvedValue(ready);
  await over(link('Alerts'));
  await pass(300);
  await over(document.querySelector('#away')!);
  await pass(100);
  await over(card()!);
  await pass(1000);
  expect(card()).not.toBeNull();
  await over(document.querySelector('#away')!);
  await pass(300);
  expect(card()).toBeNull();
});

it('closes on Escape without passing the key on', async () => {
  vi.mocked(backend).mockResolvedValue(ready);
  const heard = vi.fn();
  document.addEventListener('keydown', heard);
  await over(link('Alerts'));
  await pass(300);
  await act(
    async () =>
      void document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ),
  );
  document.removeEventListener('keydown', heard);
  expect(card()).toBeNull();
  expect(heard).not.toHaveBeenCalled();
});

it('reads an answer’s links ahead, and a web page only once it is pointed at', async () => {
  vi.mocked(backend).mockImplementation(async (_, params) => {
    const { url, ahead } = params as { url: string; ahead?: boolean };
    if (url === CARD) return ready;
    return ahead ? { state: 'later' } : { state: 'ready', title: 'Why tides rise' };
  });
  await over(host.querySelector('.md-body')!);
  await pass(0);
  expect(vi.mocked(backend).mock.calls.map(([, params]) => params)).toEqual([
    { url: CARD, ahead: true },
    { url: PAGE, ahead: true },
  ]);
  await over(link('Alerts'));
  await pass(300);
  expect(card()!.textContent).toContain('Tide alerts');
  expect(backend).toHaveBeenCalledTimes(2);
  await over(link('tides'));
  await pass(0);
  expect(backend).toHaveBeenLastCalledWith('link_preview', { url: PAGE });
  expect(card()!.textContent).toContain('Why tides rise');
});

it('says where the link goes when the host cannot read it', async () => {
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.mocked(backend).mockRejectedValue(new Error('Unknown backend operation: link_preview'));
  await over(link('tides'));
  await pass(300);
  expect(card()!.textContent).toBe('example.comexample.com/tides');
});

it('offers the connector a work tool’s link needs', async () => {
  vi.mocked(backend).mockResolvedValue({ state: 'connect', source: 'Basecamp' });
  await over(link('Alerts'));
  await pass(300);
  expect(card()!.querySelector('.lc-fix')!.textContent).toBe('Connect Basecamp');
});

it('asks for a few links at a time', async () => {
  vi.mocked(backend).mockReturnValue(new Promise(() => {}));
  readLinksAhead(Array.from({ length: 30 }, (_, n) => `${CARD}${n}`));
  expect(backend).toHaveBeenCalledTimes(3);
});

it('shows a Markdown file’s title and opening, and no card for other files', async () => {
  await over(link('code'));
  await pass(600);
  expect(card()).toBeNull();
  await over(link('plan'));
  await pass(300);
  expect(card()!.querySelector('strong')!.textContent).toBe('Alerts plan');
  expect(card()!.querySelector('.lc-doc')!.textContent).toBe('One text per tide.');
});

it('keeps code, tables and front matter out of a document’s opening', () => {
  const { title, blocks } = openingOf(
    '---\nkey: 1\n---\n# Plan\n\nWhy **this**.\n\n## Code\n\n```ts\nsecret()\n```\n\n## Next\n\n- [x] One\n- Two\n\n| a |\n| - |\n| b |',
  );
  expect(title).toBe('Plan');
  expect(blocks).toEqual([
    { kind: 'text', text: 'Why this.' },
    { kind: 'heading', text: 'Next' },
    { kind: 'item', text: 'One', done: true },
    { kind: 'item', text: 'Two' },
  ]);
});
