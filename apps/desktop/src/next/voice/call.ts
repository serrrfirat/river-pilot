import { useSyncExternalStore } from 'react';
import { workflow } from '../../api';
import { reportUnscoped } from '../../report';
import type { Item } from '../../types';
import { send } from '../data/actions';
import { isWorking } from '../data/model';
import { appStore, transcripts } from '../data/store';
import { chiefNews } from './news';
import { partsPeer } from './parts';
import {
  deviceListener,
  deviceSpeaker,
  providerListener,
  providerSpeaker,
  talkThrough,
} from './partsBrowser';
import {
  canListenHere,
  partModel,
  REALTIME_PRESETS,
  relayed,
  voiceSettings,
  wayOf,
} from './settings';
import { socketPeer } from './socket';
import {
  chiefNote,
  handedOver,
  hangUp,
  readEvent,
  replyAfter,
  RESPONSE_CREATE,
  silenced,
  type VoiceEvent,
  type Wire,
} from './wire';

/*
 * A voice call with the Chief of Staff, as Codex and Claude hold theirs: a realtime voice model
 * talks with the user, hands what they ask to the Chief as their own message, and tells them how
 * the Chief's work goes. Talking approves nothing: what the Chief waits on stays on screen, and the
 * voice only says it is there.
 *
 * The window holds the call: the microphone, a WebRTC connection to OpenAI that the host opens
 * with the user's own sign-in or key (core's `start_voice_call`), and the bridge to the Chief's
 * thread. One call at a time, app-wide.
 */

export type CallPhase = 'connecting' | 'live' | 'failed';

/** Why a call could not start or went on no longer, as the call bar says it. */
export type CallFailure =
  /** The microphone is off for River Pilot, or there is none. */
  | 'microphone'
  /** No ChatGPT sign-in or OpenAI key to call with. */
  | 'account'
  /** OpenAI could not be reached, or the call dropped. */
  | 'connection'
  /** A call built from parts has no way to hear the user: no speech recognition here, no provider. */
  | 'listening'
  /** A call built from parts has no model to talk with: the Chief's is Claude Code, and none is picked. */
  | 'talking';

export interface CallState {
  /** The Chief's thread the call is with. */
  threadId: string;
  phase: CallPhase;
  failure?: CallFailure;
  muted: boolean;
  /** What the user is saying, or said last. */
  heard: string;
  /** What the Chief's voice is saying, or said last. */
  said: string;
  /** Who spoke last, for which line the bar shows. */
  last: 'user' | 'chief' | null;
  /** The voice is answering. */
  responding: boolean;
  /** Whose account the call is on: "ChatGPT" or "OpenAI". */
  via?: string;
  /** When the call connected, for its length. */
  since?: number;
}

/** The connection a call talks over: a WebRTC peer, or a test's stand-in for one. */
export interface Peer {
  /** The offer to open the call with. */
  offer(): Promise<string>;
  /** Sets OpenAI's answer to the offer. */
  answer(sdp: string): Promise<void>;
  /** Sends a message on the data channel, once it is open. */
  send(message: object): void;
  close(): void;
  /** Mutes listening that does not run on the microphone's tracks (a call built from parts). */
  setMuted?(muted: boolean): void;
}

export interface PeerEvents {
  message(data: string): void;
  /** The connection is gone, unasked; why, when the connection knows. */
  dropped(failure?: CallFailure): void;
  /** The voice's audio arrived. */
  audio(stream: MediaStream): void;
}

/** What a call needs from the world, so tests can stand in for it. */
export interface CallDeps {
  microphone(): Promise<MediaStream>;
  peer(microphone: MediaStream, events: PeerEvents, threadId: string): Peer;
  open(threadId: string, sdp: string): Promise<{ sdp: string; wire: Wire; via: string }>;
  tell(threadId: string, words: string): Promise<void>;
  items(threadId: string): readonly Item[];
  subscribeItems(threadId: string, listener: () => void): () => void;
  working(threadId: string): boolean;
  play(stream: MediaStream | null): void;
}

/** How long the call waits for the Chief's transcript to settle before it tells what changed. */
export const SETTLE_MS = 350;

let current: CallState | null = null;
const listeners = new Set<() => void>();
let hangup: (() => void) | null = null;
let microphoneTracks: MediaStreamTrack[] = [];
let currentPeer: Peer | null = null;

function set(next: CallState | null) {
  current = next;
  listeners.forEach((listener) => listener());
}

function patch(threadId: string, change: Partial<CallState>) {
  if (current?.threadId !== threadId) return;
  set({ ...current, ...change });
}

export const callStore = {
  get: () => current,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  },
};

/** The call under way, if any; the view rerenders when it changes. */
export function useCall(): CallState | null {
  return useSyncExternalStore(callStore.subscribe, callStore.get, () => null);
}

/** Why `error` stopped a call from starting. */
export function failureOf(error: unknown): CallFailure {
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'NotAllowedError' || name === 'NotFoundError' || name === 'SecurityError')
    return 'microphone';
  if (
    /ChatGPT sign-in or an OpenAI API key|not among your providers|has no voice calls|Sign in to .* again/.test(
      String(error),
    )
  )
    return 'account';
  if (/cannot listen|no speech recognition/i.test(String(error))) return 'listening';
  if (/No model can talk/.test(String(error))) return 'talking';
  if (/Name the realtime model/.test(String(error))) return 'account';
  return 'connection';
}

/**
 * Calls the Chief in thread `threadId`. The call shows as connecting at once, before the
 * microphone or OpenAI answer. A call already under way ends first.
 */
export function startCall(threadId: string, deps: CallDeps = browserDeps) {
  endCall();
  set({
    threadId,
    phase: 'connecting',
    muted: false,
    heard: '',
    said: '',
    last: null,
    responding: false,
  });
  let ended = false;
  let peer: Peer | null = null;
  let wire: Wire = 'realtime';
  let responding = false;
  let replyWanted = false;
  let lastHandoff: string | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe = () => {};
  const seen = new Set(deps.items(threadId).map((item) => item.id));
  let heard = '';
  let said = '';

  const fail = (failure: CallFailure, error?: unknown) => {
    if (ended) return;
    if (error !== undefined) reportUnscoped(error);
    stop();
    set(current?.threadId === threadId ? { ...current, phase: 'failed', failure } : current);
  };

  const sendAll = (messages: object[]) => messages.forEach((message) => peer?.send(message));

  /** Asks the voice to answer, now or once the answer under way ends. */
  const reply = () => {
    if (!replyAfter(wire)) return;
    if (responding) replyWanted = true;
    else {
      responding = true;
      peer?.send(RESPONSE_CREATE);
    }
  };

  const tellNews = () => {
    settle = undefined;
    const news = chiefNews(deps.items(threadId), seen);
    if (!news.length) return;
    const working = deps.working(threadId);
    for (const item of news)
      sendAll(
        chiefNote(wire, item.note, {
          handoff: lastHandoff,
          speak: item.kind === 'needs' || !working,
        }),
      );
    reply();
  };

  const onEvent = (event: VoiceEvent) => {
    switch (event.type) {
      case 'ready':
        patch(threadId, { phase: 'live', since: current?.since ?? Date.now() });
        break;
      case 'handoff': {
        lastHandoff = event.id;
        const words = event.request.trim();
        if (!words) break;
        deps.tell(threadId, words).then(
          () => {
            sendAll(handedOver(wire, event.id));
            reply();
          },
          (error: unknown) => {
            reportUnscoped(error);
            sendAll(
              chiefNote(
                wire,
                'Those words did not reach the Chief. Ask the user to say them again, or type them.',
                { handoff: event.id, speak: true },
              ),
            );
            reply();
          },
        );
        break;
      }
      case 'silence':
        sendAll(silenced(wire, event.id));
        break;
      case 'heard':
        heard = event.final || event.whole ? event.text : heard + event.text;
        patch(threadId, { heard, last: 'user' });
        if (event.final) heard = '';
        break;
      case 'said':
        said = event.final ? event.text : said + event.text;
        patch(threadId, { said, last: 'chief' });
        if (event.final) said = '';
        break;
      case 'interrupted':
        heard = '';
        break;
      case 'responding':
        responding = event.on;
        patch(threadId, { responding: event.on });
        if (!event.on && replyWanted) {
          replyWanted = false;
          reply();
        }
        break;
      case 'error':
        // A reply asked for while one was under way waits for it to end.
        if (/active response/i.test(event.message)) replyWanted = true;
        else reportUnscoped(new Error(`Voice call: ${event.message}`));
        break;
    }
  };

  const stop = () => {
    if (ended) return;
    ended = true;
    if (settle) clearTimeout(settle);
    unsubscribe();
    if (peer) {
      sendAll(hangUp(wire));
      peer.close();
    }
    if (currentPeer === peer) currentPeer = null;
    microphoneTracks.forEach((track) => track.stop());
    microphoneTracks = [];
    deps.play(null);
    hangup = null;
  };
  hangup = () => {
    stop();
    if (current?.threadId === threadId) set(null);
  };

  void (async () => {
    let microphone: MediaStream;
    try {
      microphone = await deps.microphone();
    } catch (error) {
      fail('microphone', error);
      return;
    }
    if (ended) {
      microphone.getTracks().forEach((track) => track.stop());
      return;
    }
    microphoneTracks = microphone.getTracks();
    microphoneTracks.forEach((track) => (track.enabled = !current?.muted));
    try {
      peer = deps.peer(
        microphone,
        {
          message: (data) => readEvent(wire, data).forEach(onEvent),
          dropped: (failure) => fail(failure ?? 'connection'),
          audio: (stream) => deps.play(stream),
        },
        threadId,
      );
      currentPeer = peer;
      const offer = await peer.offer();
      const opened = await deps.open(threadId, offer);
      if (ended) return;
      wire = opened.wire;
      await peer.answer(opened.sdp);
      patch(threadId, { via: opened.via });
      unsubscribe = deps.subscribeItems(threadId, () => {
        if (!settle) settle = setTimeout(tellNews, SETTLE_MS);
      });
    } catch (error) {
      fail(failureOf(error), error);
    }
  })();
}

/** Ends the call under way, or dismisses one that failed. */
export function endCall() {
  if (hangup) hangup();
  else if (current) set(null);
}

/** Turns the microphone off or back on; the call goes on. */
export function setMuted(muted: boolean) {
  if (!current) return;
  microphoneTracks.forEach((track) => (track.enabled = !muted));
  currentPeer?.setMuted?.(muted);
  set({ ...current, muted });
}

/*
 * The browser's side: the microphone with echo cancellation (the voice plays from the speakers), a
 * WebRTC connection with one audio track each way and the `oai-events` data channel, and an audio
 * element that plays the voice.
 */

let player: HTMLAudioElement | null = null;

/** The voice's audio, and the microphone's, for the call bar's levels. */
const streams: { out: MediaStream | null; mic: MediaStream | null; speaking: boolean } = {
  out: null,
  mic: null,
  speaking: false,
};
export const callStreams = () => streams;

function browserPeer(microphone: MediaStream, events: PeerEvents): Peer {
  streams.mic = microphone;
  const connection = new RTCPeerConnection();
  const channel = connection.createDataChannel('oai-events');
  const waiting: string[] = [];
  let closing = false;
  connection.ontrack = (event) => {
    const stream = event.streams[0] ?? new MediaStream([event.track]);
    streams.out = stream;
    events.audio(stream);
  };
  channel.onopen = () => waiting.splice(0).forEach((message) => channel.send(message));
  channel.onmessage = (event) => events.message(String(event.data));
  channel.onclose = () => {
    if (!closing) events.dropped();
  };
  connection.onconnectionstatechange = () => {
    if (
      !closing &&
      (connection.connectionState === 'failed' || connection.connectionState === 'closed')
    )
      events.dropped();
  };
  for (const track of microphone.getAudioTracks()) connection.addTrack(track, microphone);
  return {
    async offer() {
      const offer = await connection.createOffer();
      await connection.setLocalDescription(offer);
      return offer.sdp ?? '';
    },
    answer: (sdp) => connection.setRemoteDescription({ type: 'answer', sdp }),
    send(message) {
      const text = JSON.stringify(message);
      if (channel.readyState === 'open') channel.send(text);
      else if (channel.readyState === 'connecting') waiting.push(text);
    },
    close() {
      closing = true;
      channel.close();
      connection.close();
      streams.out = null;
      streams.mic = null;
    },
  };
}

/** `reference` (`provider/model`) as people read it: `model · Provider`. */
export function modelLabel(reference: string, providers: readonly { id: string; name?: string }[]) {
  const slash = reference.indexOf('/');
  if (slash < 0) return reference;
  const id = reference.slice(0, slash);
  const provider = providers.find((entry) => entry.id === id);
  return `${reference.slice(slash + 1)} · ${provider?.name || id}`;
}

/**
 * The model that talks on a call built from parts with the Chief in `threadId`: the one picked,
 * else the Chief's own, else the default for new threads; never Claude Code, which cannot talk.
 */
export function talkingModel(threadId: string): string {
  const { config, threads } = appStore.get();
  const talks = (reference: string | undefined) => {
    if (!reference) return false;
    const id = reference.split('/')[0];
    const provider = config.providers.find((entry) => entry.id === id);
    return !!provider && provider.api !== 'claude-code';
  };
  const picked = voiceSettings().talk;
  if (picked) return picked;
  const chief = threads.find((entry) => entry.id === threadId)?.model;
  if (talks(chief)) return chief ?? '';
  return talks(config.defaultModel) ? config.defaultModel : '';
}

export const browserDeps: CallDeps = {
  microphone: () =>
    navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    }),
  peer(microphone, events, threadId) {
    const providers = appStore.get().config.providers;
    const settings = voiceSettings();
    if (wayOf(settings, providers) === 'one') {
      const picked = providers.find((entry) => entry.id === settings.realtime.provider);
      return relayed(picked)
        ? socketPeer(microphone, events, streams)
        : browserPeer(microphone, events);
    }
    streams.mic = microphone;
    const listen = partModel(settings.listen, providers, 'listen');
    const speakWith = partModel(settings.speak, providers, 'speak');
    const peer = partsPeer(events, {
      listener: (heard) =>
        listen
          ? providerListener(heard, microphone, (audio) =>
              workflow<{ text: string }>(threadId, 'voice_transcribe', {
                audio,
                mime: 'audio/wav',
                model: listen,
                language: navigator.language.split('-')[0],
              }).then((written) => written.text),
            )
          : deviceListener(heard),
      speaker: () =>
        speakWith
          ? providerSpeaker((text) =>
              workflow<{ audio: string; mime: string }>(threadId, 'voice_speak', {
                text,
                model: speakWith,
                voice: settings.speak.voice ?? '',
              }),
            )
          : deviceSpeaker(settings.speak.voice),
      talk: talkThrough(threadId, talkingModel(threadId)),
      speaking: (on) => (streams.speaking = on),
    });
    return {
      ...peer,
      close() {
        peer.close();
        streams.mic = null;
        streams.speaking = false;
      },
    };
  },
  open(threadId, sdp) {
    const { config } = appStore.get();
    const settings = voiceSettings();
    const picked = config.providers.find((entry) => entry.id === settings.realtime.provider);
    if (wayOf(settings, config.providers) === 'one' && relayed(picked)) {
      const model =
        settings.realtime.model.trim() || REALTIME_PRESETS[picked?.preset ?? '']?.model || '';
      if (!model)
        return Promise.reject(
          new Error('Name the realtime model to call: Voice calls has no model for this server'),
        );
      return workflow<{ url: string; via: string; model: string }>(threadId, 'open_voice_relay', {
        provider: settings.realtime.provider,
        model,
        voice: settings.realtime.voice ?? '',
      }).then((opened) => ({
        sdp: opened.url,
        wire: 'realtime' as const,
        via: `${opened.model} · ${opened.via}`,
      }));
    }
    if (wayOf(settings, config.providers) === 'one')
      return workflow<{ sdp: string; wire: Wire; via: string }>(threadId, 'start_voice_call', {
        sdp,
        provider: settings.realtime.provider,
        model: settings.realtime.model,
      });
    if (!settings.listen.provider && !canListenHere())
      return Promise.reject(
        new Error('This computer cannot listen: pick a provider for Listen under Voice calls'),
      );
    const talk = talkingModel(threadId);
    if (!talk)
      return Promise.reject(
        new Error('No model can talk on calls: pick one for Talk under Voice calls'),
      );
    return Promise.resolve({
      sdp: '',
      wire: 'realtime' as const,
      via: modelLabel(talk, config.providers),
    });
  },
  tell: (threadId, words) => send({ id: threadId }, words),
  items: (threadId) => transcripts.get(threadId).items,
  subscribeItems: (threadId, listener) => transcripts.subscribe(threadId, listener),
  working: (threadId) => {
    const thread = appStore.get().threads.find((entry) => entry.id === threadId);
    return thread ? isWorking(thread) || thread.status === 'delegating' : false;
  },
  play(stream) {
    if (!stream) {
      if (player) player.srcObject = null;
      return;
    }
    player ??= new Audio();
    player.autoplay = true;
    player.srcObject = stream;
    void player.play().catch(reportUnscoped);
  },
};
