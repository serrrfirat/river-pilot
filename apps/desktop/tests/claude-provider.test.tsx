// @vitest-environment jsdom
// A generic Claude OAuth preset uses the same provider picker as other OAuth
// services. All identities, models and API responses here are synthetic.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { AddProvider } from '../src/AddProvider';
import type { ModelList, ProviderConfig, ProviderPreset, SignInConfig } from '../src/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/openLink', () => ({ openWebUrl: vi.fn(async () => {}), safeWebUrl: vi.fn() }));

const oauth: SignInConfig = {
  name: 'Claude',
  issuer: 'https://claude.example',
  clientId: 'synthetic-client',
  scopes: ['user:inference'],
  authorizeParameters: { code: 'true' },
  stateInTokenRequest: true,
  jsonTokenRequests: true,
  endpoints: {
    authorization: 'https://claude.example/authorize',
    token: 'https://claude.example/token',
  },
  redirect: 'http://localhost:54545/callback',
  refreshEndpoint: 'https://claude.example/refresh',
  refreshScopes: ['user:inference'],
};
const provider: ProviderConfig = {
  id: 'claude',
  name: 'Claude',
  preset: 'claude',
  api: 'messages',
  baseUrl: 'https://claude.example/v1',
  auth: 'bearer',
  credential: 'session:claude',
  dialect: { betas: ['synthetic-oauth-beta'], efforts: ['low', 'medium', 'high'] },
};
const preset: ProviderPreset = {
  id: 'claude',
  name: 'Claude',
  description: 'Synthetic Claude subscription provider.',
  connect: 'sign-in',
  signIn: 'claude',
  oauth,
  default: false,
  order: 1,
  providers: [provider],
  limits: { url: 'https://claude.example/usage' },
};
const models: ModelList = {
  models: [
    {
      id: 'claude/synthetic-model-a',
      model: 'synthetic-model-a',
      provider: 'claude',
      providerName: 'Claude',
      api: 'messages',
    },
    {
      id: 'claude/synthetic-model-b',
      model: 'synthetic-model-b',
      provider: 'claude',
      providerName: 'Claude',
      api: 'messages',
    },
  ],
  errors: [],
  providers: ['claude'],
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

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
  vi.unstubAllGlobals();
});

it('saves the generic Claude sign-in and provider, then offers its returned models', async () => {
  let signedIn = false;
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === 'sign_in_status') {
      return {
        signedIn,
        ready: signedIn,
        pending: false,
        email: signedIn ? 'user@example.test' : undefined,
      };
    }
    if (command === 'sign_in_begin') {
      signedIn = true;
      return null;
    }
    throw new Error(`Unexpected synthetic command: ${String(command)}`);
  });
  const add = vi.fn(async () => true);
  const show = vi.fn();
  await act(async () =>
    root.render(
      <AddProvider
        presets={[preset]}
        providers={[]}
        signIns={{}}
        chatgpt={{ status: null, phase: null, error: '', act: vi.fn() }}
        canCheck={false}
        models={models}
        loading={[]}
        add={add}
        remove={vi.fn(async () => true)}
        show={show}
        close={vi.fn()}
        fail={vi.fn()}
      />,
    ),
  );
  await act(async () => {
    container.querySelector<HTMLElement>('.add-provider-option')!.click();
  });
  // Flush the saved provider, account status, browser begin and refreshed
  // account status. These are component barriers, not a network wait.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(add).toHaveBeenCalledWith([provider], { account: 'claude', config: oauth });
  expect(invoke).toHaveBeenCalledWith('sign_in_begin', { account: 'claude' });
  expect(container.textContent).toContain('Signed in as user@example.test');
  expect(container.textContent).toContain('2 models in the model picker');
  await act(async () => {
    [...container.querySelectorAll('button')]
      .find((button) => button.textContent === 'Done')!
      .click();
  });
  expect(show).toHaveBeenCalledWith('claude', 'added');
});
