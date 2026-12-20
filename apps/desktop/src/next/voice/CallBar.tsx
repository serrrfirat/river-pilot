import { useEffect, useRef, useState, type RefObject } from 'react';
import type { Thread } from '../../types';
import { isWorking } from '../data/model';
import { openSettings } from '../data/route';
import { Icon } from '../ui/icons';
import { callStreams, endCall, setMuted, startCall, useCall, type CallFailure } from './call';

/**
 * The call button in the Chief's message box: the sound bars, as in Claude. One click starts the
 * call, and the box turns into it on the same frame.
 */
export function TalkButton({ threadId }: { threadId: string }) {
  return (
    <button
      className="cbb talk"
      type="button"
      aria-label="Talk to your Chief of Staff"
      title="Talk to your Chief of Staff"
      onClick={() => startCall(threadId)}
    >
      <Icon name="audioLines" size={17} stroke={2} />
    </button>
  );
}

const FAILURES: Record<CallFailure, { text: string; act: string }> = {
  microphone: {
    text: 'River Pilot can’t hear you. Allow the microphone for River Pilot in System Settings › Privacy & Security, then call again.',
    act: 'Call again',
  },
  account: {
    text: 'One voice model needs a ChatGPT sign-in, an OpenAI key, or a realtime server. Or build calls from parts, with any model.',
    act: 'Open Voice calls',
  },
  talking: {
    text: 'Your Chief runs in Claude Code, which can’t talk on a call. Pick a model for Talk under Voice calls.',
    act: 'Open Voice calls',
  },
  listening: {
    text: 'This computer can’t write down what you say. Pick a provider for Listen under Voice calls.',
    act: 'Open Voice calls',
  },
  connection: {
    text: 'The call didn’t connect, or it dropped.',
    act: 'Call again',
  },
};

/**
 * The call with the Chief, in place of its message box, as Claude holds one: sound bars that move
 * with whoever talks, Listening or Speaking, the words as they are said, how long it has run,
 * the microphone, and End call. What the user says lands in the conversation as their messages;
 * what needs them stays on screen.
 */
export function CallBar({ chief }: { chief: Thread }) {
  const call = useCall();
  const bar = useRef<HTMLDivElement>(null);
  const live = call?.threadId === chief.id && call.phase === 'live';
  useLevels(bar, live && !call?.muted);
  if (call?.threadId !== chief.id) return null;

  if (call.phase === 'failed') {
    const failure = FAILURES[call.failure ?? 'connection'];
    return (
      <div className="cmp-wrap">
        <div className="call7 is-failed" role="status" aria-label="Call with your Chief of Staff">
          <span className="cw-alert" aria-hidden="true">
            <Icon name="alert" size={17} />
          </span>
          <p className="cw-fail">{failure.text}</p>
          <button
            className="btn sm ring"
            type="button"
            onClick={() =>
              call.failure === 'connection' || call.failure === 'microphone'
                ? startCall(chief.id)
                : (endCall(), openSettings('models'))
            }
          >
            {failure.act}
          </button>
          <button
            className="cbb"
            type="button"
            aria-label="Back to the message box"
            onClick={endCall}
          >
            <Icon name="x" size={15} />
          </button>
        </div>
      </div>
    );
  }

  const working = isWorking(chief) || chief.status === 'delegating';
  const status =
    call.phase === 'connecting'
      ? 'Calling your Chief…'
      : call.muted
        ? 'Muted'
        : call.responding
          ? 'Speaking…'
          : working
            ? 'Listening · working on it'
            : 'Listening…';
  const line = call.last === 'user' ? call.heard : call.last === 'chief' ? call.said : '';
  const hint =
    call.phase === 'connecting'
      ? 'Your words go to the Chief as your messages. Anything to approve stays on screen.'
      : 'Talk over the Chief any time and it stops to listen.';
  return (
    <div className="cmp-wrap">
      <div
        ref={bar}
        className={`call7 is-${call.phase}${call.muted ? ' is-muted' : ''}${call.responding ? ' by-chief' : ''}`}
        role="region"
        aria-label="Call with your Chief of Staff"
      >
        <span className="cw" aria-hidden="true">
          <i />
          <i />
          <i />
          <i />
          <i />
        </span>
        <div className="cw-t">
          <b aria-live="polite">{status}</b>
          <span className={`cw-l${call.last === 'user' ? ' is-you' : ''}`}>{line || hint}</span>
        </div>
        {call.since !== undefined && <Clock since={call.since} />}
        <button
          className={`cbb cw-mute${call.muted ? ' is-on' : ''}`}
          type="button"
          aria-pressed={call.muted}
          aria-label={call.muted ? 'Turn the microphone on' : 'Mute'}
          title={call.muted ? 'Turn the microphone on' : 'Mute'}
          onClick={() => setMuted(!call.muted)}
        >
          <Icon name={call.muted ? 'micOff' : 'mic'} size={16} />
        </button>
        <button className="cw-end" type="button" onClick={endCall}>
          <Icon name="phoneOff" size={15} />
          End call
        </button>
      </div>
      <div className="cmp-line">
        <span>
          {call.phase === 'connecting'
            ? 'Calling…'
            : `Your words land in the conversation · what needs you stays on screen${call.via ? ` · via ${call.via}` : ''}`}
        </span>
      </div>
    </div>
  );
}

/** How long the call has run, as m:ss, ticking once a second on its own. */
function Clock({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  const text = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  return (
    <time className="cw-c" aria-label={`Call length ${text}`}>
      {text}
    </time>
  );
}

/**
 * Who is louder, the voice or the microphone, and how loud, written straight to the bar as
 * `--lvl` (0 to 1) and `data-who`, each frame: the bars move without rendering React.
 */
function useLevels(bar: RefObject<HTMLElement | null>, on: boolean) {
  useEffect(() => {
    if (!on || typeof AudioContext === 'undefined') return;
    const context = new AudioContext();
    void context.resume().catch(() => {});
    const meters = new Map<MediaStream, AnalyserNode>();
    const buffer = new Uint8Array(256);
    const meter = (stream: MediaStream | null) => {
      if (!stream || !stream.getAudioTracks().length) return 0;
      let analyser = meters.get(stream);
      if (!analyser) {
        analyser = context.createAnalyser();
        analyser.fftSize = 256;
        context.createMediaStreamSource(stream).connect(analyser);
        meters.set(stream, analyser);
      }
      analyser.getByteTimeDomainData(buffer);
      let sum = 0;
      for (const sample of buffer) sum += ((sample - 128) / 128) ** 2;
      return Math.min(1, Math.sqrt(sum / buffer.length) * 4);
    };
    let level = 0;
    let frame = 0;
    const tick = () => {
      const { out, mic, speaking } = callStreams();
      // The computer's own voices give no stream to measure: the bars sway while one speaks.
      const voice = out
        ? meter(out)
        : speaking
          ? 0.32 + 0.22 * Math.abs(Math.sin(performance.now() / 140))
          : 0;
      const you = meter(mic);
      const loud = Math.max(voice, you);
      // Rise at once, fall gently, so the bars breathe instead of flickering.
      level = loud > level ? loud : level * 0.86 + loud * 0.14;
      const element = bar.current;
      if (element) {
        element.style.setProperty('--lvl', level.toFixed(3));
        element.dataset.who = level < 0.05 ? '' : voice >= you ? 'chief' : 'you';
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    const element = bar.current;
    return () => {
      cancelAnimationFrame(frame);
      void context.close();
      element?.style.removeProperty('--lvl');
      if (element) element.dataset.who = '';
    };
  }, [bar, on]);
}
