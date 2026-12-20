// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HumanNeed } from '../src/NeedsYou';
import type { Thread } from '../src/types';
import { ChiefMark, DONE_MS, moodOf, useChiefMood, type Mood } from '../src/next/ui/chief';
import { chooseAccent } from '../src/next/ui/accent';
import { drawChief } from '../src/next/ui/particles';
import { CaptainAvatar } from '../src/next/ui/brand';
import { HUES } from '../src/next/rail/hues';

const chief = (status: Thread['status'], sleep?: Thread['sleep']) =>
  ({ id: 'chief', status, sleep }) as Thread;
const need = (threadId: string) => ({ threadId }) as unknown as HumanNeed;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  delete document.documentElement.dataset.accent;
});

it('reads what the Chief is doing from its thread and its questions', () => {
  expect(moodOf(undefined, [])).toBe('rest');
  expect(moodOf(chief('idle'), [])).toBe('rest');
  expect(moodOf(chief('running'), [])).toBe('think');
  expect(moodOf(chief('delegating'), [])).toBe('work');
  expect(moodOf(chief('waiting'), [])).toBe('work');
  // Asleep until a reminder, it is not working.
  expect(
    moodOf(chief('waiting', { until: '2026-12-20T09:00:00Z', reminder: '', pending: false }), []),
  ).toBe('rest');
  // A question of its own comes first, whatever else it is doing.
  expect(moodOf(chief('running'), [need('chief')])).toBe('wait');
  // Another thread's question is not the Chief's.
  expect(moodOf(chief('running'), [need('worker')])).toBe('think');
});

it('shows done for a moment when its work settles, then rests', () => {
  vi.useFakeTimers();
  const moods: Mood[] = [];
  function Probe({ thread }: { thread: Thread }) {
    moods.push(useChiefMood(thread, []));
    return null;
  }
  const root = createRoot(document.createElement('div'));
  act(() => root.render(<Probe thread={chief('running')} />));
  act(() => root.render(<Probe thread={chief('idle')} />));
  expect(moods.at(-1)).toBe('done');
  act(() => vi.advanceTimersByTime(DONE_MS));
  expect(moods.at(-1)).toBe('rest');
  // Waking from rest to rest shows nothing.
  act(() => root.render(<Probe thread={chief('idle')} />));
  expect(moods.at(-1)).toBe('rest');
  act(() => root.unmount());
});

it('names the Chief and what it is doing for assistive technology', () => {
  const html = renderToStaticMarkup(<ChiefMark size={22} label />);
  const box = document.createElement('div');
  box.innerHTML = html;
  const mark = box.querySelector('.cav');
  expect(mark?.getAttribute('aria-label')).toBe('Chief of Staff: Ready');
  expect(mark?.querySelector('canvas')?.getAttribute('aria-hidden')).toBe('true');
  // A still mark in a list of messages does not move.
  box.innerHTML = renderToStaticMarkup(<ChiefMark size={26} still />);
  expect(box.querySelector('canvas')?.classList.contains('is-still')).toBe(true);
});

it('leaves the canvas empty, without failing, where it cannot be drawn on', () => {
  const canvas = document.createElement('canvas');
  vi.spyOn(canvas, 'getContext').mockReturnValue(null);
  expect(drawChief(canvas, 22, 'think')).toBeUndefined();
  // A mounted mark follows the mood without a context to draw on.
  const box = document.createElement('div');
  const root = createRoot(box);
  act(() => root.render(<ChiefMark size={22} />));
  expect(box.querySelector('canvas.chief-mark')).not.toBeNull();
  act(() => root.unmount());
});

it('draws a captain as a ring in its project colour, still unless it has a mood', () => {
  const box = document.createElement('div');
  box.innerHTML = renderToStaticMarkup(<CaptainAvatar hue={2} />);
  const mark = box.querySelector<HTMLElement>('.lav');
  expect(mark?.style.getPropertyValue('--lead-hue')).toBe(HUES[2]);
  expect(box.querySelector('canvas')?.className).toBe('chief-mark is-captain is-rest is-still');
  box.innerHTML = renderToStaticMarkup(<CaptainAvatar hue={16} mood="wait" label />);
  expect(box.querySelector('.lav')?.getAttribute('aria-label')).toBe('Captain: Needs you');
  expect(box.querySelector<HTMLElement>('.lav')?.style.getPropertyValue('--lead-hue')).toBe(
    HUES[2],
  );
  expect(box.querySelector('canvas')?.classList.contains('is-still')).toBe(false);
});

it('keeps the chosen accent on the root, and green as no choice at all', () => {
  chooseAccent('violet');
  expect(document.documentElement.dataset.accent).toBe('violet');
  expect(localStorage.getItem('river-pilot-accent')).toBe('violet');
  chooseAccent('green');
  expect(document.documentElement.dataset.accent).toBeUndefined();
  expect(localStorage.getItem('river-pilot-accent')).toBeNull();
});
