// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Item } from '../src/types';
import {
  callStore,
  endCall,
  failureOf,
  setMuted,
  SETTLE_MS,
  startCall,
  type CallDeps,
  type PeerEvents,
} from '../src/next/voice/call';
import { chiefNews } from '../src/next/voice/news';
import { chiefNote, clip, handedOver, readEvent, MAX_NOTE } from '../src/next/voice/wire';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const json = (value: object) => JSON.stringify(value);
const item = (id: string, patch: Partial<Item> = {}): Item => ({
  id,
  threadId: 'chief',
  kind: 'assistant',
  text: `text ${id}`,
  state: 'complete',
  ...patch,
});

describe('the wire', () => {
  it('reads a ChatGPT call: delegations, words both ways, readiness', () => {
    expect(readEvent('live', json({ type: 'session.started' }))).toEqual([{ type: 'ready' }]);
    expect(
      readEvent(
        'live',
        json({
          type: 'delegation.created',
          item: {
            type: 'delegation',
            target: 'client',
            id: 'd1',
            content: [
              { type: 'input_text', text: 'Fix the ' },
              { type: 'input_text', text: 'tests' },
            ],
          },
        }),
      ),
    ).toEqual([{ type: 'handoff', id: 'd1', request: 'Fix the tests' }]);
    expect(
      readEvent(
        'live',
        json({
          type: 'delegation.created',
          item: { type: 'delegation', target: 'server', id: 'x' },
        }),
      ),
    ).toEqual([]);
    expect(
      readEvent('live', json({ type: 'turn.done', turn: { role: 'user', transcript: 'hi' } })),
    ).toEqual([{ type: 'heard', text: 'hi', final: true }]);
    expect(
      readEvent('live', json({ type: 'output_transcript.added', item: { text: 'On' } })),
    ).toEqual([{ type: 'said', text: 'On', final: false }]);
  });

  it('reads a Realtime API call: the ask and silence tools, replies, barge-in', () => {
    const call = (name: string, args: string) =>
      readEvent(
        'realtime',
        json({
          type: 'response.output_item.done',
          item: { type: 'function_call', name, call_id: 'c1', arguments: args },
        }),
      );
    expect(call('ask_chief', json({ request: 'Ship it' }))).toEqual([
      { type: 'handoff', id: 'c1', request: 'Ship it' },
    ]);
    expect(call('ask_chief', 'not json')).toEqual([
      { type: 'handoff', id: 'c1', request: 'not json' },
    ]);
    expect(call('remain_silent', '{}')).toEqual([{ type: 'silence', id: 'c1' }]);
    expect(call('other', '{}')).toEqual([]);
    expect(readEvent('realtime', json({ type: 'input_audio_buffer.speech_started' }))).toEqual([
      { type: 'interrupted' },
    ]);
    expect(readEvent('realtime', json({ type: 'response.done' }))).toEqual([
      { type: 'responding', on: false },
    ]);
    expect(readEvent('realtime', json({ type: 'error', error: { message: 'boom' } }))).toEqual([
      { type: 'error', message: 'boom' },
    ]);
    expect(readEvent('realtime', '{oops')).toEqual([]);
  });

  it('tells the Chief’s news on the channel each wire listens on', () => {
    expect(chiefNote('live', 'Done', { handoff: 'd1', speak: true })).toEqual([
      {
        type: 'delegation.context.append',
        delegation_item_id: 'd1',
        channel: 'speakable',
        content: [{ type: 'input_text', text: '[CHIEF] Done' }],
      },
    ]);
    expect(chiefNote('live', 'Reading', { speak: false })[0]).toMatchObject({
      type: 'session.context.append',
      channel: 'commentary',
    });
    expect(chiefNote('realtime', 'Done', { speak: true })[0]).toMatchObject({
      type: 'conversation.item.create',
      item: { role: 'user', content: [{ text: '[CHIEF] Done' }] },
    });
    expect(handedOver('live', 'd1')).toEqual([]);
    expect(handedOver('realtime', 'c1')[0]).toMatchObject({
      item: { type: 'function_call_output', call_id: 'c1' },
    });
    expect(clip('x'.repeat(MAX_NOTE + 50)).length).toBeLessThan(MAX_NOTE + 40);
  });
});

describe('the Chief’s news', () => {
  it('tells finished answers and what waits on the user, once, and nothing from before', () => {
    const seen = new Set(['old']);
    const items = [
      item('old'),
      item('writing', { state: 'running' }),
      item('to-worker', { to: 'worker' }),
      item('answer'),
      item('ask', { kind: 'approval', state: 'pending', text: 'Run pnpm test?' }),
      item('tool', { kind: 'tool' }),
    ];
    expect(chiefNews(items, seen).map((news) => [news.id, news.kind])).toEqual([
      ['answer', 'answer'],
      ['ask', 'needs'],
    ]);
    expect(chiefNews(items, seen)).toEqual([]);
    items[1] = item('writing');
    expect(chiefNews(items, seen).map((news) => news.id)).toEqual(['writing']);
  });
});

describe('a call', () => {
  let sent: object[];
  let events: PeerEvents | undefined;
  let items: Item[];
  let itemListener: (() => void) | undefined;
  let told: string[];
  let working: boolean;
  let track: { enabled: boolean; stop: ReturnType<typeof vi.fn> };
  let opened: (value: { sdp: string; wire: 'live' | 'realtime'; via: string }) => void;
  let deps: CallDeps;

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    events = undefined;
    items = [item('before')];
    told = [];
    working = true;
    track = { enabled: true, stop: vi.fn() };
    deps = {
      microphone: async () => ({ getTracks: () => [track] }) as unknown as MediaStream,
      peer: (_microphone, peerEvents) => {
        events = peerEvents;
        return {
          offer: async () => 'v=0 offer',
          answer: async () => {},
          send: (message) => sent.push(message),
          close: vi.fn(),
        };
      },
      open: () => new Promise((resolve) => (opened = resolve)),
      tell: async (_thread, words) => void told.push(words),
      items: () => items,
      subscribeItems: (_thread, listener) => {
        itemListener = listener;
        return () => (itemListener = undefined);
      },
      working: () => working,
      play: vi.fn(),
    };
  });
  afterEach(() => {
    endCall();
    vi.useRealTimers();
  });

  const connect = async (wire: 'live' | 'realtime' = 'realtime') => {
    startCall('chief', deps);
    await vi.advanceTimersByTimeAsync(0);
    opened({ sdp: 'v=0 answer', wire, via: 'OpenAI' });
    await vi.advanceTimersByTimeAsync(0);
  };

  it('shows as calling on the same frame, before the microphone or OpenAI answer', () => {
    startCall('chief', deps);
    expect(callStore.get()).toMatchObject({ threadId: 'chief', phase: 'connecting' });
  });

  it('hands the user’s words to the Chief and lets the voice say it is on it', async () => {
    await connect();
    events!.message(json({ type: 'session.created' }));
    expect(callStore.get()).toMatchObject({ phase: 'live', via: 'OpenAI' });
    events!.message(
      json({
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          name: 'ask_chief',
          call_id: 'c1',
          arguments: json({ request: 'Fix CI' }),
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(told).toEqual(['Fix CI']);
    expect(sent).toEqual([
      expect.objectContaining({
        item: expect.objectContaining({ type: 'function_call_output', call_id: 'c1' }),
      }),
      { type: 'response.create' },
    ]);
  });

  it('tells the Chief’s answers, waiting for a reply under way to end first', async () => {
    await connect();
    events!.message(json({ type: 'response.created' }));
    items = [...items, item('progress')];
    itemListener!();
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(sent).toEqual([expect.objectContaining({ type: 'conversation.item.create' })]);
    events!.message(json({ type: 'response.done' }));
    expect(sent.at(-1)).toEqual({ type: 'response.create' });
  });

  it('says on the live wire what waits on the user, out loud', async () => {
    await connect('live');
    events!.message(
      json({
        type: 'delegation.created',
        item: {
          type: 'delegation',
          target: 'client',
          id: 'd1',
          content: [{ type: 'input_text', text: 'Go' }],
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([]);
    items = [...items, item('ok', { kind: 'approval', state: 'pending', text: 'Merge?' })];
    itemListener!();
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(sent).toEqual([
      expect.objectContaining({
        type: 'delegation.context.append',
        delegation_item_id: 'd1',
        channel: 'speakable',
      }),
    ]);
  });

  it('mutes the microphone, and ending stops it and lets go of the transcript', async () => {
    await connect();
    setMuted(true);
    expect(track.enabled).toBe(false);
    expect(callStore.get()?.muted).toBe(true);
    endCall();
    expect(track.stop).toHaveBeenCalled();
    expect(itemListener).toBeUndefined();
    expect(callStore.get()).toBeNull();
  });

  it('fails as the microphone when River Pilot may not use it', async () => {
    deps.microphone = () =>
      Promise.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    startCall('chief', deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(callStore.get()).toMatchObject({ phase: 'failed', failure: 'microphone' });
    expect(failureOf(new Error('Voice calls need a ChatGPT sign-in or an OpenAI API key.'))).toBe(
      'account',
    );
    expect(failureOf(new Error('timed out'))).toBe('connection');
  });
});
