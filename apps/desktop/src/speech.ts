/**
 * Reading aloud with the computer's own voices (`speechSynthesis`, the Web
 * Speech API), for an artifact the user asks to hear and for an artifact's
 * page that asks (the `speak` page tool). The platform speaks, so nothing
 * leaves the computer, and where the platform has no voices (a WebKitGTK
 * built without speech) there is nothing to offer.
 *
 * One reading at a time across the app: a new one replaces the last. Each
 * reading has an owner (an artifact's id), so the control that started it,
 * and only that one, shows it speaking.
 */

import { useSyncExternalStore } from 'react';

export type SpeechEnd = 'completed' | 'stopped';

export interface SpeechOptions {
  /** A BCP 47 language tag, such as `en` or `pt-BR`. */
  language?: string;
  /** 1 is normal, from 0.5 to 2. */
  rate?: number;
  /** The voice, by its name (`SpeechSynthesisVoice.name`); the platform's default when absent or gone. */
  voice?: string;
}

/** The longest stretch spoken as one utterance; some engines stall on long ones. */
const MAX_UTTERANCE = 240;

interface Reading {
  owner: string;
  /** Kept until the reading ends, since an engine may drop an utterance nothing refers to. */
  utterances: SpeechSynthesisUtterance[];
  finish(end: SpeechEnd | Error): void;
}

let reading: Reading | undefined;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());

function synth(): SpeechSynthesis | undefined {
  return typeof window !== 'undefined' && 'speechSynthesis' in window
    ? window.speechSynthesis
    : undefined;
}

/** Whether this computer has a voice to read with. */
/** This computer's voices, by name, those in `language` first when one is given. */
export function deviceVoices(language?: string): SpeechSynthesisVoice[] {
  const speech = synth();
  if (!speech) return [];
  let voices: SpeechSynthesisVoice[];
  try {
    voices = speech.getVoices();
  } catch {
    return [];
  }
  const base = language?.split('-')[0]?.toLowerCase();
  const rank = (voice: SpeechSynthesisVoice) =>
    base && voice.lang.toLowerCase().startsWith(base) ? 0 : 1;
  return [...voices].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

export function canSpeak(): boolean {
  const speech = synth();
  if (!speech) return false;
  try {
    return speech.getVoices().length > 0;
  } catch {
    return false;
  }
}

function subscribeVoices(listener: () => void): () => void {
  const speech = synth();
  if (!speech) return () => {};
  speech.addEventListener('voiceschanged', listener);
  return () => speech.removeEventListener('voiceschanged', listener);
}

/** `canSpeak()`, again whenever the platform's voices load or change. */
export function useCanSpeak(): boolean {
  return useSyncExternalStore(subscribeVoices, canSpeak, () => false);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whose reading is being spoken, if any. */
export function speakingOwner(): string | undefined {
  return reading?.owner;
}

/** Whether `owner`'s reading is being spoken. */
export function useSpeaking(owner: string | undefined): boolean {
  return useSyncExternalStore(
    subscribe,
    () => owner !== undefined && reading?.owner === owner,
    () => false,
  );
}

/** `text` in pieces of at most `MAX_UTTERANCE` characters, broken between sentences where it can. */
export function utterancePieces(text: string): string[] {
  const pieces: string[] = [];
  let piece = '';
  const push = () => {
    if (piece.trim()) pieces.push(piece.trim());
    piece = '';
  };
  const sentences = text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?…;:])\s+/);
  for (const sentence of sentences) {
    if (piece && piece.length + 1 + sentence.length > MAX_UTTERANCE) push();
    if (sentence.length <= MAX_UTTERANCE) {
      piece = piece ? `${piece} ${sentence}` : sentence;
      continue;
    }
    // One long sentence: break it between words.
    for (const word of sentence.split(' ')) {
      if (piece && piece.length + 1 + word.length > MAX_UTTERANCE) push();
      piece = piece ? `${piece} ${word}` : word.slice(0, MAX_UTTERANCE);
    }
  }
  push();
  return pieces;
}

/**
 * Speaks `lines` for `owner`, after stopping whatever was being read.
 * Resolves `'completed'` once the last line is spoken and `'stopped'` when
 * the reading is stopped or replaced; rejects when the platform cannot speak.
 */
export function speak(
  owner: string,
  lines: readonly string[],
  options: SpeechOptions = {},
): Promise<SpeechEnd> {
  const speech = synth();
  if (!speech || !canSpeak())
    return Promise.reject(new Error('This computer has no voice to read with'));
  stopSpeaking();
  const pieces = lines.flatMap(utterancePieces);
  if (!pieces.length) return Promise.resolve('completed');
  return new Promise<SpeechEnd>((resolve, reject) => {
    const own: Reading = {
      owner,
      utterances: [],
      finish(end) {
        if (reading !== own) return;
        reading = undefined;
        changed();
        if (end instanceof Error) reject(end);
        else resolve(end);
      },
    };
    const voice = options.voice
      ? speech.getVoices().find((entry) => entry.name === options.voice)
      : undefined;
    own.utterances = pieces.map((text, index) => {
      const utterance = new SpeechSynthesisUtterance(text);
      if (voice) utterance.voice = voice;
      if (options.language) utterance.lang = options.language;
      if (options.rate !== undefined) utterance.rate = options.rate;
      if (index === pieces.length - 1) utterance.onend = () => own.finish('completed');
      utterance.onerror = (event) => {
        // Stopping the reading cancels what was queued; that is no failure.
        if (event.error === 'interrupted' || event.error === 'canceled') own.finish('stopped');
        else own.finish(new Error(`The voice could not read this (${event.error})`));
      };
      return utterance;
    });
    reading = own;
    changed();
    // An engine left paused by another app's reading speaks nothing until resumed.
    if (speech.paused) speech.resume();
    for (const utterance of own.utterances) speech.speak(utterance);
  });
}

/** Stops the reading, or only `owner`'s when one is named. */
export function stopSpeaking(owner?: string): boolean {
  const own = reading;
  if (!own || (owner !== undefined && own.owner !== owner)) return false;
  own.finish('stopped');
  synth()?.cancel();
  return true;
}
