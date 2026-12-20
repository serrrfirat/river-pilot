// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { Item } from '../src/types';
import { nowKind } from '../src/next/conversation/working';
import { WorkDots } from '../src/next/ui/workDots';
import { kindOfTool } from '../src/next/ui/workPatterns';

const tool = (name: string) => ({ kind: 'tool', id: name, tool: { name } }) as unknown as Item;
const thought = { kind: 'reasoning', id: 'r', text: '' } as unknown as Item;

it('reads the kind of work from the tool a step uses', () => {
  expect(kindOfTool('bash')).toBe('run');
  expect(kindOfTool('Bash')).toBe('run');
  expect(kindOfTool('read_file')).toBe('read');
  expect(kindOfTool('Grep')).toBe('search');
  expect(kindOfTool('web_search')).toBe('web');
  expect(kindOfTool('edit_file')).toBe('edit');
  expect(kindOfTool('delegate')).toBe('crew');
  expect(kindOfTool('watch_pr')).toBe('wait');
  expect(kindOfTool('something_new')).toBe('think');
});

it('shows the newest step that says what it is, skipping the agent’s own bookkeeping', () => {
  expect(nowKind([])).toBe('think');
  expect(nowKind([tool('read_file'), tool('bash')])).toBe('run');
  expect(nowKind([tool('edit_file'), tool('scratchpad')])).toBe('edit');
  expect(nowKind([tool('bash'), thought])).toBe('think');
});

it('draws sixteen dots, the ones a pattern leaves out held dim, with a still frame for Reduce Motion', () => {
  const box = document.createElement('div');
  box.innerHTML = renderToStaticMarkup(<WorkDots kind="run" />);
  const dots = box.querySelectorAll('.wd i');
  expect(dots).toHaveLength(16);
  // a command runs round the edge: the four middle dots stay out of it
  expect(box.querySelectorAll('.wd i.off')).toHaveLength(4);
  const lit = [...dots].filter((dot) => !dot.classList.contains('off'));
  expect(lit.every((dot) => (dot as HTMLElement).style.animationDelay.startsWith('-'))).toBe(true);
  expect(
    lit.some((dot) => Number((dot as HTMLElement).style.getPropertyValue('--still')) > 0.5),
  ).toBe(true);
  expect(box.querySelector('.wd')?.getAttribute('aria-hidden')).toBe('true');
});
