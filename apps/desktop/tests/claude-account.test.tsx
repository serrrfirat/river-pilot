// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { backend } from '../src/api';
import { ClaudeArtifactsSettings, type ClaudeAccountStatus } from '../src/ClaudeAccount';
import { SetupArtifacts, SetupBack } from '../src/FirstRun';

vi.mock('../src/api', () => ({ backend: vi.fn() }));
// The host announces each change; the tests call `announce` where it would.
const listeners = new Map<string, () => void>();
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, handler: () => void) => {
    listeners.set(event, handler);
    return () => listeners.delete(event);
  }),
}));
vi.mock('../src/HowItWorks', () => ({ HowItWorks: () => null }));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let status: ClaudeAccountStatus;
let calls: { method: string; params: object }[];
const next = vi.fn();
const back = vi.fn();

const signedOut: ClaudeAccountStatus = {
  installed: true,
  signedIn: false,
  email: null,
  plan: null,
  pending: false,
  installing: false,
  url: null,
  error: null,
};

async function render(node: ReactNode) {
  await act(async () => root.render(<SetupBack value={() => {}}>{node}</SetupBack>));
}

async function announce(next: Partial<ClaudeAccountStatus>) {
  status = { ...status, ...next };
  await act(async () => listeners.get('river-pilot-claude-account')?.());
}

const text = () => container.textContent ?? '';
const button = (label: string) =>
  [...container.querySelectorAll('button')].find((each) => each.textContent === label);

async function click(label: string) {
  const found = button(label);
  expect(found, `no ${label} button in: ${text()}`).toBeTruthy();
  await act(async () => found!.click());
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  status = { ...signedOut };
  calls = [];
  vi.mocked(backend).mockImplementation(async (method: string, params: object) => {
    calls.push({ method, params });
    if (method === 'claude_account_status') return status;
    if (method === 'claude_account_begin') return (status = { ...status, pending: true });
    if (method === 'claude_account_code') return {};
    if (method === 'claude_account_cancel') return (status = { ...status, pending: false });
    if (method === 'claude_account_sign_out') return (status = { ...signedOut });
    throw new Error(`unexpected ${method}`);
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  listeners.clear();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it('offers Claude in setup only for artifacts, and can be skipped', async () => {
  await render(<SetupArtifacts publishing={false} back={back} next={next} />);
  expect(container.querySelector('[aria-current="step"]')!.textContent).toBe('Artifacts');
  expect(text()).toContain('Claude is used only to make and share artifacts');
  expect(text()).toContain('Your threads run on the model you connect next');
  await click('Skip');
  expect(next).toHaveBeenCalledOnce();
  expect(calls.map((call) => call.method)).toEqual(['claude_account_status']);
});

it('signs in through the browser, takes a pasted code, and ends signed in and publishing', async () => {
  await render(<SetupArtifacts publishing={false} back={back} next={next} />);
  await click('Sign in with Claude');
  expect(calls.map((call) => call.method)).toContain('claude_account_begin');
  expect(container.querySelector('h2')!.textContent).toBe('Check your browser.');
  // The page is known: it can be opened again, and a code it shows pasted.
  await announce({ url: 'https://claude.ai/oauth/authorize?abc' });
  const field = container.querySelector<HTMLInputElement>('#claude-sign-in-code')!;
  expect(text()).toContain('Open the sign-in page');
  await type(field, '  the-code ');
  await click('Finish');
  expect(calls.find((call) => call.method === 'claude_account_code')!.params).toEqual({
    code: 'the-code',
  });
  // Claude Code signed in, and the host turned publishing on.
  status = { ...status, pending: false, url: null, signedIn: true, email: 'ada@example.com' };
  await render(<SetupArtifacts publishing back={back} next={next} />);
  await announce({ plan: 'Max' });
  expect(container.querySelector('h2')!.textContent).toBe('Your artifacts go to claude.ai.');
  expect(text()).toContain('Signed in as ada@example.com · Max');
  await click('Continue');
  expect(next).toHaveBeenCalledOnce();
});

it('says why a sign-in did not finish and offers it again', async () => {
  await render(<SetupArtifacts publishing={false} back={back} next={next} />);
  await click('Sign in with Claude');
  await announce({ pending: false, error: 'The sign-in didn’t finish: OAuth error: Invalid code' });
  expect(container.querySelector('h2')!.textContent).toBe('Let’s try again.');
  expect(text()).toContain('OAuth error: Invalid code');
  expect(button('Sign in with Claude')).toBeTruthy();
});

it('uses a Claude Code that is signed in already, with no new sign-in', async () => {
  status = { ...status, signedIn: true, email: 'ada@example.com' };
  await render(<SetupArtifacts publishing={false} back={back} next={next} />);
  expect(text()).toContain('Claude Code on this computer is signed in as ada@example.com');
  expect(button('Use Claude for artifacts')).toBeTruthy();
});

it('cancels a sign-in under way from Cancel', async () => {
  await render(<SetupArtifacts publishing={false} back={back} next={next} />);
  await click('Sign in with Claude');
  await click('Cancel');
  expect(calls.map((call) => call.method)).toContain('claude_account_cancel');
  expect(button('Sign in with Claude')).toBeTruthy();
});

it('shows Settings the sign-in, the publishing switch once signed in, and signing out', async () => {
  const toggle = <label className="check">Publish artifacts to claude.ai</label>;
  await render(<ClaudeArtifactsSettings toggle={toggle} />);
  expect(text()).toContain('Signing in with Claude is only for artifacts');
  expect(text()).toContain('Not signed in.');
  expect(text()).not.toContain('Publish artifacts to claude.ai');
  await announce({ signedIn: true, email: 'ada@example.com', plan: 'Max' });
  expect(text()).toContain('Signed in as ada@example.com · Max');
  expect(text()).toContain('Publish artifacts to claude.ai');
  await click('Sign out of Claude');
  expect(calls.map((call) => call.method)).toContain('claude_account_sign_out');
  expect(button('Sign in with Claude')).toBeTruthy();
});
