// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, backend } from '../src/api';
import { DaemonCapabilities } from '../src/hooks';
import { appStore } from '../src/next/data/store';
import { setHostsForTest, type HostLink } from '../src/hosts';
import { Providers, ProvidersFor } from '../src/next/settings/ProvidersPage';
import type { ProviderConfig, ProviderPreset } from '../src/types';

const native = vi.hoisted(() => ({
  calls: [] as [string, Record<string, unknown> | undefined][],
  statuses: {} as Record<string, Record<string, unknown>>,
}));

vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn(), workflow: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/openLink', () => ({
  openWebUrl: vi.fn(async () => {}),
  safeWebUrl: (url?: string) => url,
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string, args?: Record<string, unknown>) => {
    native.calls.push([command, args]);
    if (command === 'vendor_sign_ins') return [];
    const account = String(args?.account);
    const status = (native.statuses[account] ??= {
      signedIn: false,
      ready: false,
      requiresReauth: false,
      email: null,
      plan: null,
      pending: false,
      error: null,
    });
    if (command === 'sign_in_status') return { ...status };
    if (command === 'sign_in_begin') {
      status.pending = true;
      return null;
    }
    if (command === 'sign_in_cancel') {
      status.pending = false;
      return null;
    }
    return null;
  }),
}));

const template = (id: string, fields: Partial<ProviderConfig> = {}): ProviderConfig => ({
  id,
  name: id.charAt(0).toUpperCase() + id.slice(1),
  api: 'chat',
  baseUrl: `https://api.${id}.example/v1`,
  auth: 'bearer',
  credential: `env:${id.toUpperCase()}_API_KEY`,
  ...fields,
});
const preset = (
  id: string,
  connect: ProviderPreset['connect'],
  fields: Partial<ProviderPreset> = {},
): ProviderPreset => ({
  id,
  name: id.charAt(0).toUpperCase() + id.slice(1),
  description: `${id} models`,
  connect,
  default: false,
  order: 10,
  providers: [template(id)],
  ...fields,
});
const presets: ProviderPreset[] = [
  preset('anthropic', 'key'),
  preset('openrouter', 'key', { keyUrl: 'https://openrouter.example/keys' }),
  preset('nearai', 'key', { name: 'NEAR AI' }),
  preset('example', 'sign-in', {
    signIn: 'example',
    oauth: { name: 'Example', issuer: 'https://auth.example.com', clientId: 'river-pilot' },
    providers: [template('example', { credential: 'session:example' })],
  }),
  preset('custom', 'custom', { providers: [template('custom', { credential: 'none' })] }),
  preset('google', 'key'),
];
const anthropic = { ...template('anthropic'), preset: 'anthropic' };

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let saved: Record<string, unknown>[];

const button = (text: string, within: ParentNode = container) =>
  [...within.querySelectorAll('button')].find((each) => each.textContent?.trim() === text);
const card = (id: string) => container.querySelector(`[data-provider="${id}"]`);
const addRow = (id: string) => container.querySelector(`[data-add="${id}"]`);
const providers = () => appStore.get().config.providers;
const flush = () => react(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

async function type(input: HTMLInputElement, value: string) {
  await react(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function render() {
  await react(async () =>
    root.render(
      <DaemonCapabilities value={['check_provider']}>
        <Providers />
      </DaemonCapabilities>,
    ),
  );
  await flush();
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  native.calls = [];
  native.statuses = {};
  saved = [];
  const config = appStore.get().config;
  appStore.set({ config: { ...config, providers: [anthropic], signIns: {} } });
  vi.mocked(act).mockImplementation(async (action) => {
    const { patch } = action as { action: string; patch: Record<string, unknown> };
    saved.push(patch);
    return null;
  });
  vi.mocked(backend).mockImplementation(async (method, params) => {
    if (method === 'provider_presets') return presets;
    if (method === 'models')
      return {
        models: [
          { id: 'anthropic/claude', model: 'claude', provider: 'anthropic', api: 'messages' },
        ],
        errors: [],
      };
    if (method === 'check_provider') {
      const { provider } = params as { provider: ProviderConfig };
      return provider.credential === 'token:too-short-key'
        ? { error: 'HTTP 401 Unauthorized: invalid api key' }
        : { models: ['large'] };
    }
    throw new Error(`unexpected ${method}`);
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  react(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it('shows each provider with how it stands, and offers the rest', async () => {
  await render();
  expect(card('anthropic')?.textContent).toContain('Connected · 1 model');
  // The ones most people start with, NEAR AI among them, in alphabetical order; the rest wait.
  const offered = () =>
    [...container.querySelectorAll('[data-add]')].map((row) => row.getAttribute('data-add'));
  // A development build without ChatGPT's sign-in says how to build it in.
  expect(offered()).toEqual(['nearai', 'openrouter', 'chatgpt', 'more', 'custom']);
  expect(addRow('chatgpt')?.textContent).toContain('RIVER_PILOT_PROVIDER_SIGNIN=openai');
  expect(addRow('chatgpt')?.querySelector('button')).toBeNull();
  expect(addRow('anthropic')).toBeNull();
  expect(addRow('more')?.textContent).toContain('Example and Google, or any OpenAI-style URL');
  await react(async () => button('Show all')!.click());
  expect(offered()).toEqual([
    'nearai',
    'openrouter',
    'chatgpt',
    'anthropic',
    'example',
    'google',
    'custom',
  ]);
  expect(button('Add key', addRow('openrouter')!)).toBeTruthy();
  expect(button('Sign in', addRow('example')!)).toBeTruthy();
  expect(button('Add', addRow('custom')!)).toBeTruthy();
  // One added with a key can take another key.
  expect(addRow('anthropic')?.textContent).toContain('Anthropic');
});

it('a refused key stays in its form with why; a good one is saved as the preset’s', async () => {
  await render();
  await react(async () => button('Add key', addRow('openrouter')!)!.click());
  const input = addRow('openrouter')!.querySelector<HTMLInputElement>('input')!;
  expect(input.type).toBe('password');
  await type(input, 'too-short-key');
  await react(async () => button('Check key', addRow('openrouter')!)!.click());
  await flush();
  expect(addRow('openrouter')!.querySelector('.conn-err')?.textContent).toMatch(/key/i);
  expect(addRow('openrouter')!.querySelector('input')!.value).toBe('too-short-key');
  expect(saved).toEqual([]);

  await type(addRow('openrouter')!.querySelector('input')!, 'a-key-that-is-long-enough');
  await react(async () => button('Check key', addRow('openrouter')!)!.click());
  await flush();
  const added = providers().find((provider) => provider.id === 'openrouter');
  expect(added).toMatchObject({
    preset: 'openrouter',
    credential: 'token:a-key-that-is-long-enough',
  });
  expect(saved.at(-1)).toEqual({ providers: [anthropic, added] });
  expect(card('openrouter')?.className).toContain('is-new');
});

it('a sign-in is added and begins on one click; Cancel takes it back', async () => {
  await render();
  await react(async () => button('Show all')!.click());
  await react(async () => button('Sign in', addRow('example')!)!.click());
  await flush();
  expect(saved[0]).toEqual({ signIns: { example: presets[3].oauth } });
  expect(providers().map(({ id }) => id)).toEqual(['anthropic', 'example']);
  expect(native.calls.some(([command]) => command === 'sign_in_begin')).toBe(true);
  await flush();
  await react(async () => button('Cancel', card('example')!)!.click());
  await flush();
  expect(native.calls.some(([command]) => command === 'sign_in_cancel')).toBe(true);
  expect(providers().map(({ id }) => id)).toEqual(['anthropic']);
});

it('Remove asks in place before the provider goes', async () => {
  await render();
  await react(async () =>
    card('anthropic')!.querySelector<HTMLButtonElement>('[aria-expanded]')!.click(),
  );
  await react(async () => button('Remove…', card('anthropic')!)!.click());
  expect(card('anthropic')!.textContent).toContain('Remove Anthropic?');
  expect(saved).toEqual([]);
  await react(async () => button('Remove', card('anthropic')!)!.click());
  await flush();
  expect(saved.at(-1)).toEqual({ providers: [] });
  expect(card('anthropic')).toBeNull();
});

const box = (fields: Partial<HostLink> = {}): HostLink => ({
  id: 'box',
  name: 'build-box',
  state: 'connected',
  daemon: { capabilities: ['host_providers', 'host_models'] },
  ...fields,
});
const link = (links: HostLink[]) =>
  react(async () => setHostsForTest({ self: { id: 'me', name: 'laptop' }, hosts: links }));

it('sets up a linked computer’s providers there, and never moves off it on its own', async () => {
  let remote: ProviderConfig[] = [{ ...template('nearai'), preset: 'nearai' }];
  const sent: [string, Record<string, unknown>][] = [];
  const local = vi.mocked(backend).getMockImplementation()!;
  vi.mocked(backend).mockImplementation(async (method, params) => {
    const asked = params as Record<string, unknown>;
    if (asked.host) sent.push([method, asked]);
    if (method === 'host_providers_save')
      remote = (asked.providers as ProviderConfig[]).map((provider) =>
        provider.credential.startsWith('token:')
          ? { ...provider, credential: `session:key-0123abcd-${provider.id}` }
          : provider,
      );
    if (method.startsWith('host_providers')) return { providers: remote, computer: 'box.local' };
    return local(method, params);
  });
  await link([box(), box({ id: 'old', name: 'old-box', daemon: { capabilities: [] } })]);
  await react(async () =>
    root.render(
      <DaemonCapabilities value={['check_provider', 'host_providers', 'host_models']}>
        <ProvidersFor />
      </DaemonCapabilities>,
    ),
  );
  await flush();
  expect(card('anthropic')).toBeTruthy();
  expect(button('old-box')!.disabled).toBe(true);
  await react(async () => button('build-box')!.click());
  await flush();
  expect(card('anthropic')).toBeNull();
  // A sign-in in the browser is not offered for another computer.
  await react(async () => button('Show all')!.click());
  expect(addRow('example')).toBeNull();

  await react(async () =>
    card('nearai')!.querySelector<HTMLButtonElement>('[aria-expanded]')!.click(),
  );
  await react(async () => button('Paste a key', card('nearai')!)!.click());
  // Its link drops while the key is typed: the page stays on it, the key where it was.
  await type(card('nearai')!.querySelector('input')!, 'a-key-that-is-long-enough');
  await link([]);
  expect(card('nearai')!.querySelector('input')!.value).toBe('a-key-that-is-long-enough');
  expect(container.textContent).toContain('build-box isn’t connected right now');
  await link([box()]);
  await react(async () => button('Check key', card('nearai')!)!.click());
  await flush();

  const token = 'token:a-key-that-is-long-enough';
  expect(sent.find(([method]) => method === 'check_provider')?.[1]).toMatchObject({
    host: 'box',
    provider: { id: 'nearai', credential: token },
  });
  expect(sent.find(([method]) => method === 'host_providers_save')?.[1]).toMatchObject({
    host: 'box',
    providers: [{ id: 'nearai', credential: token }],
  });
  // Nothing was saved on this computer, and the stored key reads as one, not as a sign-in.
  expect(saved).toEqual([]);
  expect(card('nearai')!.textContent).toContain('Kept on build-box, and never shown again.');
  expect(button('Replace key', card('nearai')!)).toBeTruthy();
  await link([]);
});

it('says once, in the form, why a linked computer would not save a key', async () => {
  const local = vi.mocked(backend).getMockImplementation()!;
  vi.mocked(backend).mockImplementation(async (method, params) => {
    if (method === 'host_providers_save')
      throw new Error('Create private API keys directory /srv/pilot/api-keys: Permission denied');
    if (method === 'host_providers')
      return { providers: [{ ...template('nearai'), preset: 'nearai' }], computer: 'box.local' };
    return local(method, params);
  });
  await link([box()]);
  await react(async () =>
    root.render(
      <DaemonCapabilities value={['check_provider', 'host_providers', 'host_models']}>
        <ProvidersFor />
      </DaemonCapabilities>,
    ),
  );
  await flush();
  await react(async () => button('build-box')!.click());
  await flush();
  await react(async () =>
    card('nearai')!.querySelector<HTMLButtonElement>('[aria-expanded]')!.click(),
  );
  await react(async () => button('Paste a key', card('nearai')!)!.click());
  await type(card('nearai')!.querySelector('input')!, 'a-key-that-is-long-enough');
  await react(async () => button('Check key', card('nearai')!)!.click());
  await flush();
  expect(
    [...card('nearai')!.querySelectorAll('.conn-err')].map((each) => each.textContent),
  ).toEqual([
    'Couldn’t save it on build-box: Create private API keys directory /srv/pilot/api-keys: Permission denied',
  ]);
  // The key stays in the field to try again.
  expect(card('nearai')!.querySelector('input')!.value).toBe('a-key-that-is-long-enough');
  await link([]);
});
