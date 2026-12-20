/*
 * What passes between the window and the voice model on a call's data channel, for the two ways a
 * call opens (core's `voice_call.rs`):
 *
 * - `live`, a ChatGPT sign-in: the call Codex holds. The model hands work over as a delegation
 *   (`delegation.created`), and the work's updates go back as `delegation.context.append`, on the
 *   `commentary` channel while it runs and `speakable` once it has an answer.
 * - `realtime`, an OpenAI API key: the Realtime API. The model hands work over by calling
 *   `ask_chief`, and updates go back as the user's own `[CHIEF]` messages, each with a
 *   `response.create` so the model can say them (or call `remain_silent`).
 *
 * Both are read into one set of events, so the call and its view need not know which it holds.
 */

export type Wire = 'live' | 'realtime';

/** The tool the voice model hands the user's words over with (core's `ASK_TOOL`). */
export const ASK_TOOL = 'ask_chief';
/** The tool the voice model says nothing with (core's `SILENCE_TOOL`). */
export const SILENCE_TOOL = 'remain_silent';
/** What begins each message the Chief's work sends the voice model. */
export const CHIEF_PREFIX = '[CHIEF] ';
/** Longest message the window sends the model at once; a long answer is on screen anyway. */
export const MAX_NOTE = 1800;

export type VoiceEvent =
  /** The model is ready to talk. */
  | { type: 'ready' }
  /** The model hands the user's words in `request` to the Chief; `id` answers it. */
  | { type: 'handoff'; id: string; request: string }
  /** The model chose to say nothing; the call answers `id` and lets it be. */
  | { type: 'silence'; id: string }
  /**
   * What the user said, so far (`final` once the turn is written down): more words, or all of
   * them so far when `whole`.
   */
  | { type: 'heard'; text: string; final: boolean; whole?: boolean }
  /** What the model said, so far (`final` once it has said it all). */
  | { type: 'said'; text: string; final: boolean }
  /** The user started talking: anything the model was saying stops. */
  | { type: 'interrupted' }
  /** The model started or stopped a reply. */
  | { type: 'responding'; on: boolean }
  /** The model reported a failure; the call goes on unless the channel closes. */
  | { type: 'error'; message: string };

type Json = Record<string, unknown>;

const text = (value: unknown) => (typeof value === 'string' ? value : '');
const object = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};

/** The user's words from a tool call's JSON arguments, or the arguments as they are. */
function requestOf(args: string): string {
  try {
    const parsed = object(JSON.parse(args));
    for (const key of ['request', 'prompt', 'input', 'text'])
      if (typeof parsed[key] === 'string') return parsed[key] as string;
  } catch {
    // Not JSON: the model sent the words themselves.
  }
  return args;
}

/** The events in one message from the voice model. Anything else it sends is left out. */
export function readEvent(wire: Wire, data: string): VoiceEvent[] {
  let message: Json;
  try {
    message = object(JSON.parse(data));
  } catch {
    return [];
  }
  const type = text(message.type);
  if (type === 'error') {
    const error = object(message.error);
    return [{ type: 'error', message: text(error.message) || text(message.message) || 'error' }];
  }
  return wire === 'live' ? readLive(type, message) : readRealtime(type, message);
}

function readLive(type: string, message: Json): VoiceEvent[] {
  switch (type) {
    case 'session.started':
      return [{ type: 'ready' }];
    case 'input_transcript.added':
      return [{ type: 'heard', text: text(object(message.item).text), final: false }];
    case 'output_transcript.added':
      return [{ type: 'said', text: text(object(message.item).text), final: false }];
    case 'turn.done': {
      const turn = object(message.turn);
      const words = text(turn.transcript);
      if (turn.role === 'user') return [{ type: 'heard', text: words, final: true }];
      if (turn.role === 'assistant') return [{ type: 'said', text: words, final: true }];
      return [];
    }
    case 'delegation.created': {
      const item = object(message.item);
      if (item.type !== 'delegation' || item.target !== 'client' || !text(item.id)) return [];
      const content = Array.isArray(item.content) ? item.content : [];
      const request = content
        .map(object)
        .filter((part) => part.type === 'input_text')
        .map((part) => text(part.text))
        .join('');
      return [{ type: 'handoff', id: text(item.id), request }];
    }
    default:
      return [];
  }
}

function readRealtime(type: string, message: Json): VoiceEvent[] {
  switch (type) {
    case 'session.created':
      return [{ type: 'ready' }];
    case 'input_audio_buffer.speech_started':
      return [{ type: 'interrupted' }];
    case 'conversation.item.input_audio_transcription.delta':
      return [{ type: 'heard', text: text(message.delta), final: false }];
    // A call built from parts (`parts.ts`) reports the user's words whole as they come.
    case 'river.heard':
      return [{ type: 'heard', text: text(message.text), final: false, whole: true }];
    case 'conversation.item.input_audio_transcription.completed':
      return [{ type: 'heard', text: text(message.transcript), final: true }];
    case 'response.output_audio_transcript.delta':
    case 'response.audio_transcript.delta':
      return [{ type: 'said', text: text(message.delta), final: false }];
    case 'response.output_audio_transcript.done':
    case 'response.audio_transcript.done':
      return [{ type: 'said', text: text(message.transcript), final: true }];
    case 'response.created':
      return [{ type: 'responding', on: true }];
    case 'response.done':
      return [{ type: 'responding', on: false }];
    case 'response.output_item.done': {
      const item = object(message.item);
      if (item.type !== 'function_call') return [];
      const id = text(item.call_id) || text(item.id);
      if (!id) return [];
      if (item.name === SILENCE_TOOL) return [{ type: 'silence', id }];
      if (item.name === ASK_TOOL)
        return [{ type: 'handoff', id, request: requestOf(text(item.arguments)) }];
      return [];
    }
    default:
      return [];
  }
}

/** `note` cut to what the model is sent at once. */
export function clip(note: string, max = MAX_NOTE): string {
  const trimmed = note.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1).trimEnd()}… (the rest is on screen)`;
}

/**
 * What tells the model about the Chief's work: `note`, about the request `handoff` when there is
 * one, said aloud (`speak`) or kept as context. On `realtime` the caller sends `response.create`
 * after it, when no reply is under way (`replyAfter`).
 */
export function chiefNote(
  wire: Wire,
  note: string,
  { handoff, speak }: { handoff?: string; speak: boolean },
): Json[] {
  const words = `${CHIEF_PREFIX}${clip(note)}`;
  const content = [{ type: 'input_text', text: words }];
  if (wire === 'live') {
    const channel = speak ? 'speakable' : 'commentary';
    return [
      handoff
        ? { type: 'delegation.context.append', delegation_item_id: handoff, channel, content }
        : { type: 'session.context.append', channel, content },
    ];
  }
  return [{ type: 'conversation.item.create', item: { type: 'message', role: 'user', content } }];
}

/** Whether, after `chiefNote`, the model must be asked for a reply. */
export const replyAfter = (wire: Wire) => wire === 'realtime';

/** The answer to the model's handoff `id`, once the Chief has the words; none on `live`. */
export function handedOver(wire: Wire, id: string): Json[] {
  if (wire === 'live') return [];
  return [
    {
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: id,
        output:
          'The Chief has your words and is on it. Its updates arrive as [CHIEF] messages; say briefly that it is on it.',
      },
    },
  ];
}

/** The answer to the model's choice to say nothing; none on `live`. */
export function silenced(wire: Wire, id: string): Json[] {
  if (wire === 'live') return [];
  return [
    {
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: id, output: 'ok' },
    },
  ];
}

/** Asks the model for a reply (`realtime`). */
export const RESPONSE_CREATE: Json = { type: 'response.create' };

/** Ends the call politely, on the wire that has a way to (`live`). */
export function hangUp(wire: Wire): Json[] {
  return wire === 'live' ? [{ type: 'session.close' }] : [];
}
