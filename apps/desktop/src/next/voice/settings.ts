import { useSyncExternalStore } from 'react';
import type { ProviderConfig } from '../../types';

/*
 * How a call with the Chief runs, chosen per machine in Settings › Models › Voice calls (Firat,
 * Dec 20: any model from any provider, a local one too).
 *
 * - `one`: one realtime model hears and speaks: a ChatGPT sign-in, an OpenAI key, or a realtime
 *   server the user added as a provider.
 * - `parts`: Listen (speech to text), Talk (any chat model, which answers at once and hands work
 *   to the Chief) and Speak (text to speech). Listen and Speak run on this computer, or through a
 *   provider with an OpenAI-style audio API (OpenAI, OpenRouter, Groq, a local Speaches or
 *   Kokoro server added as a custom provider).
 *
 * Unchosen, a call is `one` when there is a realtime account to call with, else `parts`.
 */

export type VoiceWay = 'one' | 'parts';

/** A part that runs on this computer, or through one of the user's providers. */
export interface VoicePart {
  /** A provider's id, or `''` for this computer. */
  provider: string;
  /** The provider's model for it, such as `whisper-large-v3-turbo`. */
  model: string;
  /** Speak only: the voice, by its name on this computer or its id at the provider. */
  voice?: string;
}

export interface VoiceSettings {
  way?: VoiceWay;
  /** `one`: the provider to call through, `''` for ChatGPT then an OpenAI key. */
  realtime: { provider: string; model: string; voice?: string };
  listen: VoicePart;
  /** The chat model that talks, as `provider/model`; `''` for the Chief's own. */
  talk: string;
  speak: VoicePart;
}

export const VOICE_KEY = 'river-pilot-voice';

export const DEFAULT_VOICE: VoiceSettings = {
  realtime: { provider: '', model: '' },
  listen: { provider: '', model: '' },
  talk: '',
  speak: { provider: '', model: '' },
};

const listeners = new Set<() => void>();
let cached: { raw: string | null; value: VoiceSettings } | undefined;

const text = (value: unknown) => (typeof value === 'string' ? value : '');

function part(value: unknown, voice = false): VoicePart {
  const object = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const read: VoicePart = { provider: text(object.provider), model: text(object.model) };
  if (voice && text(object.voice)) read.voice = text(object.voice);
  return read;
}

/** The saved settings, from what `raw` holds; anything unreadable reads as the default. */
export function readVoice(raw: string | null): VoiceSettings {
  if (!raw) return DEFAULT_VOICE;
  try {
    const saved = JSON.parse(raw) as Record<string, unknown>;
    return {
      way: saved.way === 'one' || saved.way === 'parts' ? saved.way : undefined,
      realtime: { ...part(saved.realtime, true) },
      listen: part(saved.listen),
      talk: text(saved.talk),
      speak: part(saved.speak, true),
    };
  } catch {
    return DEFAULT_VOICE;
  }
}

function storage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

export function voiceSettings(): VoiceSettings {
  const raw = storage()?.getItem(VOICE_KEY) ?? null;
  if (cached?.raw !== raw) cached = { raw, value: readVoice(raw) };
  return cached.value;
}

export function saveVoice(change: Partial<VoiceSettings>) {
  const next = { ...voiceSettings(), ...change };
  storage()?.setItem(VOICE_KEY, JSON.stringify(next));
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const other = (event: StorageEvent) => {
    if (event.key === VOICE_KEY) listener();
  };
  window.addEventListener('storage', other);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', other);
  };
}

export function useVoiceSettings(): VoiceSettings {
  return useSyncExternalStore(subscribe, voiceSettings, () => DEFAULT_VOICE);
}

/*
 * Providers and voices.
 */

const session = (provider: ProviderConfig) => provider.credential.startsWith('session:');
const keyed = (provider: ProviderConfig) => !session(provider) && provider.credential !== 'none';

/** Whether `provider` can hold a realtime call: a ChatGPT sign-in, or a Realtime API server. */
export function holdsRealtime(provider: ProviderConfig): boolean {
  if (provider.api === 'claude-code') return false;
  if (session(provider)) return provider.preset === 'chatgpt';
  const preset = provider.preset ?? '';
  return preset in REALTIME_PRESETS && (preset === 'custom' || keyed(provider));
}

/** The realtime model and voice each provider preset is asked for when none is named. */
export const REALTIME_PRESETS: Readonly<Record<string, { model: string; voice?: string }>> = {
  openai: { model: 'gpt-realtime-2.1', voice: 'marin' },
  openrouter: { model: 'openai/gpt-realtime-2.1', voice: 'marin' },
  xai: { model: 'grok-voice-latest', voice: 'eve' },
  // A server the user runs (Hugging Face speech-to-speech, Azure, Speaches): its models are its own.
  custom: { model: '' },
};

/**
 * Whether a call through `provider` goes over the host's WebSocket relay (`open_voice_relay`)
 * rather than WebRTC: every realtime provider but ChatGPT and OpenAI itself.
 */
export function relayed(provider: ProviderConfig | undefined): boolean {
  return !!provider && provider.preset !== 'chatgpt' && provider.preset !== 'openai';
}

/** Whether a call with no provider picked finds a realtime account (core's `pick_route`). */
export function hasRealtimeAccount(providers: readonly ProviderConfig[]): boolean {
  return providers.some(
    (provider) =>
      (provider.preset === 'chatgpt' && session(provider)) ||
      (provider.preset === 'openai' && keyed(provider)),
  );
}

/** The way a call runs: the one chosen, else realtime when there is an account for it. */
export function wayOf(settings: VoiceSettings, providers: readonly ProviderConfig[]): VoiceWay {
  return settings.way ?? (hasRealtimeAccount(providers) ? 'one' : 'parts');
}

/** A provider preset's models for listening and speaking, and its voices, where it has them. */
export const AUDIO_PRESETS: Readonly<
  Record<string, { listen?: string; speak?: string; voices?: readonly string[] }>
> = {
  openai: {
    listen: 'gpt-4o-mini-transcribe',
    speak: 'gpt-4o-mini-tts',
    voices: ['marin', 'cedar', 'alloy', 'ash', 'coral', 'sage', 'verse'],
  },
  openrouter: {
    listen: 'openai/whisper-large-v3',
    speak: 'openai/gpt-4o-mini-tts-2025-12-15',
    voices: ['alloy', 'ash', 'coral', 'sage', 'verse', 'marin', 'cedar'],
  },
  groq: { listen: 'whisper-large-v3-turbo' },
  together: { listen: 'openai/whisper-large-v3' },
  // A server the user runs (Speaches, LocalAI, Kokoro-FastAPI): its models are its own.
  custom: { listen: '', speak: '' },
};

/** The providers that can do a call's `part`: an OpenAI-style audio API on a key, or none. */
export function audioProviders(
  providers: readonly ProviderConfig[],
  part: 'listen' | 'speak',
): ProviderConfig[] {
  return providers.filter((provider) => {
    if (provider.api === 'claude-code' || session(provider)) return false;
    const preset = AUDIO_PRESETS[provider.preset ?? ''];
    return preset !== undefined && preset[part] !== undefined;
  });
}

/** The model a provider is asked for `part` when none is named. */
export function defaultAudioModel(provider: ProviderConfig | undefined, part: 'listen' | 'speak') {
  return (provider && AUDIO_PRESETS[provider.preset ?? '']?.[part]) || '';
}

/** `part` as a model reference, `provider/model`, or `''` when it runs on this computer. */
export function partModel(
  part: VoicePart,
  providers: readonly ProviderConfig[],
  kind: 'listen' | 'speak',
) {
  if (!part.provider) return '';
  const provider = providers.find((entry) => entry.id === part.provider);
  const model = part.model.trim() || defaultAudioModel(provider, kind);
  return model ? `${part.provider}/${model}` : '';
}

/** Whether this computer can write down speech: WebKit's speech recognition. */
export function canListenHere(): boolean {
  return (
    typeof window !== 'undefined' &&
    ('SpeechRecognition' in window || 'webkitSpeechRecognition' in window)
  );
}
