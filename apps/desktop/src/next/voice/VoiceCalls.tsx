import { useEffect, useState } from 'react';
import { workflow } from '../../api';
import { reportUnscoped } from '../../report';
import { deviceVoices, speak, stopSpeaking } from '../../speech';
import type { ProviderConfig } from '../../types';
import { chiefOf } from '../data/model';
import { go } from '../data/route';
import { appStore, useApp } from '../data/store';
import { Group, Row, Select } from '../settings/parts';
import { Icon } from '../ui/icons';
import { startCall } from './call';
import { providerSpeaker } from './partsBrowser';
import {
  AUDIO_PRESETS,
  audioProviders,
  canListenHere,
  defaultAudioModel,
  hasRealtimeAccount,
  holdsRealtime,
  partModel,
  REALTIME_PRESETS,
  saveVoice,
  useVoiceSettings,
  wayOf,
  type VoicePart,
  type VoiceWay,
} from './settings';

/** What a voice says when the user asks to hear it. */
const SAMPLE = 'Hi. I’m your Chief of Staff. Tell me what you need.';
const PREVIEW_OWNER = 'voice-preview';

const name = (provider: ProviderConfig) => provider.name || provider.id;

/**
 * Settings › Models › Voice calls: how a call with the Chief runs. Built from parts, each part is
 * this computer or one of the user's providers, and Talk is any of their models; or one realtime
 * model hears and speaks. Saved per machine as it changes.
 */
export function VoiceCalls({ models }: { models: readonly (readonly [string, string])[] }) {
  const config = useApp((state) => state.config);
  const threads = useApp((state) => state.threads);
  const settings = useVoiceSettings();
  const providers = config.providers;
  const way = wayOf(settings, providers);
  const chief = chiefOf(threads);
  const talkers = models.filter(([id]) => {
    const provider = providers.find((entry) => entry.id === id.split('/')[0]);
    return provider?.api !== 'claude-code';
  });

  const tryCall = () => {
    const found = chiefOf(appStore.get().threads);
    if (!found) return;
    go({ page: 'chief' });
    startCall(found.id);
  };

  const ways: [VoiceWay, string][] = [
    ['parts', 'Built from parts'],
    ['one', 'One voice model'],
  ];
  const head = (
    <Row
      id="voiceWay"
      title="How a call runs"
      about={
        way === 'one'
          ? 'One model hears you and speaks back. The quickest to answer.'
          : 'Three parts, each from any provider or this computer.'
      }
    >
      <div className="seg" role="group" aria-label="How a call runs">
        {ways.map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={way === key ? 'is-on' : ''}
            aria-pressed={way === key}
            onClick={() => saveVoice({ way: key })}
          >
            {label}
          </button>
        ))}
      </div>
    </Row>
  );

  return (
    <Group
      title="Voice calls"
      aside={
        chief ? (
          <button className="link" type="button" onClick={tryCall}>
            Try a call
          </button>
        ) : undefined
      }
    >
      {head}
      {way === 'one' ? (
        <OneModel providers={providers} />
      ) : (
        <>
          <PartRow
            kind="listen"
            part={settings.listen}
            providers={providers}
            onChange={(listen) => saveVoice({ listen })}
          />
          <Row
            id="talk"
            title={<Step n={2}>Talk</Step>}
            about="Answers you at once and hands real work to your Chief. Any model works. A fast one feels best."
          >
            <Select
              label="Talk"
              value={settings.talk}
              options={[['', 'Same as your Chief'], ...withCurrent(talkers, settings.talk)]}
              onChange={(talk) => saveVoice({ talk })}
            />
          </Row>
          <PartRow
            kind="speak"
            part={settings.speak}
            providers={providers}
            threadId={chief?.id}
            onChange={(speak) => saveVoice({ speak })}
          />
        </>
      )}
      <div className="ord srow v-note">
        <span className="ord-i">
          <Icon name="lock" size={14} />
        </span>
        <small>{privacyLine(way, settings, providers, chief?.model)}</small>
      </div>
    </Group>
  );
}

function Step({ n, children }: { n: number; children: string }) {
  return (
    <span className="v-step">
      <i>{n}</i>
      {children}
    </span>
  );
}

const withCurrent = (rows: readonly (readonly [string, string])[], current: string) =>
  current && !rows.some(([id]) => id === current) ? [[current, current] as const, ...rows] : rows;

function OneModel({ providers }: { providers: readonly ProviderConfig[] }) {
  const settings = useVoiceSettings();
  const servers = providers.filter(holdsRealtime);
  const auto = hasRealtimeAccount(providers);
  const picked = providers.find((entry) => entry.id === settings.realtime.provider);
  const options: [string, string][] = [
    ['', auto ? 'ChatGPT, else your OpenAI key' : 'ChatGPT or an OpenAI key'],
    ...servers.map((provider) => [provider.id, name(provider)] as [string, string]),
  ];
  const preset = REALTIME_PRESETS[picked?.preset ?? ''];
  const about = !picked
    ? auto
      ? 'Your ChatGPT sign-in first, else your OpenAI key, on OpenAI’s realtime voice.'
      : 'Needs a ChatGPT sign-in, an OpenAI, OpenRouter or xAI key, or a realtime server you added as a provider.'
    : picked.preset === 'chatgpt'
      ? 'Through your ChatGPT sign-in.'
      : picked.preset === 'openrouter'
        ? 'Any of OpenRouter’s realtime models: gpt-realtime, Grok Voice, Qwen, Gemini Live.'
        : picked.preset === 'custom'
          ? 'Any server that speaks OpenAI’s Realtime API, such as Hugging Face’s speech-to-speech on this computer.'
          : `${name(picked)}’s realtime voice, with your key.`;
  return (
    <Row id="voiceModel" title="Voice model" about={about}>
      <span className="v-ctl">
        <Select
          label="Voice provider"
          value={settings.realtime.provider}
          options={options}
          onChange={(provider) => saveVoice({ realtime: { provider, model: '' } })}
        />
        {picked && picked.preset !== 'chatgpt' && (
          <ModelField
            label="Realtime model"
            value={settings.realtime.model}
            placeholder={preset?.model || 'model'}
            onChange={(model) => saveVoice({ realtime: { ...settings.realtime, model } })}
          />
        )}
        {picked && picked.preset !== 'chatgpt' && (
          <ModelField
            label="Voice"
            value={settings.realtime.voice ?? ''}
            placeholder={preset?.voice || 'voice'}
            onChange={(voice) => saveVoice({ realtime: { ...settings.realtime, voice } })}
          />
        )}
      </span>
    </Row>
  );
}

const PART_COPY = {
  listen: {
    n: 1,
    title: 'Listen',
    here: 'Turns what you say into words with this computer’s own speech recognition, on the device where it can.',
    there: 'Each turn you say goes to this provider to be written down.',
    none: 'This computer has no speech recognition. Add a provider that transcribes, such as OpenAI, OpenRouter or Groq, or a Whisper server of your own.',
  },
  speak: {
    n: 3,
    title: 'Speak',
    here: 'Reads the answers out with this computer’s voices. Add OpenAI or OpenRouter for more, or a Kokoro server of your own.',
    there: 'The answers are read out by this provider.',
    none: '',
  },
} as const;

function PartRow({
  kind,
  part,
  providers,
  threadId,
  onChange,
}: {
  kind: 'listen' | 'speak';
  part: VoicePart;
  providers: readonly ProviderConfig[];
  threadId?: string;
  onChange(part: VoicePart): void;
}) {
  const copy = PART_COPY[kind];
  const able = audioProviders(providers, kind);
  const provider = providers.find((entry) => entry.id === part.provider);
  const here = kind === 'speak' || canListenHere();
  const options: [string, string][] = [
    ...(here || !part.provider ? [['', 'This computer'] as [string, string]] : []),
    ...able.map((entry) => [entry.id, name(entry)] as [string, string]),
  ];
  if (part.provider && !able.some((entry) => entry.id === part.provider))
    options.push([part.provider, provider ? name(provider) : part.provider]);
  const about = part.provider ? copy.there : here ? copy.here : copy.none;
  return (
    <Row id={kind} title={<Step n={copy.n}>{copy.title}</Step>} about={about}>
      <span className="v-ctl">
        {kind === 'speak' && <Hear part={part} providers={providers} threadId={threadId} />}
        {part.provider && (
          <ModelField
            label={`${copy.title} model`}
            value={part.model}
            placeholder={defaultAudioModel(provider, kind) || 'model'}
            onChange={(model) => onChange({ ...part, model })}
          />
        )}
        {kind === 'speak' && <VoicePick part={part} provider={provider} onChange={onChange} />}
        <Select
          label={copy.title}
          value={part.provider}
          options={options}
          onChange={(id) => onChange({ provider: id, model: '' })}
        />
      </span>
    </Row>
  );
}

/** A model's name, typed: saved when the field is left or Enter is pressed. */
function ModelField({
  label,
  value,
  placeholder,
  onChange,
}: {
  label: string;
  value: string;
  placeholder: string;
  onChange(value: string): void;
}) {
  const commit = (typed: string) => {
    if (typed.trim() !== value) onChange(typed.trim());
  };
  // Keyed by the saved value, so a change saved elsewhere shows here as well.
  return (
    <input
      key={value}
      className="v-model mono"
      defaultValue={value}
      placeholder={placeholder}
      aria-label={label}
      spellCheck={false}
      autoComplete="off"
      onBlur={(event) => commit(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') commit(event.currentTarget.value);
      }}
    />
  );
}

/** This computer's voices, or the provider's, to speak with. */
function VoicePick({
  part,
  provider,
  onChange,
}: {
  part: VoicePart;
  provider: ProviderConfig | undefined;
  onChange(part: VoicePart): void;
}) {
  const [voices, setVoices] = useState(() => deviceVoices(navigator.language));
  useEffect(() => {
    if (typeof speechSynthesis === 'undefined') return;
    const load = () => setVoices(deviceVoices(navigator.language));
    speechSynthesis.addEventListener('voiceschanged', load);
    return () => speechSynthesis.removeEventListener('voiceschanged', load);
  }, []);
  const preset = provider ? AUDIO_PRESETS[provider.preset ?? '']?.voices : undefined;
  if (part.provider && !preset)
    return (
      <ModelField
        label="Voice"
        value={part.voice ?? ''}
        placeholder="voice"
        onChange={(voice) => onChange({ ...part, voice })}
      />
    );
  const names = part.provider ? (preset ?? []) : voices.map((voice) => voice.name);
  if (!names.length) return null;
  const rows: [string, string][] = [
    ['', part.provider ? 'Its default voice' : 'The default voice'],
    ...names.map((voice) => [voice, voice] as [string, string]),
  ];
  return (
    <Select
      label="Voice"
      value={part.voice ?? ''}
      options={withCurrent(rows, part.voice ?? '') as [string, string][]}
      onChange={(voice) => onChange({ ...part, voice })}
    />
  );
}

/** Plays the voice picked, saying a line. */
function Hear({
  part,
  providers,
  threadId,
}: {
  part: VoicePart;
  providers: readonly ProviderConfig[];
  threadId?: string;
}) {
  const [busy, setBusy] = useState(false);
  const hear = () => {
    if (busy) {
      stopSpeaking(PREVIEW_OWNER);
      return;
    }
    setBusy(true);
    const model = partModel(part, providers, 'speak');
    const done = () => setBusy(false);
    if (!model) {
      speak(PREVIEW_OWNER, [SAMPLE], { voice: part.voice }).then(done, (error: unknown) => {
        reportUnscoped(error);
        done();
      });
      return;
    }
    if (!threadId) return done();
    void providerSpeaker((text) =>
      workflow<{ audio: string; mime: string }>(threadId, 'voice_speak', {
        text,
        model,
        voice: part.voice ?? '',
      }),
    )
      .say(SAMPLE)
      .finally(done);
  };
  return (
    <button
      className={`cbb v-hear${busy ? ' is-on' : ''}`}
      type="button"
      aria-label={busy ? 'Stop' : 'Hear this voice'}
      title={busy ? 'Stop' : 'Hear this voice'}
      onClick={hear}
    >
      <Icon name={busy ? 'stop' : 'play'} size={13} stroke={2} />
    </button>
  );
}

/** Where a call sends what, in a line. */
export function privacyLine(
  way: VoiceWay,
  settings: ReturnType<typeof useVoiceSettings>,
  providers: readonly ProviderConfig[],
  chiefModel: string | undefined,
): string {
  const named = (id: string) => {
    const provider = providers.find((entry) => entry.id === id);
    return provider ? name(provider) : id;
  };
  if (way === 'one') {
    if (settings.realtime.provider)
      return `Your voice goes to ${named(settings.realtime.provider)} while a call runs.`;
    return hasRealtimeAccount(providers)
      ? 'Your voice goes to OpenAI while a call runs.'
      : 'Off until you connect OpenAI. A call sends your voice to it while it runs.';
  }
  const heard = settings.listen.provider
    ? `Your voice goes to ${named(settings.listen.provider)} to be written down`
    : 'Your voice is heard on this computer';
  const reference = settings.talk || chiefModel || '';
  const talk = reference.includes('/') ? reference.split('/')[0] : '';
  const words = talk
    ? `goes to ${named(talk)} as text, like a message`
    : 'goes to your Chief’s provider as text';
  const spoken = settings.speak.provider
    ? `by ${named(settings.speak.provider)}`
    : 'on this computer';
  return `${heard}. What you said ${words}, and the reply is read out ${spoken}.`;
}
