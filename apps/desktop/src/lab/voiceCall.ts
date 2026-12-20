import { chiefOf } from '../next/data/model';
import { appStore, transcripts } from '../next/data/store';
import { setMuted, startCall, type CallDeps } from '../next/voice/call';

/** The call states `&call=` shows in the new app's lab. */
export const LAB_CALLS = ['calling', 'listening', 'speaking', 'muted', 'failed'] as const;
export type LabCall = (typeof LAB_CALLS)[number];

const HEARD = 'Why are the desktop tests so slow? Get someone on it.';
const SAID = 'On it. I’ve put a worker on the desktop tests, and I’ll tell you what it finds.';

/**
 * A call with the lab's Chief, stopped at `state`: no microphone, no WebRTC and no OpenAI, only
 * the events a voice model would send, so the call bar can be looked at.
 */
export function showLabCall(state: LabCall) {
  const chief = chiefOf(appStore.get().threads);
  if (!chief) {
    requestAnimationFrame(() => showLabCall(state));
    return;
  }
  const deps: CallDeps = {
    microphone: () =>
      state === 'failed'
        ? Promise.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' }))
        : Promise.resolve({ getTracks: () => [] } as unknown as MediaStream),
    peer: (_microphone, events) => {
      const say = (message: object) => events.message(JSON.stringify(message));
      return {
        offer: async () => 'v=0',
        async answer() {
          say({ type: 'session.created' });
          if (state === 'listening' || state === 'muted')
            say({ type: 'conversation.item.input_audio_transcription.delta', delta: HEARD });
          if (state === 'speaking') {
            say({ type: 'response.created' });
            say({ type: 'response.output_audio_transcript.delta', delta: SAID });
          }
          if (state === 'muted') setMuted(true);
        },
        send() {},
        close() {},
      };
    },
    open: () =>
      state === 'calling'
        ? new Promise(() => {})
        : Promise.resolve({ sdp: 'v=0', wire: 'realtime', via: 'ChatGPT' }),
    tell: async () => {},
    items: (threadId) => transcripts.get(threadId).items,
    subscribeItems: (threadId, listener) => transcripts.subscribe(threadId, listener),
    working: () => state === 'listening',
    play() {},
  };
  startCall(chief.id, deps);
}
