// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CodeHeader, Markdown } from '../src/Markdown';
import { copyText } from '../src/clipboard';
import { LanguageDescription } from '@codemirror/language';

vi.mock('../src/clipboard', () => ({ copyText: vi.fn().mockResolvedValue(undefined) }));

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(text: string) {
  await act(async () => root.render(<Markdown text={text} />));
  await act(async () => vi.dynamicImportSettled());
}

it.each([
  ['ts', 'const value = "<script>unsafe</script>";'],
  ['JS', 'const value = "hello";'],
  ['python', 'return "hello"'],
  ['rust', 'let value = "hello";'],
])('highlights %s fences and copies the unchanged source', async (language, source) => {
  await render(`\`\`\`${language}\n${source}\n\`\`\``);
  const code = container.querySelector('pre code')!;
  expect(code.querySelector('.tok-keyword')).not.toBeNull();
  expect(code.querySelector('.tok-string')).not.toBeNull();
  expect(code.textContent).toBe(`${source}\n`);
  expect(code.querySelector('script')).toBeNull();
  await act(async () => container.querySelector<HTMLButtonElement>('.copy-code')!.click());
  expect(copyText).toHaveBeenCalledWith(`${source}\n`);
});

it.each([
  ['json', '{"value": 42}', '.tok-number'],
  ['html', '<div class="hello">Text</div>', '.tok-tagName'],
  ['css', 'div { color: red; }', '.tok-propertyName'],
  ['sql', 'SELECT 42 FROM items;', '.tok-keyword'],
  ['yaml', 'value: true', '.tok-propertyName'],
  ['sh', 'echo "hello"', '.tok-string'],
])('highlights %s through the language registry', async (language, source, selector) => {
  await render(`\`\`\`${language}\n${source}\n\`\`\``);
  expect(container.querySelector(`pre ${selector}`)).not.toBeNull();
  expect(container.querySelector('pre code')?.textContent).toBe(`${source}\n`);
});

it('reports grammar failures without changing or copying errors into the source', async () => {
  vi.spyOn(LanguageDescription, 'matchLanguageName').mockImplementationOnce(() => {
    throw new Error('Grammar unavailable');
  });
  await render('```ts\nconst value = 42;\n```');
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Grammar unavailable');
  expect(container.querySelector('pre code')?.textContent).toBe('const value = 42;\n');
  await act(async () => container.querySelector<HTMLButtonElement>('.copy-code')!.click());
  expect(copyText).toHaveBeenCalledWith('const value = 42;\n');
});

it('leaves inline, unlabelled, indented, and unknown-language code as plain text', async () => {
  await render(
    'Inline `const value = 42`.\n\n```\nconst value = 42;\n```\n\n```unknown-language\n<b>literal</b>\n```\n\n    indented\n',
  );
  expect(container.querySelectorAll('code')).toHaveLength(4);
  expect(container.querySelectorAll('code span')).toHaveLength(0);
  expect(container.querySelector('code b')).toBeNull();
});

it('updates unfinished streamed fences without retaining stale tokens or changing whitespace', async () => {
  await render('```ts\nconst first = "hello"');
  expect(container.querySelector('.tok-keyword')?.textContent).toBe('const');
  await render('```ts\nconst first = "hello";\n\n  return 42;\n```');
  expect(container.querySelector('pre')?.textContent).toBe(
    'const first = "hello";\n\n  return 42;\n',
  );
  expect(container.querySelector('.tok-number')?.textContent).toBe('42');
  await render('```unknown-language\nplain text\n```');
  expect(container.querySelector('pre')?.textContent).toBe('plain text\n');
  expect(container.querySelector('code span')).toBeNull();
});

it('draws a header with the language, Wrap and a labelled Copy where a surface asks for one', async () => {
  await act(async () =>
    root.render(
      <CodeHeader value>
        <Markdown text={'```ts\nconst value = 1;\n```\n\n```\nplain\n```'} />
      </CodeHeader>,
    ),
  );
  const [typed, plain] = container.querySelectorAll('.markdown-code-block');
  expect(typed.querySelector('.code-lang')?.textContent).toBe('ts');
  expect(plain.querySelector('.code-lang')?.textContent).toBe('text');
  const wrap = typed.querySelector<HTMLButtonElement>('.code-wrap')!;
  expect(wrap.getAttribute('aria-pressed')).toBe('false');
  await act(async () => wrap.click());
  expect(typed.classList.contains('is-wrap')).toBe(true);
  expect(wrap.getAttribute('aria-pressed')).toBe('true');
  const copy = typed.querySelector<HTMLButtonElement>('.code-head .copy-code')!;
  expect(copy.textContent).toBe('Copy');
  await act(async () => copy.click());
  expect(copyText).toHaveBeenCalledWith('const value = 1;\n');
});

it('keeps the plain block, with no header, everywhere else', async () => {
  await render('```ts\nconst value = 1;\n```');
  expect(container.querySelector('.code-head')).toBeNull();
  expect(container.querySelector('.markdown-code-block > .copy-code')).not.toBeNull();
});
