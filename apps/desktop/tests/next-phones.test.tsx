// @vitest-environment jsdom
import { act as react } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { listen } from '@tauri-apps/api/event';
import { act, backend } from '../src/api';
import { setHostsForTest } from '../src/hosts';
import { appStore } from '../src/next/data/store';
import { PhonesGroup } from '../src/next/settings/PhonesPage';
import type {
  ConnectionsConfig,
  PairedPhone,
  PhoneAttempt,
  PhoneEndpoint,
  PhoneOfferState,
  PhoneStatus,
} from '../src/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('../src/api', () => ({ backend: vi.fn(), act: vi.fn(), workflow: vi.fn() }));
vi.mock('../src/clipboard', () => ({ copyText: vi.fn(async () => {}) }));
vi.mock('../src/next/surface', () => ({ openSurface: vi.fn(async () => {}) }));

const on: ConnectionsConfig = { phones: true, relays: 'public', listen: 'all', port: 41641 };
const ready: Extract<PhoneEndpoint, { state: 'ready' }> = {
  state: 'ready',
  id: 'b5a2c0ffee',
  port: 41641,
  homeRelay: 'https://relay-b.example./',
  addrs: ['192.168.1.20:41641'],
  missing: [],
  relays: [{ url: 'https://relay-b.example./', state: 'connected' }],
  network: { udpV4: true, udpV6: false, publicV4: '198.51.100.4:41641' },
};
const iphone: PairedPhone = {
  id: 'd1',
  name: 'Ada’s iPhone',
  platform: 'ios',
  pairedAt: '2026-11-23T20:00:00.000Z',
  model: 'iPhone 17 Pro',
  os: 'iOS 27.1',
  appVersion: '1.4',
  connected: true,
  path: 'direct',
  ip: '100.101.102.7',
  ipKind: 'tailscale',
  lastActiveAt: '2026-11-30T09:00:00.000Z',
};
const pixel: PairedPhone = {
  id: 'd2',
  name: 'Pixel 10',
  platform: 'android',
  pairedAt: '2026-11-20T20:00:00.000Z',
  model: 'Pixel 10',
  os: 'Android 16',
  appVersion: '1.4',
  connected: false,
  path: 'relayed',
  relay: 'relay-b.example',
  lastActiveAt: '2026-11-29T18:30:00.000Z',
};
const asking = (attempt: string, digits: string): PhoneAttempt => ({
  state: 'awaitingApproval',
  attempt,
  name: 'Sam’s iPad',
  platform: 'ios',
  model: 'iPad Air',
  os: 'iPadOS 27.1',
  appVersion: '1.4',
  digits,
  remaining: 300,
});
const open = (remaining: number): PhoneOfferState => ({
  state: 'open',
  expiresAt: Date.now() + remaining * 1000,
  remaining,
});

let root: Root;
let container: HTMLDivElement;
let status: PhoneStatus;
let offer: PhoneOfferState;
/** What the daemon answers, by operation, past the phones defaults; a function may refuse. */
let answers: Record<string, unknown>;

const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll('button')].find(
    (each) => each.textContent === name || each.getAttribute('aria-label') === name,
  );
async function click(name: string, within?: ParentNode) {
  const target = button(name, within);
  expect(
    target,
    `${name} in ${(within as HTMLElement | undefined)?.textContent ?? ''}`,
  ).toBeDefined();
  await react(async () => target!.click());
}
const row = (name: string) =>
  [...container.querySelectorAll<HTMLElement>('.srow')].find(
    (each) => each.querySelector('b bdi')?.textContent === name,
  );
const panel = () => container.querySelector<HTMLElement>('.pair');
const calls = (operation: string) =>
  vi
    .mocked(backend)
    .mock.calls.filter(([method]) => method === operation)
    .map(([, input]) => input);
const saves = () => vi.mocked(act).mock.calls.map(([asked]) => asked);
const poll = () => react(async () => vi.advanceTimersByTime(1000));

/** `null` stands for a daemon with no `connections` at all. */
async function render(given: ConnectionsConfig | null = on) {
  const connections = given ?? undefined;
  appStore.set({ config: { ...appStore.get().config, connections, phonesMoving: null } });
  await react(async () => root.render(<PhonesGroup />));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
  status = {
    connections: on,
    endpoint: ready,
    listener: { state: 'off' },
    notice: null,
    duplicateKey: false,
    rests: true,
    phones: [iphone, pixel],
  };
  offer = open(600);
  answers = {};
  vi.mocked(listen).mockImplementation(async () => () => {});
  vi.mocked(backend)
    .mockReset()
    .mockImplementation(async (method: string) => {
      if (method in answers) {
        const answer = answers[method];
        return typeof answer === 'function' ? (answer as () => unknown)() : answer;
      }
      switch (method) {
        case 'phones':
          return status;
        case 'phone_pair':
          return {
            offer: 'offer-1',
            link: 'river-pilot://pair?v=2&code=c',
            svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
            text: '',
            expiresAt: Date.now() + 600_000,
          };
        case 'phone_pair_state':
          return offer;
        case 'phone_allow':
          return { device: 'd3', name: 'Sam’s iPad' };
        default:
          return {};
      }
    });
  vi.mocked(act).mockReset().mockResolvedValue(undefined);
  setHostsForTest({ hosts: [] });
  container = document.createElement('div');
  container.className = 'rp';
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await react(async () => root.unmount());
  await react(async () => vi.runOnlyPendingTimers());
  vi.useRealTimers();
  container.remove();
  vi.unstubAllGlobals();
});

it('lists each paired phone with how it last connected, and no switch on a daemon that rests phones', async () => {
  await render();
  expect(container.querySelector('header')?.textContent).toContain('2 paired');
  expect(row('Ada’s iPhone')?.textContent).toContain('Connected now');
  expect(row('Ada’s iPhone')?.querySelector('.dot-on')).not.toBeNull();
  expect(row('Pixel 10')?.textContent).toContain('Last active');
  expect(row('Pixel 10')?.querySelector('.dot-on')).toBeNull();
  expect(container.textContent).not.toContain('Allow phones to connect');
  // With two phones, every phone can go at once, beside Pair a phone.
  const pairRow = button('Pair a phone')!.closest('.srow')!;
  expect(button('Disconnect every phone…', pairRow)).toBeDefined();
});

it('pairs a phone in place: a code to scan, then Allow for the phone that used it', async () => {
  await render();
  await click('Pair a phone');
  expect(calls('phone_pair')).toEqual([{ rest: true }]);
  expect(panel()?.textContent).toContain('Scan this with River Pilot on your phone');
  expect(panel()?.querySelector('img')?.getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
  expect(panel()?.textContent).toContain('10:00 left');
  // Disconnect every phone steps aside while a code is open.
  expect(button('Disconnect every phone…')).toBeUndefined();
  expect(document.activeElement).toBe(panel());

  offer = asking('a1', '418207');
  await poll();
  expect(panel()?.getAttribute('aria-label')).toBe('Allow this phone?');
  expect(panel()?.querySelector('.pair-digits')?.textContent).toBe('418 207');
  expect(panel()?.textContent).toContain('“Sam’s iPad” (iPad Air)');
  expect(panel()?.querySelector('img')).toBeNull();
  // Focus stays on the panel, never on Allow.
  expect(document.activeElement).toBe(panel());

  await click('Allow', panel()!);
  expect(calls('phone_allow')).toEqual([{ attempt: 'a1' }]);
  expect(panel()?.textContent).toContain('Paired with Sam’s iPad.');
  await click('Done', panel()!);
  expect(panel()).toBeNull();
  expect(document.activeElement).toBe(button('Pair a phone'));
  expect(calls('phone_pair_cancel')).toEqual([]);
});

it('denies the phone with Deny, and cancels an open code with Cancel', async () => {
  await render();
  await click('Pair a phone');
  offer = asking('a2', '120934');
  await poll();
  await click('Deny', panel()!);
  expect(calls('phone_deny')).toEqual([{ attempt: 'a2' }]);
  expect(calls('phone_allow')).toEqual([]);
  await click('Close', panel()!);

  offer = open(600);
  await click('Pair a phone');
  await click('Cancel', panel()!);
  expect(panel()).toBeNull();
  expect(calls('phone_pair_cancel')).toEqual([{ offer: 'offer-1' }]);
});

it('says a code two phones used may have been seen, and offers a new one', async () => {
  await render();
  await click('Pair a phone');
  offer = { state: 'leaked' };
  await poll();
  expect(panel()?.textContent).toContain('This code is closed');
  expect(panel()?.textContent).toContain('Two phones used this code');
  expect(button('New code', panel()!)).toBeDefined();
});

it('disconnects one phone only after asking in its row, with Cancel first', async () => {
  setHostsForTest({ hosts: [{ id: 'mini', name: 'mac-mini', state: 'connected' }] });
  await render();
  await click('More for Pixel 10');
  await react(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent === 'Disconnect…')!
      .click(),
  );
  const ask = row('Pixel 10')!;
  expect(ask.className).toContain('is-ask');
  expect(ask.textContent).toContain('Your other phones stay connected.');
  expect(ask.textContent).toContain('Linked computers it paired with keep it');
  expect(document.activeElement?.textContent).toBe('Cancel');
  expect(calls('phone_revoke')).toEqual([]);

  answers.phone_revoke = () => {
    throw new Error('Error: the daemon is busy');
  };
  await click('Disconnect', ask);
  expect(calls('phone_revoke')).toEqual([{ id: 'd2' }]);
  // A refusal stays in the row it came from, without the raw prefix.
  expect(row('Pixel 10')?.querySelector('.set-err')?.textContent).toBe('the daemon is busy');
  await click('Cancel', row('Pixel 10')!);
  expect(row('Pixel 10')?.className).not.toContain('is-ask');
});

it('renames a phone in place, and keeps a refusal beside the field', async () => {
  await render();
  await click('More for Ada’s iPhone');
  await react(async () =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent === 'Rename…')!
      .click(),
  );
  const field = container.querySelector<HTMLInputElement>(
    'input[aria-label="New name for Ada’s iPhone"]',
  )!;
  expect(document.activeElement).toBe(field);
  answers.phone_rename = () => {
    throw new Error('name too long');
  };
  await react(async () => {
    field.value = 'Ada’s work phone';
    field.form!.requestSubmit();
  });
  expect(calls('phone_rename')).toEqual([{ id: 'd1', name: 'Ada’s work phone' }]);
  expect(container.textContent).toContain('Couldn’t rename it: name too long');

  delete answers.phone_rename;
  await react(async () => field.form!.requestSubmit());
  expect(container.querySelector('input[aria-label="New name for Ada’s iPhone"]')).toBeNull();
});

it('disconnects every phone after a sheet that says the key stays', async () => {
  await render();
  await click('Disconnect every phone…');
  const sheet = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
  expect(sheet.textContent).toContain('This computer’s connection key stays the same.');
  expect(sheet.textContent).not.toContain('Linked computers');
  expect(calls('phone_unpair_all')).toEqual([]);
  await click('Disconnect every phone', sheet);
  expect(calls('phone_unpair_all')).toEqual([{}]);
  expect(calls('phone_reset')).toEqual([]);
});

it('chooses how phones reach this computer, and checks your own relay as https', async () => {
  await render();
  const select = container.querySelector<HTMLSelectElement>(
    'select[aria-label="How phones reach this computer"]',
  )!;
  await react(async () => {
    select.value = 'none';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(saves()).toEqual([{ action: 'set_config', patch: { connections: { relays: 'none' } } }]);

  await react(async () => {
    select.value = 'custom';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  // Choosing your own relay saves nothing until an address is given.
  expect(saves()).toHaveLength(1);
  const field = container.querySelector<HTMLInputElement>(
    'input[aria-label="Your relay addresses"]',
  )!;
  const type = (value: string) =>
    react(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  await type('http://relay.example.com');
  await react(async () => field.form!.requestSubmit());
  expect(saves()).toHaveLength(1);
  expect(container.querySelector('[data-setting="relays"] .set-err')).not.toBeNull();

  await type('https://relay.example.com');
  await react(async () => field.form!.requestSubmit());
  expect(saves()[1]).toEqual({
    action: 'set_config',
    patch: { connections: { relays: ['https://relay.example.com'] } },
  });
});

it('keeps the switch for a daemon that cannot rest phones by itself', async () => {
  status = { ...status, rests: false, phones: [] };
  await render({ ...on, phones: false });
  const toggle = container.querySelector<HTMLElement>('[data-setting="phones"] [role="switch"]')!;
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  // No phone: nothing to disconnect at once.
  expect(button('Disconnect every phone…')).toBeUndefined();
  await react(async () => toggle.click());
  expect(saves()).toEqual([{ action: 'set_config', patch: { connections: { phones: true } } }]);
});

it('asks before resetting the key another computer may be using', async () => {
  status = { ...status, duplicateKey: true };
  await render();
  await click('Reset the key…');
  const sheet = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
  expect(sheet.textContent).toContain('For a lost phone, disconnect that phone instead.');
  await click('Reset the key', sheet);
  expect(calls('phone_reset')).toEqual([{}]);
});

it('sends a daemon that pairs phones the older way to the classic Settings', async () => {
  await render(null);
  expect(container.textContent).toContain('pairs phones the older way');
  expect(button('Pair a phone')).toBeUndefined();
  expect(button('Open the classic Settings')).toBeDefined();
});
