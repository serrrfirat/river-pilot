// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderConfig } from '../src/types';
import { callStore, endCall, setMuted, startCall, type CallDeps } from '../src/next/voice/call';
import {
  isUserOverVoice,
  partsPeer,
  recent,
  type HeardEvents,
  type TalkAnswer,
  type Turn,
} from '../src/next/voice/parts';
import { resample, TurnDetector, TURN_SILENCE_MS, wav } from '../src/next/voice/partsBrowser';
import {
  audioProviders,
  DEFAULT_VOICE,
  partModel,
  readVoice,
  wayOf,
} from '../src/next/voice/settings';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const provider = (
  id: string,
  preset: string,
  patch: Partial<ProviderConfig> = {},
): ProviderConfig => ({
  id,
  preset,
  api: 'chat',
  baseUrl: 'https://example.com/v1',
  credential: 'token',
  ...patch,
});

describe('voice settings', () => {
  it('reads what was saved, and anything else as the default', () => {
    expect(readVoice(null)).toBe(DEFAULT_VOICE);
    expect(readVoice('{not json')).toBe(DEFAULT_VOICE);
    expect(
      readVoice(
        JSON.stringify({
          way: 'parts',
          talk: 'near/glm',
          listen: { provider: 'groq', model: 7 },
          speak: { provider: '', model: '', voice: 'Ava' },
        }),
      ),
    ).toEqual({
      way: 'parts',
      realtime: { provider: '', model: '' },
      listen: { provider: 'groq', model: '' },
      talk: 'near/glm',
      speak: { provider: '', model: '', voice: 'Ava' },
    });
  });

  it('calls with one voice model when there is an account for it, unless told otherwise', () => {
    const near = provider('near', 'nearai');
    const openai = provider('openai', 'openai', { api: 'responses' });
    expect(wayOf(DEFAULT_VOICE, [near])).toBe('parts');
    expect(wayOf(DEFAULT_VOICE, [near, openai])).toBe('one');
    expect(wayOf({ ...DEFAULT_VOICE, way: 'parts' }, [openai])).toBe('parts');
    const chatgpt = provider('chatgpt', 'chatgpt', { credential: 'session:chatgpt' });
    expect(wayOf(DEFAULT_VOICE, [chatgpt])).toBe('one');
    expect(wayOf(DEFAULT_VOICE, [provider('openai', 'openai', { credential: 'none' })])).toBe(
      'parts',
    );
  });

  it('offers listening and speaking only where an audio API is', () => {
    const providers = [
      provider('openrouter', 'openrouter'),
      provider('groq', 'groq'),
      provider('ollama', 'ollama'),
      provider('mine', 'custom', { credential: 'none' }),
      provider('cc', 'claude-code', { api: 'claude-code' }),
      provider('gpt', 'openai', { credential: 'session:chatgpt' }),
    ];
    expect(audioProviders(providers, 'listen').map((entry) => entry.id)).toEqual([
      'openrouter',
      'groq',
      'mine',
    ]);
    expect(audioProviders(providers, 'speak').map((entry) => entry.id)).toEqual([
      'openrouter',
      'mine',
    ]);
    expect(partModel({ provider: 'groq', model: '' }, providers, 'listen')).toBe(
      'groq/whisper-large-v3-turbo',
    );
    expect(partModel({ provider: 'mine', model: 'kokoro' }, providers, 'speak')).toBe(
      'mine/kokoro',
    );
    expect(partModel({ provider: 'mine', model: '' }, providers, 'speak')).toBe('');
    expect(partModel({ provider: '', model: '' }, providers, 'speak')).toBe('');
  });
});

describe('a call built from parts', () => {
  let messages: Record<string, unknown>[];
  let heard: HeardEvents;
  let asked: Turn[][];
  let answers: ((answer: TalkAnswer) => void)[];
  let said: string[];
  let finishSaying: (() => void) | undefined;
  let stopped: number;
  let dropped: unknown[];
  let peer: ReturnType<typeof partsPeer>;

  beforeEach(() => {
    messages = [];
    asked = [];
    answers = [];
    said = [];
    stopped = 0;
    dropped = [];
    peer = partsPeer(
      {
        message: (data) => messages.push(JSON.parse(data) as Record<string, unknown>),
        dropped: (failure) => dropped.push(failure),
        audio: () => {},
      },
      {
        listener: (events) => {
          heard = events;
          return { start: () => {}, setMuted: () => {}, stop: () => {} };
        },
        speaker: () => ({
          say: (text) => {
            said.push(text);
            return new Promise<void>((done) => (finishSaying = done));
          },
          stop: () => {
            stopped++;
            finishSaying?.();
          },
        }),
        talk: (turns) => {
          asked.push([...turns]);
          return new Promise((resolve) => answers.push(resolve));
        },
      },
    );
  });

  const types = () => messages.map((message) => message.type);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('opens at once, hands the user’s turn to the talking model, and says its answer', async () => {
    await peer.answer('');
    expect(types()).toEqual(['session.created']);
    heard.started();
    heard.partial('Why are the tests');
    heard.final('Why are the tests slow?');
    expect(asked).toEqual([[{ role: 'user', text: 'Why are the tests slow?' }]]);
    expect(messages).toContainEqual({
      type: 'conversation.item.input_audio_transcription.completed',
      transcript: 'Why are the tests slow?',
    });
    answers[0]?.({
      text: '',
      calls: [{ id: 'c1', name: 'ask_chief', arguments: '{"request":"Why are the tests slow?"}' }],
    });
    await settle();
    expect(messages).toContainEqual({
      type: 'response.output_item.done',
      item: {
        type: 'function_call',
        call_id: 'c1',
        name: 'ask_chief',
        arguments: '{"request":"Why are the tests slow?"}',
      },
    });
    // The call answers the handoff, and asks for a reply, as on the Realtime API.
    peer.send({
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: 'c1', output: 'The Chief has your words.' },
    });
    peer.send({ type: 'response.create' });
    expect(asked[1]?.slice(-2)).toEqual([
      {
        role: 'call',
        id: 'c1',
        name: 'ask_chief',
        arguments: '{"request":"Why are the tests slow?"}',
      },
      { role: 'result', id: 'c1', output: 'The Chief has your words.' },
    ]);
    answers[1]?.({ text: 'On it.', calls: [] });
    await settle();
    expect(said).toEqual(['On it.']);
    expect(types()).toContain('response.output_audio_transcript.delta');
    finishSaying?.();
    await settle();
    expect(types().slice(-2)).toEqual(['response.output_audio_transcript.done', 'response.done']);
  });

  it('takes the Chief’s notes as the user’s messages, as the realtime voice does', async () => {
    await peer.answer('');
    peer.send({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '[CHIEF] Done.' }],
      },
    });
    peer.send({ type: 'response.create' });
    expect(asked[0]).toEqual([{ role: 'user', text: '[CHIEF] Done.' }]);
  });

  it('ignores its own voice in the microphone, and stops talking when the user does', async () => {
    await peer.answer('');
    heard.final('Status?');
    answers[0]?.({ text: 'The worker is timing every spec right now.', calls: [] });
    await settle();
    heard.started();
    heard.partial('timing every spec');
    expect(stopped).toBe(0);
    heard.partial('wait, stop that please');
    expect(stopped).toBe(1);
    expect(types()).toContain('input_audio_buffer.speech_started');
    expect(messages).toContainEqual({ type: 'river.heard', text: 'wait, stop that please' });
  });

  it('drops an answer the user talked over before it arrived', async () => {
    await peer.answer('');
    heard.final('Start the release');
    heard.started();
    heard.final('Actually, wait until Monday');
    expect(asked).toHaveLength(2);
    answers[0]?.({ text: 'Starting the release.', calls: [] });
    await settle();
    expect(said).toEqual([]);
    answers[1]?.({ text: 'Okay, Monday.', calls: [] });
    await settle();
    expect(said).toEqual(['Okay, Monday.']);
  });

  it('holds a reply the Chief asks for while the user is talking', async () => {
    await peer.answer('');
    heard.started();
    peer.send({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '[CHIEF] Found it.' }],
      },
    });
    peer.send({ type: 'response.create' });
    expect(asked).toHaveLength(0);
    heard.final('and the logs too');
    expect(asked).toHaveLength(1);
    expect(asked[0]?.map((turn) => turn.role)).toEqual(['user', 'user']);
  });

  it('reports a refused microphone so the call can say so', async () => {
    await peer.answer('');
    heard.failed('microphone');
    expect(dropped).toEqual(['microphone']);
  });

  it('keeps the latest turns, starting at one of the user’s', () => {
    const turns: Turn[] = [
      { role: 'user', text: 'a' },
      { role: 'call', id: '1', name: 'ask_chief', arguments: '{}' },
      { role: 'result', id: '1', output: 'ok' },
      { role: 'user', text: 'b' },
      { role: 'assistant', text: 'c' },
    ];
    expect(recent(turns, 4)).toEqual(turns.slice(3));
    expect(recent(turns, 10)).toEqual(turns);
  });

  it('tells the user from the echo of what the voice says', () => {
    expect(isUserOverVoice('timing every spec', 'The worker is timing every spec.')).toBe(false);
    expect(isUserOverVoice('stop', 'The worker is timing every spec.')).toBe(false);
    expect(isUserOverVoice('no wait, cancel it', 'The worker is timing every spec.')).toBe(true);
  });
});

describe('listening through a provider', () => {
  it('writes a 16 kHz mono WAV', () => {
    const file = wav(new Float32Array([0, 1, -1]));
    const view = new DataView(file.buffer);
    expect(String.fromCharCode(...file.slice(0, 4))).toBe('RIFF');
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint32(40, true)).toBe(6);
    expect(view.getInt16(46, true)).toBe(0x7fff);
    expect(view.getInt16(48, true)).toBe(-0x8000);
    expect(resample(new Float32Array(48000), 48000)).toHaveLength(16000);
  });

  it('finds where a turn starts and ends from the level', () => {
    const detector = new TurnDetector();
    const ms = 20;
    for (let at = 0; at < 1000; at += ms) expect(detector.push(0.002, ms)).toBeNull();
    let started = false;
    for (let at = 0; at < 300; at += ms) started ||= detector.push(0.1, ms) === 'start';
    expect(started).toBe(true);
    let ended = false;
    for (let at = 0; at < TURN_SILENCE_MS + 40; at += ms)
      ended ||= detector.push(0.002, ms) === 'end';
    expect(ended).toBe(true);
    // A click is no turn.
    expect(detector.push(0.2, ms)).toBeNull();
    expect(detector.push(0.002, ms)).toBeNull();
  });
});

describe('a call built from parts, held by the call', () => {
  let heard: HeardEvents;
  let told: string[];
  let deps: CallDeps;
  let talks: number;

  beforeEach(() => {
    vi.useFakeTimers();
    told = [];
    talks = 0;
    deps = {
      microphone: async () => ({ getTracks: () => [] }) as unknown as MediaStream,
      peer: (_microphone, events) =>
        partsPeer(events, {
          listener: (events) => {
            heard = events;
            return { start: () => {}, setMuted: vi.fn(), stop: () => {} };
          },
          speaker: () => ({ say: async () => {}, stop: () => {} }),
          talk: async () =>
            ++talks === 1
              ? {
                  text: '',
                  calls: [{ id: 'c1', name: 'ask_chief', arguments: '{"request":"Ship it"}' }],
                }
              : { text: 'On it.', calls: [] },
        }),
      open: async () => ({ sdp: '', wire: 'realtime', via: 'glm-5.3 · NEAR AI' }),
      tell: async (_thread, words) => void told.push(words),
      items: () => [],
      subscribeItems: () => () => {},
      working: () => false,
      play: vi.fn(),
    };
  });
  afterEach(() => {
    endCall();
    vi.useRealTimers();
  });

  it('goes live, shows the words as they come, and hands them to the Chief', async () => {
    startCall('chief', deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(callStore.get()).toMatchObject({ phase: 'live', via: 'glm-5.3 · NEAR AI' });
    heard.started();
    heard.partial('Ship');
    heard.partial('Ship it');
    expect(callStore.get()).toMatchObject({ heard: 'Ship it', last: 'user' });
    heard.final('Ship it');
    await vi.advanceTimersByTimeAsync(0);
    expect(told).toEqual(['Ship it']);
    await vi.advanceTimersByTimeAsync(0);
    expect(callStore.get()).toMatchObject({ said: 'On it.', last: 'chief' });
    setMuted(true);
    expect(callStore.get()?.muted).toBe(true);
  });
});

describe('a realtime call over the host’s relay', () => {
  it('sends 16-bit PCM and plays it back as it was', async () => {
    const { pcm16, samplesOf } = await import('../src/next/voice/socket');
    const { base64 } = await import('../src/next/voice/partsBrowser');
    const samples = new Float32Array([0, 0.5, -0.5, 1, -1]);
    const back = samplesOf(base64(pcm16(samples)));
    expect(back).toHaveLength(5);
    back.forEach((value, index) => expect(value).toBeCloseTo(samples[index] ?? 0, 3));
  });

  it('relays every realtime provider but ChatGPT and OpenAI, which call over WebRTC', async () => {
    const { holdsRealtime, relayed } = await import('../src/next/voice/settings');
    const openrouter = provider('openrouter', 'openrouter');
    const xai = provider('xai', 'xai');
    const mine = provider('mine', 'custom', { credential: 'none' });
    const openai = provider('openai', 'openai');
    const near = provider('near', 'nearai');
    expect([openrouter, xai, mine, openai, near].map(holdsRealtime)).toEqual([
      true,
      true,
      true,
      true,
      false,
    ]);
    expect([openrouter, xai, mine, openai].map(relayed)).toEqual([true, true, true, false]);
    expect(holdsRealtime(provider('xai', 'xai', { credential: 'none' }))).toBe(false);
  });
});
