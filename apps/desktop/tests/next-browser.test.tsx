// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { anyBrowserPage, browserCall, hideBrowserPages } from '../src/BrowserPage';
import { DaemonCapabilities } from '../src/hooks';
import { setHostsForTest } from '../src/hosts';
import { NEXT_BROWSER_KEY, NEXT_SIGN_INS_KEY } from '../src/localHistory';
import { loopbackUrl } from '../src/loopback';
import { openLink } from '../src/openLink';
import { BROWSER, besideOf, openBeside, resetBesideForTest } from '../src/next/artifacts/beside';
import { BrowserButton } from '../src/next/browser/BrowserButton';
import { BrowserPane, serversOf } from '../src/next/browser/BrowserPane';
import {
  keepInStep,
  linkSignIns,
  resetSignInsForTest,
  stopUsing,
} from '../src/next/browser/signIns';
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
  localStorage.clear();
  resetSignInsForTest();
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

/** Answers for a made-up Dia; `sync` stands for reading its sign-ins. */
const dia = (sync: () => Promise<unknown>) =>
  host.invoke.mockImplementation(async (command) => {
    if (command === 'sign_in_browsers') return [{ id: 'dia/Default', browser: 'Dia' }];
    if (command === 'sign_in_sites') return ['github.com', 'figma.com'];
    if (command === 'sign_in_sync') return sync();
    return command === 'local_page_answers' ? true : null;
  });
const linkedTo = () => JSON.parse(localStorage.getItem(NEXT_SIGN_INS_KEY) ?? 'null') as unknown;
const button = (words: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((each) =>
    each.textContent?.includes(words),
  )!;
const tap = (words: string) => act(async () => button(words).click());

it('reads no sign-in until the user picks a site and asks for it', async () => {
  dia(async () => ({ at: 5, cookies: 2, reload: false }));
  openBrowser('t1');
  await show(<BrowserPane thread={thread} />);
  await tap('Use your sign-ins from Dia');
  expect(button('Use sign-ins').disabled).toBe(true);
  await tap('github.com');
  expect(calls('sign_in_sync')).toEqual([]);
  await tap('Use 1 sign-in');
  expect(calls('sign_in_sync')).toEqual([
    { source: 'dia/Default', sites: ['github.com'], since: null, asked: true, url: null },
  ]);
  expect(linkedTo()).toEqual({ source: 'dia/Default', name: 'Dia', sites: ['github.com'], at: 5 });
  expect(document.querySelector('[role=dialog]')).toBeNull();
});

it('says what to do when macOS keeps the key, and changes nothing', async () => {
  dia(() => Promise.reject({ kind: 'denied' }));
  openBrowser('t1');
  await show(<BrowserPane thread={thread} />);
  await tap('Use your sign-ins from Dia');
  await tap('Every site');
  await tap('Use every sign-in');
  expect(document.querySelector('[role=alert]')?.textContent).toContain('choose Allow');
  expect(linkedTo()).toBeNull();
});

it('signs out of the sites a new choice leaves out, and of all when stopped', async () => {
  dia(async () => ({ at: 5, cookies: 2, reload: false }));
  const choose = (sites: string[] | null) =>
    linkSignIns({ source: 'dia/Default', name: 'Dia', sites });
  await choose(['github.com', 'figma.com']);
  expect(calls('sign_in_clear')).toEqual([]);
  await choose(['figma.com']);
  expect(calls('sign_in_clear')).toEqual([{ sites: ['github.com'] }]);
  await choose(null);
  expect(calls('sign_in_clear')).toHaveLength(1);
  await choose(['figma.com']);
  expect(calls('sign_in_clear').at(-1)).toEqual({ sites: null });
  await stopUsing();
  expect(calls('sign_in_clear').at(-1)).toEqual({ sites: ['figma.com'] });
  expect(linkedTo()).toBeNull();
});

it('keeps in step without asking, and no more often than it needs to', async () => {
  localStorage.setItem(
    NEXT_SIGN_INS_KEY,
    JSON.stringify({ source: 'dia/Default', name: 'Dia', sites: null, at: 7 }),
  );
  resetSignInsForTest();
  dia(async () => ({ at: 9, cookies: 1, reload: true }));
  expect(await keepInStep('https://github.com/')).toBe(true);
  expect(await keepInStep('https://github.com/')).toBe(false);
  expect(calls('sign_in_sync')).toEqual([
    { source: 'dia/Default', sites: null, since: 7, asked: false, url: 'https://github.com/' },
  ]);
  expect(linkedTo()).toMatchObject({ at: 9 });
  await keepInStep('', true);
  expect(calls('sign_in_sync')).toHaveLength(2);
});

it('holds the first page for its sign-ins, but not for long', async () => {
  localStorage.setItem(
    NEXT_SIGN_INS_KEY,
    JSON.stringify({ source: 'dia/Default', name: 'Dia', sites: null, at: 7 }),
  );
  resetSignInsForTest();
  vi.useFakeTimers();
  try {
    let settle: (answer: unknown) => void = () => {};
    dia(() => new Promise((resolve) => (settle = resolve)));
    openBrowser('t1', 'https://github.com/');
    await show(<BrowserPane thread={thread} />);
    expect(document.body.textContent).toContain('Bringing your sign-ins from Dia');
    expect(calls('browser_show')).toEqual([]);
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(calls('browser_show')).toHaveLength(1);
    expect(calls('browser_step')).toEqual([]);
    // They come late: the page that opened without them loads again.
    await act(async () => settle({ at: 9, cookies: 1, reload: true }));
    expect(calls('browser_step')).toMatchObject([{ steps: 0 }]);
  } finally {
    vi.useRealTimers();
  }
});

it('asks for Safari’s folder first, then lists its sites', async () => {
  let allowed = false;
  host.invoke.mockImplementation(async (command) => {
    if (command === 'sign_in_browsers') return [{ id: 'safari/Default', browser: 'Safari' }];
    if (command === 'sign_in_sites') {
      if (!allowed) throw { kind: 'access' };
      return ['github.com'];
    }
    if (command === 'sign_in_allow') return allowed;
    return null;
  });
  openBrowser('t1');
  await show(<BrowserPane thread={thread} />);
  await tap('Use your sign-ins from Safari');
  // Closing macOS's panel leaves things as they were.
  await tap('Allow Safari');
  expect(button('Allow Safari').disabled).toBe(false);
  expect(document.querySelector('[role=alert]')).toBeNull();
  allowed = true;
  await tap('Allow Safari');
  expect(calls('sign_in_allow')).toEqual([
    { source: 'safari/Default' },
    { source: 'safari/Default' },
  ]);
  expect(button('github.com')).toBeDefined();
  expect(document.body.textContent).not.toContain('Always Allow');
});

/** A thread on the Mac mini, which `daemon` says runs what. */
const far = { ...thread, id: 't9', host: 'mini' } as Thread;
const link = (state: string, capabilities = ['page_tunnel']) =>
  act(async () =>
    setHostsForTest({
      self: { id: 'self', name: 'MacBook' },
      hosts: [{ id: 'mini', name: 'Mac mini', state, daemon: { capabilities } }],
    } as never),
  );
const onDaemon = (node: ReactNode) => (
  <DaemonCapabilities value={['page_tunnel']}>{node}</DaemonCapabilities>
);
const asked = (method: string) =>
  calls('backend')
    .filter((args) => args?.method === method)
    .map((args) => args?.params);

it('opens another computer’s page through a port here, written as it is there', async () => {
  let running = true;
  host.invoke.mockImplementation(async (command, args) => {
    if (command === 'local_page_answers') return true;
    if (command === 'backend' && args?.method === 'host_page')
      return running ? { answers: true, port: 61234 } : { answers: false };
    return null;
  });
  await link('connected');
  openBrowser('t9', 'http://localhost:5173/about', 'mini');
  await show(onDaemon(<BrowserPane thread={far} />));
  expect(asked('host_page')).toEqual([{ host: 'mini', port: 5173 }]);
  expect(saved().t9.url).toBe('http://localhost:61234/about');
  expect(calls('browser_show').at(-1)?.url).toBe('http://localhost:61234/about');
  const field = document.querySelector<HTMLInputElement>('input[aria-label="Address"]')!;
  expect(field.value).toBe('http://localhost:5173/about');
  expect(document.querySelector('.web-on')?.textContent).toBe('Mac mini');
  // Another page of the same server is gone to in place; another of its servers opens afresh.
  const type = (text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
      field.form!.requestSubmit();
    });
  await type('localhost:5173/team');
  expect(asked('host_page')).toHaveLength(1);
  expect(calls('browser_navigate').at(-1)?.url).toBe('http://localhost:61234/team');
  await type('localhost:3000');
  expect(asked('host_page').at(-1)).toEqual({ host: 'mini', port: 3000 });
  expect(asked('host_page_close')).toEqual([{ host: 'mini', port: 5173 }]);
  await act(async () => openBrowser('t9', 'http://localhost:5173/about', 'mini'));
  host.invoke.mockClear();
  // The same link again keeps the page.
  const { id } = saved().t9;
  openBrowser('t9', 'http://localhost:5173/about', 'mini');
  expect(saved().t9.id).toBe(id);
  closeBrowser('t9');
  expect(asked('host_page_close')).toEqual([{ host: 'mini', port: 5173 }]);
  // A server that has stopped says so, and is asked again.
  running = false;
  await act(async () => openBrowser('t9', 'http://localhost:5173/', 'mini'));
  await act(async () => {});
  expect(document.body.textContent).toContain('Nothing is running at localhost:5173 on Mac mini');
  running = true;
  await press('Try again');
  expect(saved().t9.url).toBe('http://localhost:61234/');
});

it('says when the other computer is away or too old, and opens the page once it can', async () => {
  host.invoke.mockImplementation(async (command, args) =>
    command === 'backend' && args?.method === 'host_page'
      ? { answers: true, port: 5173 }
      : command === 'local_page_answers'
        ? true
        : null,
  );
  await link('reconnecting');
  openBrowser('t9', 'http://localhost:5173/', 'mini');
  await show(onDaemon(<BrowserPane thread={far} />));
  expect(document.body.textContent).toContain('Mac mini isn’t answering');
  await link('connected', []);
  expect(document.body.textContent).toContain('Mac mini needs a newer River Pilot');
  expect(asked('host_page')).toEqual([]);
  await link('connected');
  expect(asked('host_page')).toHaveLength(1);
  expect(calls('browser_show').at(-1)?.url).toBe('http://localhost:5173/');
});
