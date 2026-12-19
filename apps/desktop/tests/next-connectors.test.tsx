// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { backend } from '../src/api';
import {
  connectorsCache,
  type Connector,
  type ConnectorPreset,
  type ConnectorsStatus,
} from '../src/connectors';
import { ConnectorsPage } from '../src/next/settings/ConnectorsPage';

vi.mock('../src/api', () => ({ backend: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/openLink', () => ({
  openWebUrl: vi.fn(async () => {}),
  safeWebUrl: (url?: string) => url,
}));

const presets: ConnectorPreset[] = [
  {
    id: 'linear',
    name: 'Linear',
    blurb: 'Issues',
    url: 'https://mcp.linear.app/mcp',
    auth: 'oauth',
    icon: 'M0 0h24v24H0z',
  },
  {
    id: 'github',
    name: 'GitHub',
    blurb: 'Code',
    url: 'https://api.githubcopilot.com/mcp/',
    auth: 'token',
    icon: 'M0 0h24v24H0z',
    tokenHelp: 'A token.',
    tokenUrl: 'https://github.com/settings/tokens',
  },
];

const linear = (fields: Partial<Connector>): Connector => ({
  id: 'linear',
  name: 'Linear',
  preset: 'linear',
  url: 'https://mcp.linear.app/mcp',
  auth: 'oauth',
  enabled: true,
  state: 'signed_out',
  tools: [],
  hasClientId: false,
  ...fields,
});

function gate<T>() {
  let open!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let calls: [string, unknown][];
let answers: Record<string, (params: Record<string, unknown>) => Promise<ConnectorsStatus>>;

const button = (text: string, within: ParentNode = container) =>
  [...within.querySelectorAll('button')].find((each) => each.textContent?.trim() === text);
const card = (id: string) => container.querySelector(`[data-connector="${id}"]`);
const status = (id: string) => card(id)?.querySelector('.pa-top small')?.textContent;
const addRow = (id: string) => container.querySelector(`[data-add="${id}"]`);

async function render() {
  await act(async () => root.render(<ConnectorsPage />));
}

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  connectorsCache.set(null as unknown as ConnectorsStatus);
  calls = [];
  answers = { connectors: async () => ({ connectors: [], presets }) };
  vi.mocked(backend).mockImplementation(async (method, params) => {
    calls.push([method, params]);
    const answer = answers[method];
    if (!answer) throw new Error(`unexpected ${method}`);
    return answer(params as Record<string, unknown>);
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it('with nothing connected, says so and offers each one', async () => {
  await render();
  expect(container.textContent).toContain('Nothing connected yet.');
  expect(container.textContent).toContain('Connect one');
  expect(button('Connect', addRow('linear')!)).toBeTruthy();
  expect(button('Add token', addRow('github')!)).toBeTruthy();
  expect(button('Add', addRow('custom')!)).toBeTruthy();
  expect(container.textContent).toContain('What agents may do');
});

it('one click on Connect shows it signing in before the host answers, then signs in', async () => {
  await render();
  const added = gate<ConnectorsStatus>();
  answers.connector_add = () => added.promise;
  answers.connector_sign_in = async () => ({
    connectors: [linear({ state: 'signing_in', signInUrl: 'https://linear.app/oauth' })],
    presets,
  });
  await act(async () => button('Connect', addRow('linear')!)!.click());
  expect(status('pending:linear')).toBe('Opening your browser…');
  expect(calls.at(-1)).toEqual(['connector_add', { preset: 'linear' }]);
  await act(async () => added.open({ connectors: [linear({})], presets }));
  expect(calls.map(([method]) => method)).toContain('connector_sign_in');
  expect(status('linear')).toBe('Finish signing in to Linear in your browser');
  expect(button('Open it again', card('linear')!)).toBeTruthy();
  expect(addRow('linear')).toBeNull();
  expect(container.textContent).toContain('Add another');
});

it('a refused token keeps the form, the token and the reason', async () => {
  await render();
  answers.connector_add = async () => {
    throw new Error('GitHub did not accept the token');
  };
  await act(async () => button('Add token', addRow('github')!)!.click());
  const input = addRow('github')!.querySelector<HTMLInputElement>('input')!;
  expect(input.type).toBe('password');
  expect(button('Check token', addRow('github')!)!.disabled).toBe(true);
  await type(input, 'a-test-token');
  await act(async () => button('Check token', addRow('github')!)!.click());
  expect(calls.at(-1)).toEqual(['connector_add', { preset: 'github', token: 'a-test-token' }]);
  expect(addRow('github')!.querySelector('.conn-err')?.textContent).toBe(
    'GitHub did not accept the token',
  );
  expect(card('pending:github')).toBeNull();
  expect(addRow('github')!.querySelector<HTMLInputElement>('input')!.value).toBe('a-test-token');
});

it('turning a connector off shows at once and asks the host', async () => {
  answers.connectors = async () => ({
    connectors: [
      linear({
        state: 'connected',
        tools: [
          { name: 'get_issue', description: '', readOnly: true },
          { name: 'save_issue', description: '', readOnly: false },
        ],
      }),
    ],
    presets,
  });
  await render();
  expect(status('linear')).toBe('Connected · 2 tools');
  expect(container.textContent).toContain('1 connected');
  const off = gate<ConnectorsStatus>();
  answers.connector_update = () => off.promise;
  await act(async () =>
    card('linear')!.querySelector<HTMLButtonElement>('[aria-expanded]')!.click(),
  );
  expect(card('linear')!.textContent).toContain('get_issue');
  const toggle = card('linear')!.querySelector<HTMLButtonElement>('[role="switch"]')!;
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  await act(async () => toggle.click());
  expect(status('linear')).toBe('Agents can’t use it');
  expect(calls.at(-1)).toEqual(['connector_update', { id: 'linear', enabled: false }]);
  await act(async () =>
    off.open({ connectors: [linear({ state: 'off', enabled: false })], presets }),
  );
  expect(status('linear')).toBe('Agents can’t use it');
});

it('Remove asks in place, and a refused remove puts it back with the reason', async () => {
  answers.connectors = async () => ({
    connectors: [linear({ state: 'connected' })],
    presets,
  });
  await render();
  await act(async () =>
    card('linear')!.querySelector<HTMLButtonElement>('[aria-expanded]')!.click(),
  );
  await act(async () => button('Remove…', card('linear')!)!.click());
  expect(card('linear')!.textContent).toContain('Remove Linear?');
  answers.connector_remove = async () => {
    throw new Error('Could not delete the sign-in');
  };
  await act(async () => button('Remove', card('linear')!)!.click());
  expect(calls.at(-1)).toEqual(['connector_remove', { id: 'linear' }]);
  expect(card('linear')!.querySelector('.conn-err')?.textContent).toBe(
    'Could not delete the sign-in',
  );
});
