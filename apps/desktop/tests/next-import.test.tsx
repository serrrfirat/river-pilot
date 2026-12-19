// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { workflow } from '../src/api';
import { offerWords } from '../src/next/pages/ChiefPage';
import {
  declineImportOffer,
  ImportHost,
  openImport,
  resetImportOfferForTest,
  useImportOffer,
} from '../src/next/pages/ImportSheet';
import type { ImportCandidate } from '../src/types';

vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn(), workflow: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));

const session = (
  index: number,
  project: string | null,
  fields: Partial<ImportCandidate> = {},
): ImportCandidate => ({
  source: index % 2 ? 'codex' : 'claude',
  path: `/sessions/${index}.jsonl`,
  cwd: project ? `/Users/sam/Code/${project}` : '/Users/sam',
  title: `Session ${index}`,
  modified: `2026-11-${String(24 - index).padStart(2, '0')}T09:00:00Z`,
  project,
  session: `s-${index}`,
  ...fields,
});

const sessions = [
  session(0, 'storefront'),
  session(1, 'dashboard'),
  // Spawned from the first, so it comes over under it.
  session(2, 'storefront', { parent: 's-0' }),
  session(3, null),
  session(4, 'mobile', { imported: true }),
];

let root: Root;
let container: HTMLDivElement;
let listing: () => Promise<unknown>;
let importing: (input: Record<string, unknown>) => Promise<unknown>;

const sheet = () => document.querySelector<HTMLElement>('.sheet');
const button = (name: string | RegExp) =>
  [...document.querySelectorAll('button')].find((each) =>
    typeof name === 'string'
      ? each.textContent === name || each.getAttribute('aria-label') === name
      : name.test(each.textContent ?? ''),
  );

async function click(name: string | RegExp) {
  const target = button(name);
  expect(target, `${String(name)} in ${sheet()?.textContent}`).toBeDefined();
  await act(async () => target!.click());
}

const imports = () =>
  vi
    .mocked(workflow)
    .mock.calls.filter(([, operation]) => operation === 'import')
    .map(([id, , input]) => [id, input as Record<string, unknown>] as const);

async function open() {
  await act(async () => root.render(<div className="rp">{<ImportHost projects={[]} />}</div>));
  await act(async () => openImport());
  await act(async () => {});
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  listing = async () => sessions;
  importing = async () => null;
  vi.mocked(workflow)
    .mockReset()
    .mockImplementation(async (_id, operation, input) =>
      operation === 'import_candidates' ? listing() : importing(input as Record<string, unknown>),
    );
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  resetImportOfferForTest();
  localStorage.clear();
});

it('lists sessions by project, nested under the one they came from, with the new ones chosen', async () => {
  await open();
  const groups = [...document.querySelectorAll('.imp-g')].map((group) =>
    group.getAttribute('aria-label'),
  );
  expect(groups).toEqual(['storefront', 'dashboard', 'mobile', 'Not in a project']);
  const storefront = document.querySelector('[aria-label="storefront"]')!;
  expect(
    [...storefront.querySelectorAll('.imp-r > span:not(.ck)')].map((row) => row.textContent),
  ).toEqual(['Session 0', 'Session 2']);
  expect(storefront.querySelectorAll('.imp-r')[1].getAttribute('style')).toContain('--depth: 1');
  expect(storefront.querySelector('.imp-n')?.textContent).toBe('2 of 2');
  // Brought over before: listed, ticked off, and nothing to choose.
  const mobile = document.querySelector('[aria-label="mobile"]')!;
  expect(mobile.textContent).toContain('Already here');
  expect(mobile.querySelector<HTMLButtonElement>('.imp-r')!.disabled).toBe(true);
  expect(button(/^Bring over \d/)?.textContent).toBe('Bring over 4 sessions');
});

it('chooses by project and by session, and brings the chosen over in order', async () => {
  await open();
  await click('Every session in storefront');
  expect(document.querySelector('[aria-label="storefront"] .imp-n')?.textContent).toBe('0 of 2');
  await click('Every session in storefront');
  await click(/^Session 1/);
  expect(
    document
      .querySelector('[aria-label="Every session in dashboard"]')
      ?.getAttribute('aria-checked'),
  ).toBe('false');
  await click('Bring over 3 sessions');
  await act(async () => {});
  expect(imports().map(([, input]) => input.path)).toEqual([
    '/sessions/0.jsonl',
    '/sessions/2.jsonl',
    '/sessions/3.jsonl',
  ]);
  const [, first] = imports()[0];
  expect(first).toMatchObject({
    source: 'claude',
    cwd: '/Users/sam/Code/storefront',
    title: 'Session 0',
    humanCreated: true,
    warp: 'storefront',
  });
  expect(imports()[1][1].parent).toBe('s-0');
  expect(imports()[2][1]).not.toHaveProperty('warp');
  expect(sheet()?.querySelector('h2')?.textContent).toBe('Brought over 3 sessions');
  expect(sheet()?.textContent).toContain('storefront2 threads');
  await click('Done');
  expect(sheet()).toBeNull();
});

it('keeps a session that failed in the list, and tries it again as the same thread', async () => {
  let refuse = true;
  importing = async (input) => {
    if (input.path === '/sessions/1.jsonl' && refuse) throw new Error('disk full');
    return null;
  };
  await open();
  await click('Bring over 4 sessions');
  await act(async () => {});
  expect(sheet()?.querySelector('h2')?.textContent).toBe('Bring your sessions');
  expect(document.querySelector('[aria-label="dashboard"]')?.textContent).toContain(
    'Couldn’t bring it over',
  );
  expect(sheet()?.textContent).toContain('Some didn’t come over. Try them again.');
  expect(document.querySelector('[aria-label="storefront"] .imp-n')?.textContent).toBe('All here');

  refuse = false;
  await click('Bring over 1 session');
  await act(async () => {});
  const tries = imports().filter(([, input]) => input.path === '/sessions/1.jsonl');
  expect(tries).toHaveLength(2);
  expect(tries[0][0]).toBe(tries[1][0]);
  expect(sheet()?.querySelector('h2')?.textContent).toBe('Brought over 1 session');
});

it('says there is nothing to bring over, and offers to look again when the list did not read', async () => {
  listing = async () => {
    throw new Error('cwd must be a nonempty string');
  };
  await open();
  expect(sheet()?.textContent).toContain('No Claude Code or Codex sessions on this computer.');
  await click('Close');
  expect(sheet()).toBeNull();

  listing = async () => {
    throw new Error('the daemon went away');
  };
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  await act(async () => openImport());
  await act(async () => {});
  expect(sheet()?.textContent).toContain('Couldn’t look through Claude Code and Codex just now.');
  listing = async () => sessions;
  await click('Try again');
  await act(async () => {});
  expect(button('Bring over 4 sessions')).toBeDefined();
});

it('asks the first time to bring over what is not here yet, until brought or declined', async () => {
  function Offer() {
    const offer = useImportOffer();
    return (
      <p className="offer">{offer === undefined ? 'asking' : offer ? offerWords(offer) : 'none'}</p>
    );
  }
  const text = () => document.querySelector('.offer')?.textContent;
  await act(async () => root.render(<Offer />));
  await act(async () => {});
  // The one already brought over, and the one from no project, count as they are.
  expect(text()).toBe('I found 4 Claude Code and Codex sessions on this computer, in 2 projects.');
  const asked = () =>
    vi.mocked(workflow).mock.calls.filter(([, operation]) => operation === 'import_candidates')
      .length;
  expect(asked()).toBe(1);
  // Bringing them over asks again once the sheet closes.
  listing = async () => sessions.map((each) => ({ ...each, imported: true }));
  await act(async () =>
    root.render(
      <>
        <Offer />
        <ImportHost projects={[]} />
      </>,
    ),
  );
  await act(async () => openImport());
  await act(async () => {});
  await click('Cancel');
  await act(async () => {});
  expect(text()).toBe('none');
  // Not now keeps it away, without asking.
  listing = async () => sessions;
  resetImportOfferForTest();
  await act(async () => {});
  expect(text()).toMatch(/^I found 4/);
  await act(async () => declineImportOffer());
  expect(text()).toBe('none');
  expect(localStorage.getItem('river-pilot-next-import-offer')).toBe('declined');
  const before = asked();
  resetImportOfferForTest();
  await act(async () => {});
  expect(asked()).toBe(before);
});
