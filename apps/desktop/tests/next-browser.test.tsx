// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { anyBrowserPage, browserCall, hideBrowserPages } from '../src/BrowserPage';
import { NEXT_BROWSER_KEY } from '../src/localHistory';
import { loopbackUrl } from '../src/loopback';
import { openLink } from '../src/openLink';
import { BROWSER, besideOf, openBeside, resetBesideForTest } from '../src/next/artifacts/beside';
import { BrowserButton } from '../src/next/browser/BrowserButton';
import { BrowserPane, serversOf } from '../src/next/browser/BrowserPane';
import {
  closeBrowser,
  openBrowser,
  patchTab,
  resetBrowserForTest,
  toggleBrowser,
} from '../src/next/browser/tab';
import { isFolded, setFolded } from '../src/next/data/panels';
import type { Item, Thread } from '../src/types';

const host = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  openUrl: vi.fn(async () => {}),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: host.invoke }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: host.openUrl,
  revealItemInDir: vi.fn(),
}));

const thread = { id: 't1', title: 'Signup page' } as Thread;
/** The local servers that answer. */
let up = new Set<string>();
let root: Root | undefined;

const calls = (command: string) =>
  host.invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);
const saved = () =>
  JSON.parse(sessionStorage.getItem(NEXT_BROWSER_KEY) ?? '{}') as Record<
    string,
    { id: string; url: string; title?: string }
  >;
const show = async (node: ReactNode) => {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root!.render(node));
};
const press = async (name: string) => {
  const button = [...document.querySelectorAll('button')].find(
    (each) => (each.getAttribute('aria-label') ?? each.textContent) === name,
  );
  await act(async () => button!.click());
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    left: 600,
    top: 70,
    right: 1000,
    bottom: 570,
    width: 400,
    height: 500,
  } as DOMRect);
  document.documentElement.dataset.mac = '';
  up = new Set(['http://localhost:5173']);
  host.invoke.mockImplementation(async (command, args) =>
    command === 'local_page_answers' ? up.has(new URL(String(args?.url)).origin) : null,
  );
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  await hideBrowserPages();
  resetBrowserForTest();
  resetBesideForTest();
  setFolded('artifact', false);
  sessionStorage.clear();
  document.body.innerHTML = '';
  delete document.documentElement.dataset.mac;
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('knows this machine’s own pages', () => {
  expect(loopbackUrl('http://localhost:5173/about')).toBe('http://localhost:5173/about');
  expect(loopbackUrl('http://0.0.0.0:8000')).toBe('http://localhost:8000/');
  expect(loopbackUrl('http://localhost.example.com')).toBeUndefined();
  expect(loopbackUrl('ftp://localhost/')).toBeUndefined();
});

it('opens a localhost link beside, and every other link in the default browser', async () => {
  const openLocalPage = vi.fn();
  await openLink('http://localhost:5173/', { openLocalPage });
  expect(openLocalPage).toHaveBeenCalledWith('http://localhost:5173/');
  await openLink('https://example.com/', { openLocalPage });
  expect(host.openUrl).toHaveBeenLastCalledWith('https://example.com/');
  // A ⌘-click, and a system without the browser, go to the default one too.
  await openLink('http://localhost:5173/', { openLocalPage, externalBrowser: true });
  delete document.documentElement.dataset.mac;
  await openLink('http://localhost:5173/', { openLocalPage });
  expect(host.openUrl).toHaveBeenCalledTimes(3);
  expect(openLocalPage).toHaveBeenCalledTimes(1);
});

it('keeps one page beside each conversation, and closes the one it replaces', () => {
  openBrowser('t1', 'http://localhost:5173/');
  const first = saved().t1;
  setFolded('artifact', true);
  openBrowser('t1', 'http://localhost:5173/');
  expect(saved().t1).toEqual(first);
  expect(isFolded('artifact')).toBe(false);
  // An artifact takes the pane; the page waits where it was.
  openBeside('t1', 'artifact-1');
  patchTab('t1', first.id, { title: 'Signup' });
  openBrowser('t1');
  expect(saved().t1).toMatchObject({ id: first.id, title: 'Signup' });
  openBrowser('t1', 'http://localhost:3000/');
  expect(calls('browser_close').map((args) => args?.id)).toEqual([first.id]);
  // What the page before still says is not this one's.
  patchTab('t1', first.id, { url: 'http://localhost:5173/late' });
  expect(saved().t1.url).toBe('http://localhost:3000/');
  closeBrowser('t1');
  expect(besideOf('t1')).toBeUndefined();
  expect(saved()).toEqual({});
});

it('leaves an artifact in the pane when only the browser behind it closes', () => {
  openBrowser('t1', 'http://localhost:5173/');
  openBeside('t1', 'artifact-1');
  closeBrowser('t1');
  expect(besideOf('t1')).toBe('artifact-1');
});

it('opens and closes from the header, where the system has the browser', async () => {
  await show(<BrowserButton thread={thread} />);
  await press('Open the browser');
  expect(besideOf('t1')).toBe(BROWSER);
  await press('Close the browser');
  expect(besideOf('t1')).toBeUndefined();
  await act(async () => root!.unmount());
  delete document.documentElement.dataset.mac;
  await show(<BrowserButton thread={thread} />);
  expect(document.querySelector('.web-btn')).toBeNull();
});

it('lays the page over its frame, and hides it when the pane goes', async () => {
  openBrowser('t1', 'http://localhost:5173/');
  await show(<BrowserPane thread={thread} />);
  expect(calls('browser_show').at(-1)).toMatchObject({
    id: saved().t1.id,
    url: 'http://localhost:5173/',
    frame: { x: 600, y: 70, width: 400, height: 500 },
  });
  expect(anyBrowserPage()).toBe(true);
  await act(async () => root!.unmount());
  root = undefined;
  expect(anyBrowserPage()).toBe(false);
});

it('says so when nothing runs at a local address, and opens it once something does', async () => {
  up.clear();
  openBrowser('t1', 'http://localhost:5173/');
  await show(<BrowserPane thread={thread} />);
  expect(document.body.textContent).toContain('Nothing is running at localhost:5173');
  expect(anyBrowserPage()).toBe(false);
  await press('Try again');
  expect(anyBrowserPage()).toBe(false);
  up.add('http://localhost:5173');
  await press('Try again');
  expect(document.body.textContent).not.toContain('Nothing is running');
  expect(anyBrowserPage()).toBe(true);
});

it('names the servers a thread started, the latest first', () => {
  const ran = (id: string, output: string, exitCode = 0) =>
    ({ id, kind: 'tool', state: 'complete', tool: { name: 'bash', output, exitCode } }) as Item;
  expect(
    serversOf([
      ran('a', '  ➜  Local:   http://localhost:5173/'),
      ran('b', 'Listening on http://127.0.0.1:8000/'),
      ran('c', 'Local: http://localhost:5173/'),
      ran('d', 'Local: http://localhost:9999/', 1),
    ]),
  ).toEqual(['http://localhost:5173/', 'http://127.0.0.1:8000/']);
});

it('takes every page off screen before the window changes face', async () => {
  await browserCall('browser_show', 'a', { url: 'https://example.com' });
  await browserCall('browser_show', 'b', { url: 'https://example.com' });
  await browserCall('browser_close', 'b');
  await hideBrowserPages();
  expect(calls('browser_hide').map((args) => args?.id)).toEqual(['a']);
  expect(anyBrowserPage()).toBe(false);
  toggleBrowser('t1');
});
