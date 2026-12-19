// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { openUrl } from '@tauri-apps/plugin-opener';
import { DaemonCapabilities, FileHost, FileThread } from '../src/hooks';
import { HtmlPreview } from '../src/HtmlPreview';
import { workflow } from '../src/api';
import { briefPagePath } from '../src/pageBridge';
import {
  clearPageGrants,
  clearPagePermissions,
  decidePage,
  GESTURE_REPORT_WAIT_MS,
  pagePermission,
} from '../src/pageBridge';
import { questionFromRpc, samplingResult } from '../src/pageModel';
import { deliverPagePreview } from '../src/pagePreview';
import {
  downloadName,
  downloadsFromRpc,
  initializeResult,
  isRpcNonce,
  linkFromRpc,
  MCP_APPS_PROTOCOL,
  messageFromRpc,
  parsePageRpc,
  rpcNonce,
} from '../src/pageRpc';
import type { PageReply } from '../src/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../src/api', async (original) => ({
  ...(await original<typeof import('../src/api')>()),
  workflow: vi.fn(),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn(async () => undefined) }));
const { submit } = vi.hoisted(() => ({ submit: vi.fn(async () => undefined) }));
vi.mock('../src/outbox', async (original) => ({
  ...(await original<typeof import('../src/outbox')>()),
  submit,
}));
vi.mock('../src/report', async (original) => ({
  ...(await original<typeof import('../src/report')>()),
  report: vi.fn(async () => undefined),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Submission = { id: string; threadId: string; prompt: string; page?: PageReply };

let opened = 0;
/** What each save dialog answers, in turn: a path, or null when cancelled. */
let saveAnswers: (string | null)[] = [];
let container: HTMLDivElement;
let toolbar: HTMLDivElement;
let root: Root;

beforeEach(() => {
  opened = 0;
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === 'page_preview_open') {
      const session = `rpc-sess-${++opened}`;
      return {
        session,
        url: `river-pilot-page://${session}/__riverPilot_index__.html`,
        sha256: 'a'.repeat(64),
      };
    }
    if (command === 'save_file') return saveAnswers.shift() ?? null;
    return undefined;
  });
  saveAnswers = [];
  submit.mockReset();
  submit.mockResolvedValue(undefined);
  vi.mocked(workflow).mockReset();
  localStorage.clear();
  clearPageGrants();
  clearPagePermissions();
  vi.mocked(openUrl).mockClear();
  container = document.createElement('div');
  toolbar = document.createElement('div');
  document.body.append(toolbar, container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
});

async function mount({
  pageReplies = true,
  brief,
}: {
  pageReplies?: boolean;
  /** The artifact the page is, rather than a workspace file. */
  brief?: string;
} = {}) {
  await act(async () => {
    root.render(
      <DaemonCapabilities value={['page_reply']}>
        <FileHost value={null}>
          <FileThread value="thread-1">
            <HtmlPreview
              html="<button>Go</button>"
              name="app.html"
              path={brief ? briefPagePath(brief) : 'pages/app.html'}
              resolvedPath={brief ? briefPagePath(brief) : undefined}
              syntheticIdentity={!!brief}
              dir={brief ? undefined : '/ws'}
              host={null}
              quoteTarget={{ threadId: 'thread-1', locked: false }}
              pageReplies={pageReplies}
              toolbar={toolbar}
            />
          </FileThread>
        </FileHost>
      </DaemonCapabilities>,
    );
  });
  const frame = container.querySelector('iframe')!;
  const session = /^river-pilot-page:\/\/([^/]+)\//.exec(frame.getAttribute('src')!)![1];
  const heard = vi.spyOn(frame.contentWindow!, 'postMessage');
  return { frame, session, heard };
}

const gesture = (session: string, at = Date.now()) =>
  act(() => {
    deliverPagePreview({ kind: 'interact', session, at });
  });

const post = (frame: HTMLIFrameElement, data: unknown) =>
  act(async () => {
    window.dispatchEvent(
      new MessageEvent('message', { source: frame.contentWindow, origin: 'null', data }),
    );
  });

/** A JSON-RPC request from the page. */
const request = (frame: HTMLIFrameElement, id: number, method: string, params?: object) =>
  post(frame, { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });

type Heard = { mock: { calls: unknown[][] } };
/** What the page heard, as posted. */
const said = (heard: Heard) => heard.mock.calls.map(([data]) => data as Record<string, unknown>);
/** The page's answer to request `id`. */
const answer = (heard: Heard, id: number) =>
  said(heard).find((data) => data.jsonrpc === '2.0' && data.id === id);

const settle = () => act(async () => {});
const sent = () => (submit.mock.calls as unknown as [Submission][]).map(([entry]) => entry);
const allow = () =>
  act(() => decidePage({ threadId: 'thread-1', host: null, path: '/ws/pages/app.html' }, 'always'));
const text = (value: string) => ({ role: 'user', content: [{ type: 'text', text: value }] });

it('answers the MCP Apps handshake and ping, with replies off too, and nothing else it does not offer', async () => {
  const { frame, heard } = await mount({ pageReplies: false });
  await request(frame, 1, 'ui/initialize', {
    appInfo: { name: 'Poll', version: '1.0.0' },
    appCapabilities: {},
    protocolVersion: MCP_APPS_PROTOCOL,
  });
  const result = answer(heard, 1)!.result as ReturnType<typeof initializeResult>;
  expect(result.protocolVersion).toBe(MCP_APPS_PROTOCOL);
  expect(result.hostInfo.name).toBe('River Pilot');
  // With replies off, the page is told it cannot message the thread or open links.
  expect(result.hostCapabilities).toEqual({ logging: {}, downloadFile: {} });
  expect(result.hostContext).toMatchObject({
    theme: 'light',
    displayMode: 'inline',
    platform: 'desktop',
  });

  await post(frame, { jsonrpc: '2.0', method: 'ui/notifications/initialized' });
  await post(frame, {
    jsonrpc: '2.0',
    method: 'notifications/message',
    params: { level: 'info', data: 'ready' },
  });
  await request(frame, 2, 'ping');
  expect(answer(heard, 2)).toEqual({ jsonrpc: '2.0', id: 2, result: {} });
  await request(frame, 3, 'ui/request-display-mode', { mode: 'fullscreen' });
  expect(answer(heard, 3)?.result).toEqual({ mode: 'inline' });
  await request(frame, 4, 'resources/read', { uri: 'ui://poll' });
  expect(answer(heard, 4)?.error).toMatchObject({ code: -32601 });
  await request(frame, 5, 'ui/message', text('Hi'));
  expect(answer(heard, 5)?.error).toMatchObject({ code: -32000 });
  // Malformed: answered when it has an id, ignored otherwise.
  await post(frame, { jsonrpc: '2.0', id: 6, method: 'ui/message', params: 'nope' });
  expect(answer(heard, 6)?.error).toMatchObject({ code: -32600 });
  // Notifications and a page's responses need no answer.
  expect(said(heard)).toHaveLength(6);
  expect(submit).not.toHaveBeenCalled();
});

it('offers messages and links once replies are on', async () => {
  const { frame, heard } = await mount();
  await request(frame, 1, 'ui/initialize', {
    appInfo: { name: 'Poll', version: '1.0.0' },
    appCapabilities: {},
    protocolVersion: MCP_APPS_PROTOCOL,
  });
  expect((answer(heard, 1)!.result as { hostCapabilities: object }).hostCapabilities).toEqual({
    logging: {},
    downloadFile: {},
    message: { text: {} },
    openLinks: {},
  });
});

it('sends ui/message to the thread through the reply gates, and answers it in JSON-RPC', async () => {
  const { frame, session, heard } = await mount();
  frame.focus();
  await gesture(session);
  await request(frame, 7, 'ui/message', text('Use SQLite'));
  // The first message waits for the user's answer, as any page reply does.
  expect(container.querySelector('.html-preview-permission')).not.toBeNull();
  expect(answer(heard, 7)).toBeUndefined();
  await act(async () =>
    [...container.querySelectorAll('button')]
      .find((each) => each.textContent === 'Always')!
      .click(),
  );
  await settle();
  expect(sent().map((entry) => [entry.threadId, entry.prompt])).toEqual([
    ['thread-1', 'From app.html: Use SQLite'],
  ]);
  expect(answer(heard, 7)).toEqual({ jsonrpc: '2.0', id: 7, result: {} });
  // Only JSON-RPC goes back, and nothing about the request is kept.
  expect(said(heard).some((data) => data.type === 'river-pilot.ack')).toBe(false);
  expect(JSON.stringify({ ...localStorage })).not.toContain('rpc-');

  // One message per gesture still: without a click of its own, the next is refused.
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  await request(frame, 8, 'ui/message', text('No click'));
  await act(async () => vi.advanceTimersByTime(GESTURE_REPORT_WAIT_MS + 60));
  expect(answer(heard, 8)?.error).toMatchObject({ code: -32000 });
  expect(submit).toHaveBeenCalledTimes(1);
});

it('refuses a message the user declined, without the keyboard, or that is not text', async () => {
  const { frame, session, heard } = await mount();
  await request(frame, 1, 'ui/message', text('Unfocused'));
  expect(answer(heard, 1)?.error).toMatchObject({ code: -32000 });

  frame.focus();
  await gesture(session);
  await request(frame, 2, 'ui/message', {
    role: 'user',
    content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }],
  });
  expect(answer(heard, 2)?.error).toMatchObject({ code: -32602 });

  await gesture(session);
  await request(frame, 3, 'ui/message', text('Nagging'));
  await act(async () =>
    [...container.querySelectorAll('button')].find((each) => each.textContent === 'Never')!.click(),
  );
  expect(answer(heard, 3)?.error).toMatchObject({
    code: -32000,
    message: 'The user declined this page’s messages',
  });
  expect(submit).not.toHaveBeenCalled();
});

it('opens ui/open-link on a gesture and says whether it opened', async () => {
  const { frame, session, heard } = await mount();
  await allow();
  frame.focus();
  await gesture(session);
  await request(frame, 1, 'ui/open-link', { url: 'https://example.com/report' });
  expect(vi.mocked(openUrl).mock.calls).toEqual([['https://example.com/report']]);
  expect(answer(heard, 1)).toEqual({ jsonrpc: '2.0', id: 1, result: {} });

  await gesture(session);
  await request(frame, 2, 'ui/open-link', { url: 'javascript:alert(1)' });
  expect(answer(heard, 2)?.error).toMatchObject({ code: -32000 });
  await request(frame, 3, 'ui/open-link', {});
  expect(answer(heard, 3)?.error).toMatchObject({ code: -32602 });
  expect(openUrl).toHaveBeenCalledTimes(1);
});

it('reads requests and notifications, and turns messages and links into page replies', () => {
  expect(parsePageRpc({ jsonrpc: '2.0', id: 'a', method: 'ping' })).toEqual({
    kind: 'request',
    id: 'a',
    method: 'ping',
    params: {},
  });
  expect(parsePageRpc({ jsonrpc: '2.0', method: 'ui/notifications/initialized' })).toMatchObject({
    kind: 'notification',
  });
  // Responses, other dialects, and odd ids are not requests.
  expect(parsePageRpc({ jsonrpc: '2.0', id: 1, result: {} })).toBeNull();
  expect(parsePageRpc({ type: 'river-pilot.reply', text: 'x' })).toBeNull();
  expect(parsePageRpc({ jsonrpc: '2.0', id: 1.5, method: 'ping' })).toBeNull();
  expect(parsePageRpc({ jsonrpc: '2.0', id: 1, method: 'ping', params: [] })).toBeNull();

  const nonce = rpcNonce();
  expect(isRpcNonce(nonce)).toBe(true);
  expect(nonce.length).toBeLessThanOrEqual(64);
  // The first MCP Apps version sent one block, later ones a list.
  expect(messageFromRpc({ role: 'user', content: { type: 'text', text: 'One' } }, nonce)).toEqual({
    type: 'river-pilot.reply',
    text: 'One',
    nonce,
  });
  expect(
    messageFromRpc(
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Two' },
          { type: 'text', text: 'blocks' },
        ],
      },
      nonce,
    ),
  ).toMatchObject({ text: 'Two\n\nblocks' });
  expect(typeof messageFromRpc({ role: 'assistant', content: [] }, nonce)).toBe('string');
  expect(typeof messageFromRpc(text('x'.repeat(2_001)), nonce)).toBe('string');
  expect(linkFromRpc({ url: ' https://example.com ' }, nonce)).toEqual({
    type: 'river-pilot.open',
    url: 'https://example.com',
    nonce,
  });
});

it('lets an artifact’s page read and write its shared data as tools, and only its own', async () => {
  vi.mocked(workflow).mockImplementation(async (_thread, operation, input) => {
    const asked = input as Record<string, unknown>;
    if (operation === 'write_artifact_data')
      return { collection: asked.collection, key: asked.key, value: asked.value, revision: 1 };
    if (operation === 'artifact_data') throw new Error('Artifact not found in this thread');
    if (operation === 'write_artifact_file' || operation === 'artifact_files') return {};
    throw new Error(`unexpected ${operation}`);
  });
  const { frame, heard } = await mount({ brief: 'poll-1' });
  await request(frame, 1, 'ui/initialize', {
    appInfo: { name: 'Poll', version: '1' },
    appCapabilities: {},
    protocolVersion: MCP_APPS_PROTOCOL,
  });
  expect(answer(heard, 1)?.result).toMatchObject({ hostCapabilities: { serverTools: {} } });
  await request(frame, 2, 'tools/list');
  expect(
    (answer(heard, 2)?.result as { tools: { name: string }[] }).tools.map(({ name }) => name),
  ).toEqual([
    'read_data',
    'write_data',
    'list_files',
    'read_file',
    'write_file',
    'connectors',
    'connector_read',
  ]);

  // No gesture needed: the page keeps its data as it keeps its localStorage.
  await request(frame, 3, 'tools/call', {
    name: 'write_data',
    // The page cannot name another artifact: River Pilot fills in its own.
    arguments: { id: 'someone-else', collection: 'votes', key: 'ana', value: { place: 'Thai' } },
  });
  await settle();
  expect(workflow).toHaveBeenCalledWith('thread-1', 'write_artifact_data', {
    id: 'poll-1',
    collection: 'votes',
    key: 'ana',
    value: { place: 'Thai' },
  });
  expect(answer(heard, 3)?.result).toMatchObject({
    structuredContent: { collection: 'votes', key: 'ana', revision: 1 },
  });
  // A refusal is the tool's result, for the page to read.
  await request(frame, 4, 'tools/call', { name: 'read_data', arguments: {} });
  await settle();
  expect(answer(heard, 4)?.result).toEqual({
    content: [{ type: 'text', text: 'Artifact not found in this thread' }],
    isError: true,
  });
  // A file the user picked in the page is kept with the artifact.
  await request(frame, 6, 'tools/call', {
    name: 'write_file',
    arguments: { name: 'sales.csv', mimeType: 'text/csv', data: btoa('month,sales') },
  });
  await request(frame, 7, 'tools/call', { name: 'list_files', arguments: { name: 'x' } });
  await settle();
  expect(workflow).toHaveBeenCalledWith('thread-1', 'write_artifact_file', {
    id: 'poll-1',
    name: 'sales.csv',
    mimeType: 'text/csv',
    data: btoa('month,sales'),
  });
  expect(workflow).toHaveBeenCalledWith('thread-1', 'artifact_files', { id: 'poll-1' });
  await request(frame, 5, 'tools/call', { name: 'run_shell', arguments: {} });
  expect(answer(heard, 5)?.error).toMatchObject({ code: -32602 });
});

it('lets an artifact’s page ask its thread’s model once the user allows it', async () => {
  vi.mocked(workflow).mockImplementation(async (_thread, operation, input) => {
    if (operation !== 'ask_artifact_model') throw new Error(`unexpected ${operation}`);
    const asked = input as { messages: { text: string }[] };
    return { text: `Paris (${asked.messages.length})`, model: 'test/model', truncated: false };
  });
  const { frame, heard } = await mount({ brief: 'quiz-1' });
  await request(frame, 1, 'ui/initialize', {
    appInfo: { name: 'Quiz', version: '1' },
    appCapabilities: {},
    protocolVersion: MCP_APPS_PROTOCOL,
  });
  expect(answer(heard, 1)?.result).toMatchObject({ hostCapabilities: { sampling: {} } });

  // The first question waits for the user, with no toggle until they answer.
  await request(frame, 2, 'sampling/createMessage', {
    messages: [text('Capital of France?')],
    systemPrompt: 'One word.',
    maxTokens: 50,
  });
  expect(answer(heard, 2)).toBeUndefined();
  expect(workflow).not.toHaveBeenCalled();
  const stripe = container.querySelector('[aria-label="Model access"]')!;
  expect(stripe.textContent).toContain('Allow this artifact to ask this thread’s model?');
  expect(toolbar.querySelector('[data-permission="model"]')).toBeNull();

  const always = [...stripe.querySelectorAll('button')].find((b) => b.textContent === 'Always')!;
  await act(async () => always.click());
  await settle();
  expect(workflow).toHaveBeenCalledWith('thread-1', 'ask_artifact_model', {
    id: 'quiz-1',
    messages: [{ role: 'user', text: 'Capital of France?' }],
    system: 'One word.',
  });
  expect(answer(heard, 2)?.result).toEqual({
    role: 'assistant',
    content: { type: 'text', text: 'Paris (1)' },
    model: 'test/model',
    stopReason: 'endTurn',
  });
  expect(container.querySelector('[aria-label="Model access"]')).toBeNull();

  // Allowed, the next question goes straight to the model.
  await request(frame, 3, 'sampling/createMessage', {
    messages: [
      text('Capital of Italy?'),
      { role: 'assistant', content: { type: 'text', text: 'Rome' } },
      text('And Spain?'),
    ],
    maxTokens: 50,
  });
  await settle();
  expect(answer(heard, 3)?.result).toMatchObject({ content: { text: 'Paris (3)' } });

  // The toolbar's model icon blocks it again, and the page hears why.
  const toggle = toolbar.querySelector<HTMLButtonElement>('[data-permission="model"]')!;
  expect(toggle.getAttribute('aria-pressed')).toBe('true');
  await act(async () => toggle.click());
  expect(
    pagePermission('model', { threadId: 'thread-1', host: null, path: briefPagePath('quiz-1') }),
  ).toBe('never');
  await request(frame, 4, 'sampling/createMessage', { messages: [text('Hi')], maxTokens: 5 });
  expect(answer(heard, 4)?.error).toMatchObject({ code: -32000 });
  expect(workflow).toHaveBeenCalledTimes(2);
});

it('refuses held questions when the user says Never, and a model failure reaches the page', async () => {
  vi.mocked(workflow).mockRejectedValue(new Error('This page asked the model 10 times'));
  const { frame, heard } = await mount({ brief: 'quiz-2' });
  for (const id of [1, 2, 3, 4, 5])
    await request(frame, id, 'sampling/createMessage', { messages: [text(`Q${id}`)] });
  // Four questions wait for the user; the fifth is refused at once.
  expect(answer(heard, 5)?.error).toMatchObject({ code: -32000 });
  const stripe = container.querySelector('[aria-label="Model access"]')!;
  const never = [...stripe.querySelectorAll('button')].find((b) => b.textContent === 'Never')!;
  await act(async () => never.click());
  for (const id of [1, 2, 3, 4]) expect(answer(heard, id)?.error).toMatchObject({ code: -32000 });
  expect(workflow).not.toHaveBeenCalled();

  const toggle = toolbar.querySelector<HTMLButtonElement>('[data-permission="model"]')!;
  expect(toggle.getAttribute('aria-pressed')).toBe('false');
  await act(async () => toggle.click());
  await request(frame, 6, 'sampling/createMessage', { messages: [text('Q6')] });
  await settle();
  expect(answer(heard, 6)?.error).toEqual({
    code: -32603,
    message: 'This page asked the model 10 times',
  });
});

it('lets an artifact’s page read the user’s connectors once allowed, apart from the model', async () => {
  vi.mocked(workflow).mockImplementation(async (_thread, operation, input) => {
    if (operation === 'artifact_tool') {
      const asked = input as { tool: string };
      return asked.tool === 'connectors'
        ? { connectors: [{ connector: 'linear', name: 'Linear', tools: ['list_issues'] }] }
        : '[{"id":"ENG-1","title":"Checkout times out"}]';
    }
    if (operation === 'artifact_data') return { records: [] };
    throw new Error(`unexpected ${operation}`);
  });
  const { frame, heard } = await mount({ brief: 'board-1' });
  // The artifact's own data needs no answer from the user.
  await request(frame, 1, 'tools/call', { name: 'read_data', arguments: {} });
  await settle();
  expect(answer(heard, 1)?.result).toMatchObject({ structuredContent: { records: [] } });

  await request(frame, 2, 'tools/call', {
    name: 'connector_read',
    arguments: { connector: 'linear', tool: 'list_issues', arguments: { team: 'ENG' } },
  });
  expect(answer(heard, 2)).toBeUndefined();
  const stripe = container.querySelector('[aria-label="Connector access"]')!;
  expect(stripe.textContent).toContain('Allow this artifact to read from your connectors?');
  // Asking for the model is its own question.
  expect(container.querySelector('[aria-label="Model access"]')).toBeNull();
  const always = [...stripe.querySelectorAll('button')].find((b) => b.textContent === 'Always')!;
  await act(async () => always.click());
  await settle();
  expect(workflow).toHaveBeenCalledWith('thread-1', 'artifact_tool', {
    id: 'board-1',
    tool: 'connector_read',
    arguments: { connector: 'linear', tool: 'list_issues', arguments: { team: 'ENG' } },
  });
  expect(answer(heard, 2)?.result).toEqual({
    content: [{ type: 'text', text: '[{"id":"ENG-1","title":"Checkout times out"}]' }],
  });
  await request(frame, 3, 'tools/call', { name: 'connectors', arguments: {} });
  await settle();
  expect(answer(heard, 3)?.result).toMatchObject({
    structuredContent: { connectors: [{ connector: 'linear' }] },
  });
  const toggle = toolbar.querySelector<HTMLButtonElement>('[data-permission="connectors"]')!;
  expect(toggle.getAttribute('aria-label')).toBe('Connector reads allowed');
  expect(toolbar.querySelector('[data-permission="model"]')).toBeNull();
  expect(
    pagePermission('model', { threadId: 'thread-1', host: null, path: briefPagePath('board-1') }),
  ).toBeUndefined();

  await act(async () => toggle.click());
  await request(frame, 4, 'tools/call', { name: 'connectors', arguments: {} });
  expect(answer(heard, 4)?.error).toEqual({
    code: -32000,
    message: 'The user blocked this artifact from reading connectors',
  });
});

it('asks no model for a workspace file’s page', async () => {
  const { frame, heard } = await mount();
  await request(frame, 1, 'ui/initialize', {
    appInfo: { name: 'Page', version: '1' },
    appCapabilities: {},
    protocolVersion: MCP_APPS_PROTOCOL,
  });
  expect(answer(heard, 1)?.result).not.toMatchObject({ hostCapabilities: { sampling: {} } });
  await request(frame, 2, 'sampling/createMessage', { messages: [text('Hi')] });
  expect(answer(heard, 2)?.error).toMatchObject({ code: -32000 });
  expect(container.querySelector('[aria-label="Model access"]')).toBeNull();
});

it('reads a page’s question as text messages only', () => {
  expect(
    questionFromRpc({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'a' },
            { type: 'text', text: 'b' },
          ],
        },
      ],
      systemPrompt: '  ',
      maxTokens: 9,
      temperature: 0.2,
    }),
  ).toEqual({ messages: [{ role: 'user', text: 'a\nb' }] });
  expect(questionFromRpc({})).toBe('sampling/createMessage needs messages');
  expect(questionFromRpc({ messages: [] })).toBe('A question has 1 to 50 messages');
  expect(
    questionFromRpc({ messages: [{ role: 'user', content: { type: 'image', data: 'x' } }] }),
  ).toBe('River Pilot passes only text to the model');
  expect(questionFromRpc({ messages: [text('a')], tools: [{ name: 'x' }] })).toBe(
    'River Pilot asks the model for a page without tools',
  );
  expect(
    questionFromRpc({ messages: [{ role: 'assistant', content: { type: 'text', text: 'a' } }] }),
  ).toBe('A question ends with a user message');
  expect(
    questionFromRpc({ messages: [{ role: 'system', content: { type: 'text', text: 'a' } }] }),
  ).toBe('A message’s role is user or assistant');
  expect(questionFromRpc({ messages: [text('x'.repeat(64 * 1024 + 1))] })).toBe(
    'A question’s messages hold at most 64 KiB of text',
  );
  expect(samplingResult({ text: 'cut', model: 'm', truncated: true }).stopReason).toBe('maxTokens');
});

it('offers no tools to a workspace file’s page', async () => {
  const { frame, heard } = await mount();
  await request(frame, 1, 'tools/list');
  expect(answer(heard, 1)?.result).toEqual({ tools: [] });
  await request(frame, 2, 'tools/call', { name: 'read_data', arguments: {} });
  expect(answer(heard, 2)?.error).toMatchObject({ code: -32602 });
  expect(vi.mocked(workflow).mock.calls.map(([, operation]) => operation)).not.toContain(
    'artifact_data',
  );
});

it('saves a page’s files through the save dialog, only while the page is used', async () => {
  const { frame, session, heard } = await mount({ pageReplies: false });
  const csv = {
    type: 'resource',
    resource: {
      uri: 'file:///exports/votes.csv',
      mimeType: 'text/csv',
      text: 'name,place\nana,Thai',
    },
  };
  await request(frame, 1, 'ui/download-file', { contents: [csv] });
  expect(answer(heard, 1)?.error).toMatchObject({ code: -32000 });

  frame.focus();
  await gesture(session);
  saveAnswers = ['/Users/me/Downloads/votes.csv'];
  await request(frame, 2, 'ui/download-file', { contents: [csv] });
  await settle();
  const saves = vi.mocked(invoke).mock.calls.filter(([command]) => command === 'save_file');
  expect(saves).toHaveLength(1);
  expect(new TextDecoder().decode(saves[0][1] as Uint8Array)).toBe('name,place\nana,Thai');
  expect(answer(heard, 2)).toEqual({ jsonrpc: '2.0', id: 2, result: {} });

  // Cancelled: the page hears so, and after two cancels it may not ask again.
  await request(frame, 3, 'ui/download-file', { contents: [csv] });
  await settle();
  expect(answer(heard, 3)?.result).toEqual({ isError: true });
  await request(frame, 4, 'ui/download-file', { contents: [csv] });
  await settle();
  await request(frame, 5, 'ui/download-file', { contents: [csv] });
  expect(answer(heard, 5)?.error).toMatchObject({
    code: -32000,
    message: 'The user cancelled this page’s saves',
  });
  expect(vi.mocked(invoke).mock.calls.filter(([command]) => command === 'save_file')).toHaveLength(
    3,
  );
});

it('reads a page’s text aloud with the computer’s voice, only while the page is used', async () => {
  const spoken: {
    text: string;
    onend?: () => void;
    onerror?: (event: { error: string }) => void;
  }[] = [];
  const synth = {
    paused: false,
    getVoices: () => [{ name: 'Voice' }],
    speak: (utterance: (typeof spoken)[number]) => void spoken.push(utterance),
    cancel: () => {
      for (const utterance of spoken.splice(0)) utterance.onerror?.({ error: 'canceled' });
    },
    resume: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
  Object.assign(globalThis, {
    SpeechSynthesisUtterance: class {
      lang = '';
      rate = 1;
      constructor(readonly text: string) {}
    },
  });
  try {
    const { frame, heard } = await mount({ brief: 'cards-1' });
    await request(frame, 1, 'tools/list');
    expect(
      (answer(heard, 1)?.result as { tools: { name: string }[] }).tools.map(({ name }) => name),
    ).toContain('speak');

    await request(frame, 2, 'tools/call', { name: 'speak', arguments: { text: 'Hola' } });
    expect(answer(heard, 2)?.result).toEqual({
      content: [{ type: 'text', text: 'A page speaks only while you use it' }],
      isError: true,
    });
    expect(spoken).toHaveLength(0);

    frame.focus();
    await request(frame, 3, 'tools/call', {
      name: 'speak',
      arguments: { text: 'Hola', language: 'es' },
    });
    expect(spoken.map(({ text }) => text)).toEqual(['Hola']);
    // The answer waits until the words are said.
    expect(answer(heard, 3)).toBeUndefined();
    await act(async () => spoken.shift()!.onend!());
    expect(answer(heard, 3)?.result).toMatchObject({ structuredContent: { result: 'completed' } });

    await request(frame, 4, 'tools/call', { name: 'speak', arguments: { text: 'Adiós' } });
    await request(frame, 5, 'tools/call', { name: 'stop_speaking', arguments: {} });
    await settle();
    expect(answer(heard, 4)?.result).toMatchObject({ structuredContent: { result: 'stopped' } });
    expect(answer(heard, 5)?.result).toMatchObject({ structuredContent: { stopped: true } });
    // Nothing reached the host: the window speaks itself.
    expect(workflow).not.toHaveBeenCalled();
  } finally {
    delete (window as { speechSynthesis?: unknown }).speechSynthesis;
  }
});

it('reads the files a download offers, and names them safely', () => {
  expect(
    downloadsFromRpc({
      contents: [
        {
          type: 'resource',
          resource: { uri: 'chart.png', mimeType: 'image/png', blob: 'iVBORw==' },
        },
      ],
    }),
  ).toEqual([{ name: 'chart.png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) }]);
  expect(downloadsFromRpc({ contents: [{ type: 'resource_link', uri: 'https://x/y.csv' }] })).toBe(
    'River Pilot saves only files the page includes, not links to fetch',
  );
  expect(typeof downloadsFromRpc({ contents: [] })).toBe('string');
  expect(
    typeof downloadsFromRpc({
      contents: [{ type: 'resource', resource: { uri: 'a', blob: '%%' } }],
    }),
  ).toBe('string');
  expect(downloadName('file:///tmp/My%20Report.csv?x=1')).toBe('My Report.csv');
  expect(downloadName('../../.ssh/id_rsa')).toBe('id_rsa');
  expect(downloadName('ui://app/', 'application/json')).toBe('download.json');
  expect(downloadName('a<b>:c|d?.txt')).toBe('a-b-c-d');
});
