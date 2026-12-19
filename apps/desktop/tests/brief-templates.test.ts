// @vitest-environment jsdom
import { createRequire } from 'node:module';
import { TextEncoder } from 'node:util';
import { describe, expect, it } from 'vitest';
import { briefFileHtml, prepareBriefHtml } from '../src/briefHtml';
import { TEMPLATE_RUNTIME } from '../src/briefTemplates';

const page = (body: string) =>
  `<!DOCTYPE html><html lang="en"><head><title>T</title></head><body>${body}</body></html>`;

const deckHtml = `<main data-rp-deck="review">
<section data-rp-slide data-layout="title"><h1>One</h1></section>
<section data-rp-slide><h2>Two</h2><aside data-rp-notes>Say two</aside></section>
<section data-rp-slide><h2>Three</h2></section>
</main>`;

const sheetHtml = `<table data-rp-sheet="tasks" data-rp-totals>
<thead><tr><th>Task</th><th data-type="number">Hours</th></tr></thead>
<tbody><tr><td>Write</td><td>3</td></tr><tr><td>Ship</td><td>4</td></tr></tbody>
</table>`;

describe('templates in the reader', () => {
  const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');

  it('adds the starters only to pages that use them', () => {
    const plain = parse(prepareBriefHtml(page('<p>Hello</p>'), 'light'));
    expect(plain.querySelector('[data-river-pilot-templates]')).toBeNull();

    const doc = parse(
      prepareBriefHtml(page('<article data-rp-doc><h1>Doc</h1></article>'), 'light'),
    );
    expect(doc.querySelector('style[data-river-pilot-templates]')).not.toBeNull();
    // A document needs no script unless it asks for contents.
    expect(doc.querySelector('script[data-river-pilot-templates]')).toBeNull();
  });

  it('puts the look after the base styles and the runtime before the author’s scripts', () => {
    const doc = parse(
      prepareBriefHtml(page(`${deckHtml}<script>window.mine = 1;</script>`), 'dark'),
    );
    const base = doc.querySelector('style[data-river-pilot-brief-base]')!;
    const look = doc.querySelector('style[data-river-pilot-templates]')!;
    const runtime = doc.querySelector('script[data-river-pilot-templates]')!;
    const author = [...doc.querySelectorAll('script')].find((each) =>
      each.textContent?.includes('window.mine'),
    )!;
    expect(base.compareDocumentPosition(look) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(look.compareDocumentPosition(runtime) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(runtime.compareDocumentPosition(author) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(runtime.textContent).toBe(TEMPLATE_RUNTIME);
  });

  it('styles a downloaded deck without running anything', async () => {
    const file = await briefFileHtml(page(deckHtml), 'Review', 'light');
    expect(file).toContain('counter-reset: rp-slide');
    expect(file).not.toMatch(/<script/i);
    expect(file).toContain('data-rp-slide');
  });
});

type Sent = { jsonrpc: string; id: string; method: string; params: Record<string, unknown> };

/**
 * A page that runs the template runtime inside a frame whose parent is
 * River Pilot, answering `tools/call` with `answer` (or never, for `null`).
 */
function frame(body: string, answer: ((sent: Sent) => unknown) | null) {
  const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
    JSDOM: new (
      html: string,
      options: { url: string; runScripts: 'outside-only'; pretendToBeVisual: boolean },
    ) => { window: Window & typeof globalThis & { eval(code: string): unknown } };
  };
  const host = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
    url: 'https://host.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  }).window;
  const dom = new JSDOM(page(body), {
    url: 'https://page.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const win = dom.window;
  const sent: Sent[] = [];
  host.postMessage = ((message: Sent) => {
    sent.push(message);
    if (!answer) return;
    const result = answer(message);
    queueMicrotask(() =>
      win.dispatchEvent(
        new win.MessageEvent('message', {
          data: { jsonrpc: '2.0', id: message.id, result },
          source: host,
        }),
      ),
    );
  }) as Window['postMessage'];
  Object.defineProperty(win, 'parent', { value: host });
  Object.assign(win, { TextEncoder });
  Object.assign(win.Element.prototype, { scrollIntoView() {} });
  if (!('CSS' in win)) {
    Object.assign(win, { CSS: { escape: (text: string) => text.replace(/["\\]/g, '\\$&') } });
  }
  win.eval(TEMPLATE_RUNTIME);
  const key = (target: Element, name: string, init: KeyboardEventInit = {}) =>
    target.dispatchEvent(
      new win.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init }),
    );
  return { win, doc: win.document, sent, key };
}

const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const tool = (result: Record<string, unknown>) => ({
  content: [{ type: 'text', text: JSON.stringify(result) }],
  structuredContent: result,
});

describe('the template runtime', () => {
  it('shows one slide at a time and moves through them by keyboard', async () => {
    const { doc, key } = frame(deckHtml, null);
    // It starts once the page has loaded.
    await settle();
    const deck = doc.querySelector('[data-rp-deck]')!;
    const current = () => doc.querySelector('[data-rp-slide][data-rp-current]')?.textContent;
    const count = () => doc.querySelector('.rp-deck-count')?.textContent;
    expect(deck.getAttribute('data-view')).toBe('slide');
    expect(current()).toBe('One');
    expect(count()).toBe('1 / 3');
    // Each slide sits in a frame the size of the slide.
    expect(doc.querySelectorAll('.rp-slide-frame > [data-rp-slide]')).toHaveLength(3);

    key(doc.body, 'ArrowRight');
    expect(current()).toContain('Two');
    expect(count()).toBe('2 / 3');
    key(doc.body, 'n');
    const notes = doc.querySelector<HTMLElement>('.rp-deck-notes')!;
    expect(notes.hidden).toBe(false);
    expect(notes.textContent).toBe('Say two');
    key(doc.body, 'End');
    expect(current()).toBe('Three');
    expect(doc.querySelector<HTMLButtonElement>('[aria-label="Next slide"]')!.disabled).toBe(true);

    key(doc.body, 'Escape');
    expect(deck.getAttribute('data-view')).toBe('all');
    const first = doc.querySelector<HTMLElement>('[data-rp-slide]')!;
    first.focus();
    key(first, 'Enter');
    expect(deck.getAttribute('data-view')).toBe('slide');
    expect(current()).toBe('One');
  });

  it('opens a sheet from its shared data and keeps what people type there', async () => {
    const { doc, sent, key } = frame(sheetHtml, (message) => {
      const name = (message.params as { name: string }).name;
      if (name === 'read_data') {
        return tool({
          record: {
            value: {
              columns: ['Task', 'Hours'],
              rows: [
                ['Write', '3'],
                ['Test', '2'],
              ],
            },
          },
        });
      }
      return tool({ record: { revision: 2 } });
    });
    await settle();
    const cells = () =>
      [...doc.querySelectorAll('tbody tr')].map((row) =>
        [...row.querySelectorAll('td[data-col]')].map((cell) => cell.textContent),
      );
    expect(cells()).toEqual([
      ['Write', '3'],
      ['Test', '2'],
    ]);
    expect(doc.querySelector('tfoot')!.textContent).toBe('Total5');
    expect(sent[0]).toMatchObject({
      method: 'tools/call',
      params: { name: 'read_data', arguments: { collection: 'sheets', key: 'tasks' } },
    });

    const hours = doc.querySelector<HTMLElement>('tbody tr:nth-child(2) td[data-col="1"]')!;
    hours.focus();
    key(hours, '7');
    expect(hours.hasAttribute('data-editing')).toBe(true);
    key(hours, 'Enter');
    expect(hours.hasAttribute('data-editing')).toBe(false);
    expect(doc.querySelector('tfoot')!.textContent).toBe('Total10');
    expect(doc.querySelector('.rp-template-status')!.textContent).toBe('Saving…');

    await settle(450);
    const write = sent.find(
      (message) => (message.params as { name: string }).name === 'write_data',
    );
    expect(write?.params).toEqual({
      name: 'write_data',
      arguments: {
        collection: 'sheets',
        key: 'tasks',
        value: {
          columns: ['Task', 'Hours'],
          rows: [
            ['Write', '3'],
            ['Test', '7'],
          ],
        },
      },
    });
    expect(doc.querySelector('.rp-template-status')!.textContent).toBe('Saved');
  });

  it('keeps a sheet in the page when no host keeps it', async () => {
    const { win, doc, key } = frame(sheetHtml, () => ({
      content: [{ type: 'text', text: 'This page has no tools to call' }],
      isError: true,
    }));
    await settle();
    const task = doc.querySelector<HTMLElement>('tbody td[data-col="0"]')!;
    task.focus();
    key(task, 'Delete');
    await settle(450);
    expect(JSON.parse(win.localStorage.getItem('rp-sheets:tasks')!)).toEqual({
      columns: ['Task', 'Hours'],
      rows: [
        ['', '3'],
        ['Ship', '4'],
      ],
    });
    expect(doc.querySelector('.rp-template-status')!.textContent).toBe('Saved on this computer');
  });

  it('adds, moves and removes sticky notes on a board', async () => {
    const { doc, sent, key } = frame(
      `<div data-rp-board="retro"><div data-rp-note data-id="a" data-color="pink" style="left:40px;top:50px">Flaky deploys</div></div>`,
      (message) =>
        tool((message.params as { name: string }).name === 'read_data' ? { record: null } : {}),
    );
    await settle();
    const note = doc.querySelector<HTMLElement>('[data-rp-note][data-id="a"]')!;
    expect(note.textContent).toBe('Flaky deploys');
    note.focus();
    key(note, 'ArrowRight');
    key(note, 'ArrowDown', { shiftKey: true });
    const moved = doc.querySelector<HTMLElement>('[data-rp-note][data-id="a"]')!;
    expect([moved.style.left, moved.style.top]).toEqual(['48px', '82px']);

    const add = [...doc.querySelectorAll('button')].find(
      (each) => each.textContent === 'Add note',
    )!;
    add.click();
    expect(doc.querySelectorAll('[data-rp-note]')).toHaveLength(2);
    const fresh = doc.activeElement as HTMLElement;
    expect(fresh.hasAttribute('data-editing')).toBe(true);
    key(fresh, 'Escape');

    moved.focus();
    key(doc.querySelector('[data-rp-note][data-id="a"]')!, 'Delete');
    expect(doc.querySelector('[data-rp-note][data-id="a"]')).toBeNull();

    await settle(450);
    const writes = sent.filter(
      (message) => (message.params as { name: string }).name === 'write_data',
    );
    const last = writes.at(-1)!.params as {
      arguments: { collection: string; value: { notes: unknown[] } };
    };
    expect(last.arguments.collection).toBe('boards');
    expect(last.arguments.value.notes).toHaveLength(1);
  });

  it('fills a table of contents from the headings', async () => {
    const { doc } = frame(
      `<article data-rp-doc><h1>Guide</h1><nav data-rp-toc="On this page"></nav><h2>Build</h2><h3>Checks</h3><h2 id="ship">Ship</h2></article>`,
      null,
    );
    await settle();
    const nav = doc.querySelector('[data-rp-toc]')!;
    expect(nav.getAttribute('aria-label')).toBe('On this page');
    expect([...nav.querySelectorAll('a')].map((link) => link.getAttribute('href'))).toEqual([
      '#build',
      '#checks',
      '#ship',
    ]);
    // The h3 nests under the h2 before it.
    expect(nav.querySelector('ol > li > ol > li')!.textContent).toBe('Checks');
  });
});
