import { workflow } from '../../api';
import { reportUnscoped } from '../../report';
import { speak, stopSpeaking } from '../../speech';
import type { HeardEvents, Listener, Speaker, TalkAnswer, Turn } from './parts';

/*
 * The parts of a call that run in the window: listening on this computer (WebKit's speech
 * recognition, which runs on the device where it can), or recording each turn for a provider to
 * write down; speaking with this computer's voices, or playing a provider's speech; and the
 * talking model, asked through the host.
 */

/** How long the user is quiet before their turn ends. */
export const TURN_SILENCE_MS = 750;
/** The owner of the call's speech in the app's one reading at a time (`speech.ts`). */
const SPEECH_OWNER = 'voice-call';

interface RecognitionResult {
  readonly isFinal: boolean;
  readonly 0?: { transcript: string };
}

interface RecognitionEvent {
  readonly resultIndex: number;
  readonly results: ArrayLike<RecognitionResult>;
}

interface Recognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: { error: string; message?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type RecognitionClass = new () => Recognition;

function recognitionClass(): RecognitionClass | undefined {
  const scope = window as unknown as {
    SpeechRecognition?: RecognitionClass;
    webkitSpeechRecognition?: RecognitionClass;
  };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition;
}

/**
 * Listens on this computer: continuous recognition with the words so far, a turn ending after
 * `TURN_SILENCE_MS` without new words. Recognition restarts for each turn, and after the engine
 * stops on its own.
 */
export function deviceListener(events: HeardEvents, language = navigator.language): Listener {
  const Speech = recognitionClass();
  let recognition: Recognition | null = null;
  let running = false;
  let muted = false;
  let stopped = false;
  let words = '';
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;

  const endTurn = () => {
    quiet = undefined;
    const said = words.trim();
    words = '';
    // A fresh recognition for the next turn, so its words start empty.
    recognition?.abort();
    if (said) events.final(said);
  };

  const open = () => {
    if (!Speech || stopped || muted || running) return;
    const own = new Speech();
    own.continuous = true;
    own.interimResults = true;
    own.lang = language;
    own.onresult = (event) => {
      if (recognition !== own) return;
      failures = 0;
      let line = '';
      for (let index = 0; index < event.results.length; index++)
        line += event.results[index]?.[0]?.transcript ?? '';
      line = line.trim();
      if (!line) return;
      if (!words) events.started();
      words = line;
      events.partial(line);
      if (quiet) clearTimeout(quiet);
      quiet = setTimeout(endTurn, TURN_SILENCE_MS);
    };
    own.onerror = (event) => {
      if (recognition !== own) return;
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        stopped = true;
        events.failed('microphone', new Error(event.message || event.error));
      } else if (event.error !== 'no-speech' && event.error !== 'aborted') {
        failures++;
        if (failures > 3) {
          stopped = true;
          events.failed('other', new Error(event.message || event.error));
        }
      }
    };
    own.onend = () => {
      if (recognition !== own) return;
      running = false;
      recognition = null;
      // The engine stops after a while on its own: listen again, unless the call is over.
      setTimeout(open, failures ? 300 * failures : 0);
    };
    recognition = own;
    running = true;
    try {
      own.start();
    } catch (error) {
      running = false;
      recognition = null;
      events.failed('other', error);
    }
  };

  return {
    start() {
      if (!Speech) {
        events.failed('other', new Error('This computer has no speech recognition'));
        return;
      }
      open();
    },
    setMuted(next) {
      muted = next;
      if (muted) {
        if (quiet) clearTimeout(quiet);
        quiet = undefined;
        words = '';
        recognition?.abort();
      } else open();
    },
    stop() {
      stopped = true;
      if (quiet) clearTimeout(quiet);
      const own = recognition;
      recognition = null;
      own?.abort();
    },
  };
}

/*
 * Listening through a provider: the microphone's level decides when a turn starts and ends, and
 * each turn goes to the provider as a 16 kHz mono WAV.
 */

/** Sample rate the recordings are sent at: what speech models read. */
const RATE = 16000;
/** Audio kept from just before the voice was loud enough, so a turn's first sound is not cut. */
const LEAD_MS = 300;
/** How loud speech must be over the room's own noise. */
const OVER_NOISE = 3;
/** The quietest level that counts as speech, whatever the room. */
const MIN_LEVEL = 0.012;
/** How long it must stay loud to count as the user talking, not a click. */
const START_MS = 120;
/** A turn this long is sent as it stands, so it is never lost. */
const MAX_TURN_MS = 60_000;

/** `samples` at `from` Hz, at `RATE` Hz. */
export function resample(samples: Float32Array, from: number): Float32Array {
  if (from === RATE) return samples;
  const ratio = from / RATE;
  const out = new Float32Array(Math.floor(samples.length / ratio));
  for (let index = 0; index < out.length; index++) {
    const start = Math.floor(index * ratio);
    const end = Math.min(samples.length, Math.max(start + 1, Math.floor((index + 1) * ratio)));
    let sum = 0;
    for (let at = start; at < end; at++) sum += samples[at] ?? 0;
    out[index] = sum / (end - start);
  }
  return out;
}

/** `samples` (from -1 to 1, at `RATE` Hz) as a 16-bit mono WAV file. */
export function wav(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (at: number, word: string) => {
    for (let index = 0; index < word.length; index++)
      view.setUint8(at + index, word.charCodeAt(index));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let index = 0; index < samples.length; index++) {
    const sample = Math.max(-1, Math.min(1, samples[index] ?? 0));
    view.setInt16(44 + index * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return bytes;
}

export function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** Decides where turns start and end from the microphone's level, chunk by chunk. */
export class TurnDetector {
  private noise = MIN_LEVEL / OVER_NOISE;
  private loudFor = 0;
  private quietFor = 0;
  private talking = false;
  private lengthMs = 0;

  /** Reads one chunk's `level` over `ms`: `start`, `end`, or nothing new. */
  push(level: number, ms: number): 'start' | 'end' | null {
    const threshold = Math.max(MIN_LEVEL, this.noise * OVER_NOISE);
    const loud = level > threshold;
    if (!this.talking) {
      // The room's own noise, learned while nobody talks.
      if (!loud) this.noise = this.noise * 0.95 + level * 0.05;
      this.loudFor = loud ? this.loudFor + ms : 0;
      if (this.loudFor >= START_MS) {
        this.talking = true;
        this.quietFor = 0;
        this.lengthMs = this.loudFor;
        return 'start';
      }
      return null;
    }
    this.lengthMs += ms;
    this.quietFor = loud ? 0 : this.quietFor + ms;
    if (this.quietFor >= TURN_SILENCE_MS || this.lengthMs >= MAX_TURN_MS) {
      this.talking = false;
      this.loudFor = 0;
      return 'end';
    }
    return null;
  }

  reset() {
    this.talking = false;
    this.loudFor = 0;
    this.quietFor = 0;
  }
}

/** Listens through a provider (`model`, as `provider/model`): turns from the microphone's level. */
export function providerListener(
  events: HeardEvents,
  microphone: MediaStream,
  write: (audio: string) => Promise<string>,
): Listener {
  let context: AudioContext | null = null;
  let processor: ScriptProcessorNode | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let muted = false;
  const detector = new TurnDetector();
  let lead: Float32Array[] = [];
  let turn: Float32Array[] | null = null;
  /** Turns are written down in order, one after another. */
  let queue: Promise<void> = Promise.resolve();

  const send = (chunks: Float32Array[], rate: number) => {
    const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const all = new Float32Array(length);
    let at = 0;
    for (const chunk of chunks) {
      all.set(chunk, at);
      at += chunk.length;
    }
    const audio = base64(wav(resample(all, rate)));
    queue = queue
      .then(() => write(audio))
      .then(
        (said) => events.final(said),
        (error: unknown) => {
          reportUnscoped(error);
          events.final('');
        },
      );
  };

  return {
    start() {
      try {
        context = new AudioContext();
        const rate = context.sampleRate;
        const leadChunks = Math.ceil(((LEAD_MS / 1000) * rate) / 2048);
        source = context.createMediaStreamSource(microphone);
        processor = context.createScriptProcessor(2048, 1, 1);
        processor.onaudioprocess = (event) => {
          if (muted) return;
          const chunk = new Float32Array(event.inputBuffer.getChannelData(0));
          let sum = 0;
          for (const sample of chunk) sum += sample * sample;
          const level = Math.sqrt(sum / chunk.length);
          const happened = detector.push(level, (chunk.length / rate) * 1000);
          if (turn) turn.push(chunk);
          else {
            lead.push(chunk);
            if (lead.length > leadChunks) lead.shift();
          }
          if (happened === 'start') {
            turn = lead;
            lead = [];
            events.started();
            events.partial('…');
          } else if (happened === 'end' && turn) {
            const said = turn;
            turn = null;
            send(said, rate);
          }
        };
        source.connect(processor);
        // A script processor runs only while connected onward; it writes nothing out.
        processor.connect(context.destination);
        void context.resume().catch(() => {});
      } catch (error) {
        events.failed('other', error);
      }
    },
    setMuted(next) {
      muted = next;
      if (muted) {
        turn = null;
        lead = [];
        detector.reset();
      }
    },
    stop() {
      processor?.disconnect();
      source?.disconnect();
      if (processor) processor.onaudioprocess = null;
      void context?.close().catch(() => {});
      context = null;
    },
  };
}

/** Speaks with this computer's voice named `voice`, or its default one. */
export function deviceSpeaker(voice?: string): Speaker {
  return {
    async say(text) {
      try {
        await speak(SPEECH_OWNER, [text], { voice });
      } catch (error) {
        reportUnscoped(error);
      }
    },
    stop: () => void stopSpeaking(SPEECH_OWNER),
  };
}

/** Speaks through a provider: `fetch` turns text into `{audio, mime}`, played here. */
export function providerSpeaker(
  fetchSpeech: (text: string) => Promise<{ audio: string; mime: string }>,
  playing: (element: HTMLAudioElement | null) => void = () => {},
): Speaker {
  let current: { element: HTMLAudioElement; url: string; done(): void } | null = null;
  let asked = 0;
  const end = () => {
    if (!current) return;
    const { element, url, done } = current;
    current = null;
    element.pause();
    URL.revokeObjectURL(url);
    playing(null);
    done();
  };
  return {
    async say(text) {
      const mine = ++asked;
      let speech: { audio: string; mime: string };
      try {
        speech = await fetchSpeech(text);
      } catch (error) {
        reportUnscoped(error);
        return;
      }
      if (mine !== asked) return;
      const bytes = Uint8Array.from(atob(speech.audio), (char) => char.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: speech.mime }));
      const element = new Audio(url);
      await new Promise<void>((done) => {
        current = { element, url, done };
        element.onended = end;
        element.onerror = end;
        playing(element);
        void element.play().catch((error: unknown) => {
          reportUnscoped(error);
          end();
        });
      });
    },
    stop() {
      asked++;
      end();
    },
  };
}

/** The talking model, through the host, for the Chief in `threadId`. */
export const talkThrough =
  (threadId: string, model: string) =>
  (turns: readonly Turn[]): Promise<TalkAnswer> =>
    workflow<TalkAnswer>(threadId, 'voice_talk', { turns, model });
