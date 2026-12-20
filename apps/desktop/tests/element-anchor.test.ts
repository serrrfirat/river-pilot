// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { elementAnchor, elementTarget, ELEMENT_RUNTIME } from '../src/elementAnchor';

it('bounds and validates every step before treating an anchor as an element', () => {
  const path = 'body > img:nth-child(2)';
  expect(elementTarget({ exact: path })).toBeUndefined();
  expect(elementAnchor(path, '1', 1, 0)).toBeUndefined();
  expect(elementAnchor(path, '2', 1, 'secret')).toBeUndefined();
  expect(elementAnchor('body > script:nth-child(1)', '2', 1, 0)).toBeUndefined();
  expect(elementAnchor(path + '[src]', '2', 1, 0)).toBeUndefined();
  expect(
    elementAnchor('body' + ' > div:nth-child(1)'.repeat(33), Array(33).fill('1').join('.'), 1, 0),
  ).toBeUndefined();
  const anchor = elementAnchor(
    'body' + ' > section:nth-child(999999)'.repeat(32),
    Array(32).fill('999999').join('.'),
    9,
    0,
  )!;
  expect(anchor.suffix!.length).toBeLessThan(256);
  expect(anchor.exact.length).toBeLessThan(4096);
  expect(elementTarget(anchor)?.revision).toBe(9);
});

it('highlights a duplicate, selects its parent and refuses to retarget a reordered card', () => {
  const html = `<body><section><h2>One</h2><button>Run</button></section>
    <section><h2>Two</h2><button onclick="private()">Run<span hidden>private</span></button><textarea>private</textarea><img src="private"></section></body>`;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const card = doc.querySelectorAll('section')[1];
  const button = card.querySelector('button')!;
  const point = vi.fn((): Element => button);
  doc.elementFromPoint = point;
  for (const node of doc.body.querySelectorAll('*')) {
    node.getClientRects = () => [new DOMRect(0, 0, 100, 100)] as unknown as DOMRectList;
    node.scrollIntoView = vi.fn();
  }
  const parent = { postMessage: vi.fn() };
  const sandbox = { parent, addEventListener: vi.fn() };
  // Run only the trusted built-in picker in a synthetic window, not any page script.
  new Function('window', 'document', 'getComputedStyle', ELEMENT_RUNTIME)(sandbox, doc, () => ({
    visibility: 'visible',
  }));
  const message = sandbox.addEventListener.mock.calls[0][1];
  const request = (action: string, fields: object = {}) => {
    message({ source: parent, data: { type: 'river-pilot.element', id: 1, action, ...fields } });
    return parent.postMessage.mock.calls.at(-1)![0];
  };
  const picked = request('pick', { x: 5, y: 5 });
  expect(picked.path).toBe('body > section:nth-child(2) > button:nth-child(2)');
  const anchor = elementAnchor(
    picked.path,
    picked.counts,
    3,
    picked.identity,
    html,
    picked.checksum,
  )!;
  expect(elementTarget(anchor)?.preview).toBe('Run');
  expect(JSON.stringify(anchor)).not.toContain('private');
  expect(request('parent').path).toBe('body > section:nth-child(2)');
  expect(request('step').path).toContain('h2:nth-child(1)');
  for (const tag of ['textarea', 'img']) {
    point.mockReturnValue(card.querySelector(tag)!);
    const result = request('pick', { x: 20, y: 10 });
    expect(result.path).toContain(tag);
    expect(result.checksum).toBe(0);
    expect(JSON.stringify(result)).not.toContain('private');
  }
  const { path, counts, identity } = picked;
  expect(request('locate', { path, counts, identity }).path).toBe(path);
  expect(button.scrollIntoView).toHaveBeenCalled();
  doc.body.prepend(card);
  expect(request('locate', { path, counts, identity }).path).toBeUndefined();
  // Even without a connected original, check the card identity.
  card.remove();
  doc.body.prepend(card.cloneNode(true));
  expect(request('locate', { path, counts, identity }).path).toBeUndefined();
  expect(doc.head.querySelector('style')).toBeNull();
});
