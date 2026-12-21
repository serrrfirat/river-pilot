import { emit } from '@tauri-apps/api/event';
import type { ChatgptStatus } from '../../ChatgptControls';
import type { ModelList, ProviderConfig, ProviderPreset, SignInConfig } from '../../types';

/** The Chief of Staff's own folder on the lab's computer, and its projects folder. */
export const LAB_CHIEF_HOME = '/Users/dev/Documents/Chief of Staff';

/**
 * Settings › Models in the lab: a host with three key providers, an Example account signed in
 * and Ollama not running, which checks a key by its length and signs in a new account in the
 * browser in a few seconds, as `crates/core/src/oauth.rs` answers.
 */
const signedOut: ChatgptStatus = {
  signedIn: false,
  ready: false,
  requiresReauth: false,
  email: null,
  plan: null,
  pending: false,
  error: null,
  codeSignIn: false,
  awaitingCode: false,
};
const signedIn = (email: string): ChatgptStatus => ({
  ...signedOut,
  signedIn: true,
  ready: true,
  email,
});

/** A neutral mark of the lab's own, two rounded bars, as the first-run scene uses. */
const exampleIcon =
  'M3 6.5A2.5 2.5 0 0 1 5.5 4h13a2.5 2.5 0 0 1 0 5h-13A2.5 2.5 0 0 1 3 6.5ZM3 17.5A2.5 2.5 0 0 1 5.5 15h13a2.5 2.5 0 0 1 0 5h-13A2.5 2.5 0 0 1 3 17.5Z';

export const exampleSignIn: SignInConfig = {
  name: 'Example',
  issuer: 'https://auth.example.com',
  clientId: 'river-pilot',
};

export const examplePreset: ProviderPreset = {
  id: 'example',
  name: 'Example',
  description: 'Open models with an Example account.',
  connect: 'sign-in',
  signIn: 'example',
  default: true,
  order: 5,
  icon: exampleIcon,
  oauth: exampleSignIn,
  providers: [
    {
      id: 'example',
      name: 'Example',
      api: 'responses',
      baseUrl: 'https://models.example.com/v1',
      auth: 'bearer',
      credential: 'session:example',
    },
  ],
};

export const labProviders = (recorded: ProviderConfig[]): ProviderConfig[] => [
  {
    id: 'example',
    name: 'Example',
    preset: 'example',
    api: 'responses',
    baseUrl: 'https://models.example.com/v1',
    auth: 'bearer',
    credential: 'session:example',
  },
  ...recorded,
  {
    id: 'ollama',
    name: 'Ollama',
    preset: 'ollama',
    api: 'chat',
    baseUrl: 'http://localhost:11434/v1',
    auth: 'bearer',
    credential: 'none',
  },
];

const exampleModels = ['example-large', 'example-fast', 'example-coder'];

export function providersLab(recordedModels: ModelList) {
  const accounts = new Map<string, ChatgptStatus>([['example', signedIn('sam@example.com')]]);
  // What the lab's host lists after a provider is added: the models its check found, and the
  // second Example account's once it signs in (its providers are `example-2`).
  const listed = new Map<string, string[]>();
  const option = (provider: string, model: string, api: ProviderConfig['api']) => ({
    id: `${provider}/${model}`,
    model,
    provider,
    endpoint: provider,
    api,
  });
  const set = (asked: unknown, status: ChatgptStatus) =>
    accounts.set(String((asked as { account?: unknown }).account), status);
  return {
    commands: {
      vendor_sign_ins: [],
      sign_in_status: (asked: { account?: unknown }) =>
        accounts.get(String(asked.account)) ?? signedOut,
      sign_in_begin: (asked: { account?: unknown }) => {
        const account = String(asked.account);
        set(asked, { ...signedOut, pending: true });
        setTimeout(() => {
          if (!accounts.get(account)?.pending) return;
          accounts.set(account, signedIn('sam@example.com'));
          listed.set('example-2', exampleModels);
          void emit('river-pilot-sign-in', { account });
        }, 3000);
        return null;
      },
      sign_in_cancel: (asked: unknown) => set(asked, signedOut) && null,
      sign_in_sign_out: (asked: unknown) => set(asked, signedOut) && null,
    },
    backend: {
      models: () => ({
        ...recordedModels,
        models: [
          ...[...listed].flatMap(([provider, models]) =>
            models.map((model) => option(provider, model, 'chat')),
          ),
          ...exampleModels.map((model) => ({
            id: `example/${model}`,
            model,
            provider: 'example',
            providerName: 'Example',
            endpoint: 'example',
            api: 'responses',
          })),
          ...recordedModels.models,
        ],
        errors: [
          {
            endpoint: 'ollama',
            error:
              'request to models failed: error sending request for url (http://localhost:11434/v1/models): connection refused',
          },
        ],
      }),
      // A key of fewer than 20 characters is refused, as a provider answers a wrong one.
      check_provider: ({ provider }: { provider: ProviderConfig }) => {
        if (provider.baseUrl.includes('localhost'))
          return {
            error: `request to models failed: error sending request for url (${provider.baseUrl}/models): connection refused`,
          };
        if (provider.api === 'claude-code')
          return { error: 'claude is not installed on this computer' };
        const key = provider.credential.replace(/^token:/, '');
        if (provider.credential.startsWith('token:') && key.length < 20)
          return { error: 'HTTP 401 Unauthorized: invalid api key' };
        listed.set(provider.id, ['large', 'small', 'coder']);
        return { models: ['large', 'small', 'coder'] };
      },
    },
  };
}

/**
 * The new app's first run in the lab: nothing connected yet. Claude Code is installed (`here`
 * `claude`), or nothing runs here (`none`); Ollama and LM Studio don't answer. A key of fewer
 * than 20 characters is refused; any other lists three models. What a check found is what the
 * host lists once it is kept. The Chief's folder is made in Documents.
 */
export function firstRunLab(here: 'claude' | 'none') {
  const listed = new Map<string, { models: string[]; api: ProviderConfig['api']; name: string }>();
  return {
    models: () => ({
      models: [...listed].flatMap(([provider, { models, api, name }]) =>
        models.map((model) => ({
          id: `${provider}/${model}`,
          model,
          provider,
          providerName: name,
          endpoint: provider,
          api,
        })),
      ),
      errors: [],
    }),
    check_provider: ({ provider }: { provider: ProviderConfig }) => {
      if (provider.api === 'claude-code') {
        if (here === 'none')
          return {
            error: `Claude Code (${provider.baseUrl}) is not installed on this computer. Install it from https://code.claude.com, then run \`claude\` and type /login to sign in.`,
          };
        listed.set(provider.id, {
          models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
          api: provider.api,
          name: provider.name ?? 'Claude Code',
        });
        return { models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'] };
      }
      if (provider.baseUrl.includes('localhost'))
        return {
          error: `request to models failed: error sending request for url (${provider.baseUrl}/models): connection refused`,
        };
      const key = provider.credential.replace(/^token:/, '');
      if (provider.credential.startsWith('token:') && key.length < 20)
        return { error: 'HTTP 401 Unauthorized: invalid api key' };
      listed.set(provider.id, {
        models: ['large', 'small', 'coder'],
        api: provider.api,
        name: provider.name ?? provider.id,
      });
      return { models: ['large', 'small', 'coder'] };
    },
    chief_home: LAB_CHIEF_HOME,
    dismiss_welcome: {},
  };
}
