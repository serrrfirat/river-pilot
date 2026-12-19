// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { backend } from '../src/api';
import { ConnectorsSettings } from '../src/ConnectorsSettings';
import {
  connectorStatus,
  type Connector,
  type ConnectorPreset,
  type ConnectorsStatus,
} from '../src/connectors';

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
  let fail!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  return { promise, open, fail };
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let calls: [string, unknown][];
let answers: Record<string, (params: Record<string, unknown>) => Promise<ConnectorsStatus>>;

const button = (text: string, within: ParentNode = container) =>
  [...within.querySelectorAll('button')].find((button) => button.textContent === text);
const row = (id: string) => container.querySelector(`[data-connector="${id}"]`);
const rowStatus = (id: string) => row(id)?.querySelector('.connector-status')?.textContent;

async function render() {
  await act(async () => {
    root.render(<ConnectorsSettings fail={() => {}} />);
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  calls = [];
  answers = {
    connectors: async () => ({ connectors: [], presets }),
  };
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

it('one click on a preset shows it signing in before the host answers, then signs in', async () => {
  await render();
  const added = gate<ConnectorsStatus>();
  answers.connector_add = () => added.promise;
  answers.connector_sign_in = async () => ({
    connectors: [linear({ state: 'signing_in', signInUrl: 'https://linear.app/oauth' })],
    presets,
  });
  const linearRow = [...container.querySelectorAll('.connector-add-row')].find((row) =>
    row.textContent?.includes('Linear'),
  )!;
  await act(async () => button('Connect', linearRow)!.click());
  // Before any answer: the row is there, saying what happens next.
  expect(rowStatus('pending:linear')).toBe('Opening your browser…');
  expect(calls.at(-1)).toEqual(['connector_add', { preset: 'linear' }]);
  await act(async () => added.open({ connectors: [linear({})], presets }));
  expect(calls.map(([method]) => method)).toContain('connector_sign_in');
  expect(rowStatus('linear')).toBe('Waiting for the browser sign-in');
  // Linear is added: it no longer shows among the ones to add.
  expect(
    [...container.querySelectorAll('.connector-add-row')].some((row) =>
      row.textContent?.includes('Linear'),
    ),
  ).toBe(false);
});

it('a failed add keeps the form and says why', async () => {
  await render();
  answers.connector_add = async () => {
    throw new Error('GitHub did not accept the token');
  };
  const githubRow = [...container.querySelectorAll('.connector-add-row')].find((row) =>
    row.textContent?.includes('GitHub'),
  )!;
  await act(async () => button('Add token', githubRow)!.click());
  const input = container.querySelector<HTMLInputElement>(
    '.connector-form input[type="password"]',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'ghp_x');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button('Add GitHub')!.click());
  expect(calls.at(-1)).toEqual(['connector_add', { preset: 'github', token: 'ghp_x' }]);
  expect(container.querySelector('.connector-form [role="alert"]')?.textContent).toBe(
    'GitHub did not accept the token',
  );
  // The pending row went away; the token is still there to fix.
  expect(row('pending:github')).toBeNull();
  expect(container.querySelector<HTMLInputElement>('.connector-form input')!.value).toBe('ghp_x');
});

it('turning a connector off shows at once and asks the host', async () => {
  answers.connectors = async () => ({
    connectors: [
      linear({
        state: 'connected',
        tools: [{ name: 'get_issue', description: '', readOnly: true }],
      }),
    ],
    presets,
  });
  await render();
  expect(rowStatus('linear')).toBe('Connected · 1 tool');
  const off = gate<ConnectorsStatus>();
  answers.connector_update = () => off.promise;
  await act(async () => (row('linear')!.querySelector('.provider-summary') as HTMLElement).click());
  const toggle = row('linear')!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  await act(async () => toggle.click());
  expect(rowStatus('linear')).toBe('Off');
  expect(calls.at(-1)).toEqual(['connector_update', { id: 'linear', enabled: false }]);
  await act(async () =>
    off.open({ connectors: [linear({ state: 'off', enabled: false })], presets }),
  );
  expect(rowStatus('linear')).toBe('Off');
});

it('says what each state means', () => {
  expect(connectorStatus(linear({ state: 'connected', tools: [] })).text).toBe('Connected');
  expect(
    connectorStatus(linear({ state: 'failed', error: 'Could not reach mcp.linear.app\nmore' })),
  ).toEqual({
    text: 'Could not reach mcp.linear.app',
    tone: 'error',
  });
  expect(connectorStatus(linear({ state: 'signed_out' })).tone).toBe('warn');
});
