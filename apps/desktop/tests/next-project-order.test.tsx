// @vitest-environment jsdom
import { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  moveProject,
  ordered,
  resetProjectOrderForTest,
  useProjectOrder,
} from '../src/next/data/projectOrder';
import { useCardSort } from '../src/next/rail/sortCards';

const KEY = 'river-pilot-next-project-order';
const projects = (...keys: string[]) => keys.map((key) => ({ key }));
const keysOf = (list: { key: string }[]) => list.map((each) => each.key);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  resetProjectOrderForTest();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it('keeps the app’s order until a project is moved, then the moved order', () => {
  const shown = projects('warp:a', 'warp:b', 'cwd:c');
  expect(keysOf(ordered(shown, []))).toEqual(['warp:a', 'warp:b', 'cwd:c']);
  moveProject(keysOf(shown), 'cwd:c', 0);
  expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual(['cwd:c', 'warp:a', 'warp:b']);
  // A new project comes after the placed ones; one that is gone keeps its place for its return.
  const order = JSON.parse(localStorage.getItem(KEY)!) as string[];
  expect(keysOf(ordered(projects('warp:a', 'warp:new', 'cwd:c'), order))).toEqual([
    'cwd:c',
    'warp:a',
    'warp:new',
  ]);
  moveProject(['cwd:c', 'warp:a', 'warp:new'], 'warp:new', 0);
  expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual(['warp:new', 'cwd:c', 'warp:a', 'warp:b']);
  // Out of range lands at the end; a move to where it is writes nothing.
  moveProject(['warp:new', 'cwd:c'], 'warp:new', 9);
  expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual(['cwd:c', 'warp:new', 'warp:a', 'warp:b']);
});

it('reads a broken saved order as none', () => {
  localStorage.setItem(KEY, '{nope');
  resetProjectOrderForTest();
  expect(keysOf(ordered(projects('b', 'a'), []))).toEqual(['b', 'a']);
  const seen: (readonly string[])[] = [];
  function Probe() {
    seen.push(useProjectOrder());
    return null;
  }
  const root = createRoot(document.createElement('div'));
  act(() => root.render(<Probe />));
  expect(seen.at(-1)).toEqual([]);
  act(() => moveProject(['b', 'a'], 'a', 0));
  expect(seen.at(-1)).toEqual(['a', 'b']);
  act(() => root.unmount());
});

/** Cards 40 px apart, 32 px tall, in a list the height of the window. */
function List({ keys, move }: { keys: string[]; move: typeof moveProject }) {
  const list = useRef<HTMLDivElement>(null);
  const names = new Map(keys.map((key) => [key, key.toUpperCase()]));
  const sort = useCardSort(list, keys, names, move);
  return (
    <>
      <div ref={list} className="rail-tree">
        {keys.map((key) => (
          <section key={key} data-project={key}>
            <div className="tg-h" onPointerDown={(event) => sort.onPointerDown(event, key)}>
              <button className="tg-c" type="button">
                fold
              </button>
              <button
                className="tg-n"
                type="button"
                onClick={() => opened.push(key)}
                onKeyDown={(event) => sort.onKeyDown(event, key)}
              >
                {key}
              </button>
            </div>
          </section>
        ))}
      </div>
      <span role="status">{sort.said}</span>
    </>
  );
}
let opened: string[] = [];

function mount(keys: string[]) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const move = vi.fn<typeof moveProject>();
  act(() => root.render(<List keys={keys} move={move} />));
  const list = host.querySelector<HTMLElement>('.rail-tree')!;
  list.getBoundingClientRect = () => ({ top: 0, bottom: 600, height: 600 }) as DOMRect;
  host.querySelectorAll<HTMLElement>('section').forEach((card, index) => {
    card.getBoundingClientRect = () => {
      const shift = Number(/translateY\((-?[\d.]+)px\)/.exec(card.style.transform)?.[1] ?? 0);
      const top = index * 40 + shift;
      return { top, bottom: top + 32, height: 32 } as DOMRect;
    };
  });
  return { host, root, move };
}

/** A mouse pointer's event at `y`, as jsdom has no PointerEvent. */
function pointer(type: string, y: number) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY: y, button: 0 });
  Object.defineProperties(event, {
    pointerId: { value: 1 },
    isPrimary: { value: true },
    pointerType: { value: 'mouse' },
  });
  return event;
}

it('drags a card by its header to where it is let go, and that click opens nothing', () => {
  vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => {
    run(0);
    return 1;
  });
  opened = [];
  const { host, root, move } = mount(['a', 'b', 'c']);
  const name = host.querySelectorAll<HTMLElement>('.tg-n')[0];
  act(() => {
    name.dispatchEvent(pointer('pointerdown', 16));
  });
  // A press that barely moves is a click.
  act(() => {
    window.dispatchEvent(pointer('pointermove', 18));
  });
  expect(host.querySelector('.is-sorting')).toBeNull();
  act(() => {
    window.dispatchEvent(pointer('pointermove', 70));
  });
  const cards = host.querySelectorAll<HTMLElement>('section');
  expect(host.querySelector('.rail-tree')?.classList.contains('is-sorting')).toBe(true);
  expect(cards[0].classList.contains('is-lifted')).toBe(true);
  expect(cards[0].style.transform).toBe('translateY(54px)');
  // Past b's middle, b makes room above.
  expect(cards[1].style.transform).toBe('translateY(-40px)');
  expect(cards[2].style.transform).toBe('');
  act(() => {
    window.dispatchEvent(pointer('pointerup', 70));
    name.click();
  });
  expect(move).toHaveBeenCalledWith(['a', 'b', 'c'], 'a', 1);
  expect(opened).toEqual([]);
  expect(cards[1].style.transform).toBe('');
  expect(host.querySelector('[role=status]')?.textContent).toBe('A moved to 2 of 3.');
  // The next click opens the project again.
  act(() => name.click());
  expect(opened).toEqual(['a']);
  act(() => root.unmount());
  host.remove();
});

it('puts the card back on Escape, and leaves the fold button to fold', () => {
  vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => {
    run(0);
    return 1;
  });
  opened = [];
  const { host, root, move } = mount(['a', 'b', 'c']);
  const name = host.querySelectorAll<HTMLElement>('.tg-n')[0];
  act(() => {
    name.dispatchEvent(pointer('pointerdown', 16));
    window.dispatchEvent(pointer('pointermove', 110));
  });
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(host.querySelector('.is-sorting')).toBeNull();
  expect(host.querySelector<HTMLElement>('section')!.style.transform).toBe('');
  act(() => {
    window.dispatchEvent(pointer('pointerup', 110));
    name.click();
  });
  expect(move).not.toHaveBeenCalled();
  expect(opened).toEqual([]);
  // A press on the fold button never lifts the card.
  act(() => {
    host.querySelector('.tg-c')!.dispatchEvent(pointer('pointerdown', 16));
    window.dispatchEvent(pointer('pointermove', 110));
  });
  expect(host.querySelector('.is-sorting')).toBeNull();
  act(() => window.dispatchEvent(pointer('pointerup', 110)));
  act(() => root.unmount());
  host.remove();
});

it('moves a card a place with ⌥↑ and ⌥↓ on its name, and says where', () => {
  const { host, root, move } = mount(['a', 'b', 'c']);
  const names = host.querySelectorAll<HTMLElement>('.tg-n');
  act(() => {
    names[1].dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }),
    );
  });
  expect(move).toHaveBeenLastCalledWith(['a', 'b', 'c'], 'b', 0);
  expect(host.querySelector('[role=status]')?.textContent).toBe('B moved to 1 of 3.');
  // The first can't go higher, and a plain arrow is left to the list.
  act(() => {
    names[0].dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }),
    );
    names[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  });
  expect(move).toHaveBeenCalledTimes(1);
  act(() => {
    names[2].dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true }),
    );
  });
  expect(move).toHaveBeenCalledTimes(1);
  act(() => root.unmount());
  host.remove();
});
