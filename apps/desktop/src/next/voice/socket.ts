import type { Peer, PeerEvents } from './call';
import { base64 } from './partsBrowser';

/*
 * A realtime call over WebSocket (core's `open_voice_relay`): the providers that hold calls only
 * that way, such as OpenRouter's realtime models, xAI's Grok Voice and servers the user runs. The
 * host opens the provider's socket with its key; the window joins a one-time socket on loopback
 * and speaks the Realtime API on it: the microphone goes up as 24 kHz PCM16 chunks
 * (`input_audio_buffer.append`), and the voice comes down as PCM16 deltas, played in order.
 */

/** The audio's sample rate both ways, as the session asks for it. */
export const RATE = 24000;

/** `samples` (-1 to 1) as little-endian PCM16. */
export function pcm16(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < samples.length; index++) {
    const sample = Math.max(-1, Math.min(1, samples[index] ?? 0));
    view.setInt16(index * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return bytes;
}

/** Little-endian PCM16 in base64 as samples from -1 to 1. */
export function samplesOf(audio: string): Float32Array<ArrayBuffer> {
  const binary = atob(audio);
  const samples = new Float32Array(Math.floor(binary.length / 2));
  for (let index = 0; index < samples.length; index++) {
    const low = binary.charCodeAt(index * 2);
    const high = binary.charCodeAt(index * 2 + 1);
    let value = (high << 8) | low;
    if (value >= 0x8000) value -= 0x10000;
    samples[index] = value / 0x8000;
  }
  return samples;
}

/** Which of the Realtime API's events carry the voice's audio, in either generation of it. */
const AUDIO_DELTA = new Set(['response.output_audio.delta', 'response.audio.delta']);

/**
 * The call's connection over the relay at the URL `answer` is given. `offer` has nothing to say:
 * the host opened the provider's socket already.
 */
export function socketPeer(
  microphone: MediaStream,
  events: PeerEvents,
  streams: { out: MediaStream | null },
): Peer {
  let socket: WebSocket | null = null;
  let context: AudioContext | null = null;
  let processor: ScriptProcessorNode | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let output: GainNode | null = null;
  let playAt = 0;
  const playing = new Set<AudioBufferSourceNode>();
  const waiting: string[] = [];
  let closing = false;

  const stopVoice = () => {
    for (const node of playing) {
      try {
        node.stop();
      } catch {
        // Already ended.
      }
    }
    playing.clear();
    playAt = 0;
  };

  const play = (audio: string) => {
    if (!context || !output) return;
    const samples = samplesOf(audio);
    if (!samples.length) return;
    const buffer = context.createBuffer(1, samples.length, RATE);
    buffer.copyToChannel(samples, 0);
    const node = context.createBufferSource();
    node.buffer = buffer;
    node.connect(output);
    const at = Math.max(context.currentTime + 0.02, playAt);
    node.start(at);
    playAt = at + buffer.duration;
    playing.add(node);
    node.onended = () => playing.delete(node);
  };

  const startMicrophone = () => {
    if (!context) return;
    source = context.createMediaStreamSource(microphone);
    processor = context.createScriptProcessor(2048, 1, 1);
    processor.onaudioprocess = (event) => {
      if (socket?.readyState !== WebSocket.OPEN) return;
      const tracks = microphone.getAudioTracks();
      // A muted call sends nothing, as a muted WebRTC track would.
      if (tracks.length && tracks.every((track) => !track.enabled)) return;
      const chunk = event.inputBuffer.getChannelData(0);
      socket.send(
        JSON.stringify({ type: 'input_audio_buffer.append', audio: base64(pcm16(chunk)) }),
      );
    };
    source.connect(processor);
    // A script processor runs only while connected onward; it writes silence.
    processor.connect(context.destination);
  };

  return {
    offer: () => Promise.resolve(''),
    answer(url) {
      return new Promise<void>((resolve, reject) => {
        context = new AudioContext({ sampleRate: RATE });
        void context.resume().catch(() => {});
        output = context.createGain();
        output.connect(context.destination);
        const tap = context.createMediaStreamDestination();
        output.connect(tap);
        streams.out = tap.stream;
        const own = new WebSocket(url);
        socket = own;
        let opened = false;
        own.onopen = () => {
          opened = true;
          waiting.splice(0).forEach((message) => own.send(message));
          startMicrophone();
          resolve();
        };
        own.onmessage = (event) => {
          const data = String(event.data);
          let type: string;
          try {
            const message = JSON.parse(data) as { type?: unknown; delta?: unknown };
            type = typeof message.type === 'string' ? message.type : '';
            if (AUDIO_DELTA.has(type) && typeof message.delta === 'string') {
              play(message.delta);
              return;
            }
          } catch {
            return;
          }
          // The user talked over the voice: what it was about to say goes unsaid.
          if (type === 'input_audio_buffer.speech_started') stopVoice();
          events.message(data);
        };
        own.onclose = () => {
          if (!opened) reject(new Error('The voice call’s connection closed before it opened'));
          else if (!closing) events.dropped();
        };
        own.onerror = () => {
          if (!opened) reject(new Error('The voice call’s connection failed'));
        };
      });
    },
    send(message) {
      const text = JSON.stringify(message);
      if (socket?.readyState === WebSocket.OPEN) socket.send(text);
      else waiting.push(text);
    },
    close() {
      closing = true;
      stopVoice();
      if (processor) processor.onaudioprocess = null;
      processor?.disconnect();
      source?.disconnect();
      socket?.close();
      void context?.close().catch(() => {});
      context = null;
      streams.out = null;
    },
  };
}
