import type { PeerEvents, Peer } from './call';
import { ASK_TOOL, SILENCE_TOOL } from './wire';

/*
 * A call built from parts, for any model from any provider, a local one too: Listen writes down
 * what the user says (on this computer, or through a provider), Talk answers with any chat model
 * (core's `voice_talk`, which has the realtime voice's two tools), and Speak reads the answer out
 * (this computer's voices, or a provider's).
 *
 * It stands in for the realtime connection: it reads the messages the call sends a Realtime API
 * model (`conversation.item.create`, `response.create`) and answers with that API's events, so
 * the call itself (`call.ts`) holds it like any other.
 */

/** One entry of the call so far, as core's `voice_talk` reads it. */
export type Turn =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string }
  | { role: 'call'; id: string; name: string; arguments: string }
  | { role: 'result'; id: string; output: string };

export interface TalkAnswer {
  text: string;
  calls: { id: string; name: string; arguments: string }[];
}

/** What a listener reports. */
export interface HeardEvents {
  /** The user started talking. */
  started(): void;
  /** What the user has said so far in this turn, whole. */
  partial(text: string): void;
  /** The user's turn, written down. */
  final(text: string): void;
  /** Listening stopped for good: `microphone` when it was refused. */
  failed(reason: 'microphone' | 'other', error?: unknown): void;
}

export interface Listener {
  start(): void;
  /** Muted listening hears nothing until unmuted. */
  setMuted(muted: boolean): void;
  stop(): void;
}

export interface Speaker {
  /** Says `text`; resolves when it has been said, or stopped. */
  say(text: string): Promise<void>;
  stop(): void;
}

/** What a call built from parts needs, so tests can stand in for each part. */
export interface PartsDeps {
  listener(events: HeardEvents): Listener;
  speaker(): Speaker;
  talk(turns: readonly Turn[]): Promise<TalkAnswer>;
  /** The Chief's voice is speaking now, for the call bar's levels. */
  speaking?(on: boolean): void;
}

/** Most entries of the call the talking model reads; older ones fall away. */
export const MAX_TURNS = 80;

type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** The call so far, cut to its last `MAX_TURNS`, never starting inside a tool call's pair. */
export function recent(turns: readonly Turn[], max = MAX_TURNS): Turn[] {
  let start = Math.max(0, turns.length - max);
  while (start < turns.length && turns[start]?.role !== 'user') start++;
  return turns.slice(start);
}

const words = (line: string) =>
  line
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);

/**
 * Whether `heard`, picked up while the voice was saying `saying`, is the user talking rather than
 * the speakers' echo: two words or more, most of them not in what is being said.
 */
export function isUserOverVoice(heard: string, saying: string): boolean {
  const said = new Set(words(saying));
  const new_ = words(heard);
  if (new_.length < 2) return false;
  const echoed = new_.filter((word) => said.has(word)).length;
  return echoed / new_.length < 0.5;
}

/** A call's connection made of parts, held like a realtime peer. */
export function partsPeer(events: PeerEvents, deps: PartsDeps): Peer {
  const emit = (message: Json) => events.message(JSON.stringify(message));
  let turns: Turn[] = [];
  let closed = false;
  /** Counts replies, so a reply the user talked over is dropped when it arrives. */
  let generation = 0;
  let replying = false;
  let replyWanted = false;
  /** What the voice is saying, while it says it. */
  let saying = '';
  let speaker: Speaker | null = null;
  let listener: Listener | null = null;
  let heardStarted = false;
  /** A reply asked for while the user was talking. */
  let heldReply = false;

  const setSpeaking = (on: boolean) => deps.speaking?.(on);

  const interrupt = () => {
    if (!replying && !saying) return;
    generation++;
    speaker?.stop();
    saying = '';
    setSpeaking(false);
    emit({ type: 'input_audio_buffer.speech_started' });
    if (replying) {
      replying = false;
      emit({ type: 'response.done' });
    }
  };

  const heard: HeardEvents = {
    started() {
      heardStarted = true;
      if (!saying) interrupt();
    },
    partial(line) {
      if (closed) return;
      if (saying && !isUserOverVoice(line, saying)) return;
      if (saying || replying) interrupt();
      emit({ type: 'river.heard', text: line });
    },
    final(line) {
      if (closed) return;
      const said = line.trim();
      heardStarted = false;
      const held = heldReply;
      heldReply = false;
      if (!said) {
        if (held) reply();
        return;
      }
      // Words picked up while the voice spoke, that are only its echo, are no turn.
      if (saying && !isUserOverVoice(said, saying)) return;
      if (saying || replying) interrupt();
      turns.push({ role: 'user', text: said });
      emit({ type: 'conversation.item.input_audio_transcription.completed', transcript: said });
      reply();
    },
    failed(reason, error) {
      if (closed) return;
      emit({
        type: 'error',
        error: {
          message:
            reason === 'microphone'
              ? 'listening was refused'
              : `listening stopped: ${error instanceof Error ? error.message : String(error ?? '')}`,
        },
      });
      events.dropped(reason === 'microphone' ? 'microphone' : 'listening');
    },
  };

  /** Asks the talking model for the next turn, now or once the one under way ends. */
  const reply = () => {
    if (replying) {
      replyWanted = true;
      return;
    }
    void respond();
  };

  const respond = async () => {
    const mine = ++generation;
    replying = true;
    emit({ type: 'response.created' });
    let answer: TalkAnswer;
    try {
      answer = await deps.talk(recent(turns));
    } catch (error) {
      if (mine !== generation || closed) return;
      replying = false;
      emit({
        type: 'error',
        error: { message: error instanceof Error ? error.message : String(error) },
      });
      emit({ type: 'response.done' });
      return;
    }
    if (mine !== generation || closed) return;
    const said = answer.text.trim();
    if (said) {
      turns.push({ role: 'assistant', text: said });
      saying = said;
      setSpeaking(true);
      emit({ type: 'response.output_audio_transcript.delta', delta: said });
    }
    for (const call of answer.calls) {
      turns.push({ role: 'call', id: call.id, name: call.name, arguments: call.arguments });
      emit({
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          call_id: call.id,
          name: call.name,
          arguments: call.arguments,
        },
      });
    }
    if (said) {
      await speaker?.say(said);
      if (mine !== generation || closed) return;
      saying = '';
      setSpeaking(false);
      emit({ type: 'response.output_audio_transcript.done', transcript: said });
    }
    replying = false;
    emit({ type: 'response.done' });
    if (replyWanted) {
      replyWanted = false;
      reply();
    }
  };

  /** A message the call sends the model, as on the Realtime API. */
  const read = (message: Json) => {
    switch (text(message.type)) {
      case 'conversation.item.create': {
        const item = object(message.item);
        if (item.type === 'function_call_output') {
          const id = text(item.call_id);
          // A result for a call the model never made would only confuse it.
          if (turns.some((turn) => turn.role === 'call' && turn.id === id))
            turns.push({ role: 'result', id, output: text(item.output) });
        } else if (item.type === 'message') {
          const content = Array.isArray(item.content) ? item.content.map(object) : [];
          const line = content.map((part) => text(part.text)).join('');
          if (line.trim()) turns.push({ role: 'user', text: line });
        }
        return;
      }
      case 'response.create':
        // The model is asked to answer a [CHIEF] note or a handoff's result. While the user is
        // talking it waits: the reply to their turn answers those too.
        if (heardStarted) heldReply = true;
        else reply();
        return;
      default:
        return;
    }
  };

  return {
    offer: () => Promise.resolve(''),
    answer() {
      if (closed) return Promise.resolve();
      speaker = deps.speaker();
      listener = deps.listener(heard);
      listener.start();
      emit({ type: 'session.created' });
      return Promise.resolve();
    },
    send: (message) => {
      if (!closed) read(object(message));
    },
    close() {
      closed = true;
      generation++;
      listener?.stop();
      speaker?.stop();
      setSpeaking(false);
      turns = [];
    },
    setMuted(muted: boolean) {
      listener?.setMuted(muted);
    },
  };
}

/** The tools' names, for tests that answer as the talking model would. */
export const TOOLS = { ask: ASK_TOOL, silence: SILENCE_TOOL } as const;
