import { useContext, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  useChatgpt,
  useSignIn,
  type ChatgptAccount,
  type ChatgptStatus,
} from '../../ChatgptControls';
import { DaemonCapabilities } from '../../hooks';
import { useModelCatalog } from '../../model-catalog';
import { modelParts } from '../../models';
import { openWebUrl, safeWebUrl } from '../../openLink';
import { backend } from '../../api';
import {
  checkProvider,
  hostOf,
  modelCount,
  problemText,
  type CheckResult,
} from '../../providerCheck';
import { withoutKeys } from '../../providerEcho';
import { providerGroups } from '../../providerGroups';
import { markPreset } from '../../ProviderIcon';
import {
  accountLabels,
  accountOf,
  API_LABELS,
  credentialFrom,
  fromPreset,
  groupModels,
  presetAccount,
  presetEnv,
  presetSignIn,
  rowStatus,
  threadsUsing,
  useAddable,
  usePresets,
  type RowStatus,
} from '../../ProviderSettings';
import { LINK_PREFIX } from '../../linkError';
import { errorText, reportUnscoped } from '../../report';
import type { ProviderApi, ProviderConfig, ProviderPreset } from '../../types';
import { setConfig } from '../data/actions';
import { appStore, useApp } from '../data/store';
import { Icon } from '../ui/icons';
import { HostPicker, useSettingsHost } from './HostPicker';
import { Group, Select, SettingsContext } from './parts';

/**
 * Presets "Add another" shows before "More providers", by id: the ones most people start with,
 * NEAR AI among them. Both lists are in alphabetical order, none put first.
 */
const FEATURED: ReadonlySet<string> = new Set([
  'anthropic',
  'chatgpt',
  'claude-code',
  'nearai',
  'openai',
  'openrouter',
  'river',
  'river-api',
]);

const byName = (a: ProviderPreset, b: ProviderPreset) =>
  a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
/** Models a provider's card names before "N more". */
const MODELS_SHOWN = 8;

/** The sign-in a provider uses, if any: a stored key's own handle (`crate::api_keys`) is not one. */
const signInOf = (provider: ProviderConfig) =>
  /^session:key-[0-9a-f]{8}-/.test(provider.credential) ? '' : accountOf(provider);
const openPage = (url: string) => void openWebUrl(url).catch(reportUnscoped);

/**
 * The computer whose providers the page shows and saves: this one, through its own config, or a
 * linked host, whose providers live in its own config (`host_providers`, `crate::host_providers`).
 */
interface Target {
  /** The linked host's id; undefined for this computer. */
  host?: string;
  /** Where a key is kept, in a sentence: "this computer", or the host's name. */
  where: string;
  providers: ProviderConfig[];
  /** The list as it stands now, past any save still on its way. */
  now(): ProviderConfig[];
  save(providers: ProviderConfig[]): Promise<void>;
  check(provider: ProviderConfig): Promise<CheckResult>;
}

const localTarget = (providers: ProviderConfig[]): Target => ({
  where: 'this computer',
  providers,
  now: () => appStore.get().config.providers,
  save: (list) => setConfig({ providers: list }),
  check: checkProvider,
});

/** What `host_providers` answers: the host's providers as windows see them, and its name. */
interface HostProviders {
  providers: ProviderConfig[];
  computer?: string;
}

/** The last list each linked host showed, kept across visits so a page opens on it at once. */
const hostLists = new Map<string, HostProviders>();

/**
 * A linked host's providers: the last list it showed at once, then its answer. A save shows at
 * once too, a stored key only as `token`, and is taken back if the host refuses it.
 */
function useHostProviders(host: string | undefined, name: string, saved: () => void) {
  const [list, setList] = useState<HostProviders | null>(() =>
    host ? (hostLists.get(host) ?? null) : null,
  );
  const [failed, setFailed] = useState(false);
  const [asked, setAsked] = useState(0);
  const current = useRef<ProviderConfig[]>(list?.providers ?? []);
  // The page remounts for another host (`ProvidersFor`), so this is the host it was made for.
  const shown = useRef(host);
  useEffect(() => {
    if (!host) return;
    let live = true;
    backend<HostProviders>('host_providers', { host }).then(
      (answer) => {
        if (!live || !Array.isArray(answer?.providers)) return;
        hostLists.set(host, answer);
        current.current = answer.providers;
        setList(answer);
        setFailed(false);
      },
      (error: unknown) => {
        console.debug('providers: reading a linked host’s failed', error);
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [host, asked]);
  if (!host) return { target: null, failed: false, retry: () => {} };
  const retry = () => {
    setFailed(false);
    setAsked((count) => count + 1);
  };
  if (!list) return { target: null, failed, retry };
  const target: Target = {
    host,
    where: name || list.computer || 'that computer',
    providers: list.providers,
    now: () => current.current,
    save: async (providers) => {
      const before = current.current;
      current.current = withoutKeys(providers);
      setList((shown) => shown && { ...shown, providers: current.current });
      try {
        const answer = await backend<HostProviders>('host_providers_save', { host, providers });
        if (Array.isArray(answer?.providers)) {
          hostLists.set(host, answer);
          current.current = answer.providers;
          if (shown.current === host) setList(answer);
        }
        saved();
      } catch (error) {
        current.current = before;
        if (shown.current === host) setList((shown) => shown && { ...shown, providers: before });
        throw error;
      }
    },
    check: async (provider) => {
      const answer = await backend<CheckResult>('check_provider', { provider, host });
      if (!answer || (!Array.isArray(answer.models) && !answer.error))
        throw new Error(`${name} sent no answer to check_provider`);
      return answer;
    },
  };
  return { target, failed, retry };
}

/**
 * Saves the provider list on `target`: `null` once saved, else why not, in the words of the
 * computer that refused it, for the form it came from to show.
 */
async function saveProviders(target: Target, providers: ProviderConfig[]): Promise<string | null> {
  try {
    await target.save(providers);
    return null;
  } catch (error) {
    console.debug('providers: saving failed', error);
    const why = errorText(error).replace(LINK_PREFIX, '').trim();
    const what = target.host ? `Couldn’t save it on ${target.where}` : 'Couldn’t save it';
    return why ? `${what}: ${why}` : `${what}. Try again.`;
  }
}

/**
 * Settings › Models' providers, with the computer they are for picked first once another
 * computer runs threads for you: this one, or a linked host, whose keys are then kept there.
 */
export function ProvidersFor() {
  const { hosts, host, name, waking, choose } = useSettingsHost('host_providers');
  return (
    <>
      <HostPicker
        hosts={hosts}
        value={host ?? ''}
        waking={waking}
        label="Providers on"
        onChange={choose}
      />
      <Providers host={host} hostName={name} key={host ?? ''} />
    </>
  );
}

/**
 * Settings › Models, its first half: the providers this computer has, one card a provider (one
 * a sign-in, for the providers one account adds), and the ones to add, each connected in place:
 * a key checked by listing models before it is saved, a sign-in in the browser, a server on this
 * computer, or any OpenAI-style URL.
 *
 * `firstRun` is the same, as the first run's model step shows it (`FirstRun.tsx`): what is ready
 * on this computer first, found by asking each local preset for its models, then the providers to
 * sign in to or bring a key for, and every other one behind "Every provider".
 */
export function Providers({
  firstRun = false,
  host,
  hostName = '',
}: {
  firstRun?: boolean;
  /** A linked host whose providers to show instead of this computer's. */
  host?: string;
  hostName?: string;
} = {}) {
  const config = useApp((state) => state.config);
  const threads = useApp((state) => state.threads);
  const catalog = useModelCatalog(config, host);
  const remote = useHostProviders(host, hostName, () => void catalog.refetch());
  const target = host ? remote.target : localTarget(config.providers);
  const canCheck = useContext(DaemonCapabilities).includes('check_provider') || !!host;
  const presets = usePresets((error) => console.debug('providers: no presets', error));
  const offers = useAddable(presets);
  // A sign-in in the browser comes back to this computer's loopback, so another computer's
  // accounts are signed in there (or by this computer's linked sign-in), not from this page.
  const addable = host
    ? offers.addable?.filter((preset) => preset.connect !== 'sign-in' && !preset.oauth)
    : offers.addable;
  const chatgptOffered = host ? false : offers.chatgptOffered;
  const chatgpt = useChatgpt(chatgptOffered === true);
  const [opened, setOpened] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [fresh, setFresh] = useState<string | null>(null);
  // Sign-ins added here and not finished: Cancel takes the providers back too.
  const [unfinished, setUnfinished] = useState<ReadonlySet<string>>(new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const fail = (id: string) => (message: string) =>
    setErrors((current) => ({ ...current, [id]: message }));
  const clear = (id: string) =>
    setErrors((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });

  const listed = target?.providers ?? [];
  const groups = providerGroups(listed);
  const signIns = config.signIns ?? {};
  const taken = new Set(listed.map((provider) => provider.preset).filter(Boolean));
  const offered = (addable ?? []).filter(
    (preset) => preset.connect === 'custom' || !taken.has(preset.id),
  );
  const again = (addable ?? []).filter(
    (preset) => taken.has(preset.id) && (preset.connect === 'key' || !!preset.oauth),
  );
  const custom = offered.find((preset) => preset.connect === 'custom');
  const named = offered.filter((preset) => preset !== custom);
  const featured = named.filter((preset) => FEATURED.has(preset.id)).sort(byName);
  const rest = [...named.filter((preset) => !FEATURED.has(preset.id)), ...again].sort(byName);
  // A development build made without ChatGPT's sign-in says how to build it in.
  const chatgptLeftOut = !host && import.meta.env.DEV && chatgptOffered === false;
  // At first run, what this computer runs already: its local presets that list models.
  const here = useReadyHere(
    firstRun ? named.filter((preset) => preset.connect === 'local') : [],
    canCheck,
  );

  /** Adds `added` after the providers there are, opened and lit; true once saved. */
  const keep = async (added: ProviderConfig[], key: string) => {
    if (!target) return 'Couldn’t save it. Try again.';
    clear(key);
    const refused = await saveProviders(target, [...target.now(), ...added]);
    if (refused) return refused;
    setAdding(null);
    setFresh(added[0]?.id ?? null);
    return null;
  };
  /** Checks `added` by listing their models: the reason one fails, or `null` when all list. */
  const check = async (added: ProviderConfig[], local: boolean): Promise<string | null> => {
    if (!canCheck || !target) return null;
    try {
      const results = await Promise.all(added.map((provider) => target.check(provider)));
      const failed = results.find((result) => result.error !== undefined);
      if (failed?.error === undefined) return null;
      const first = added[0];
      return problemText(failed.error, {
        name: first.name || first.id,
        baseUrl: first.baseUrl,
        local,
      });
    } catch (error) {
      console.debug('providers: checking failed', error);
      return host
        ? `River Pilot couldn’t check it on ${target.where}. Try again.`
        : 'River Pilot couldn’t check it. Try again.';
    }
  };
  /** Adds a sign-in preset's providers and its sign-in, then signs in. */
  const signInTo = async (preset: ProviderPreset) => {
    if (!target) return;
    clear(preset.id);
    const current = target.now();
    const account = presetAccount(preset, current);
    const added = withPreset(
      preset,
      fromPreset(
        preset,
        current,
        { account },
        accountLabels(preset, account, appStore.get().config.signIns ?? {}),
      ),
    );
    const signIn = account ? presetSignIn(preset, account, added[0]?.name || account) : undefined;
    if (signIn && account) {
      try {
        await setConfig({ signIns: { [account]: signIn } });
      } catch (error) {
        console.debug('providers: saving the sign-in failed', error);
        fail(preset.id)('Couldn’t set up the sign-in. Try again.');
        return;
      }
    }
    const refused = await keep(added, preset.id);
    if (refused) return fail(preset.id)(refused);
    if (added[0]) setUnfinished((current) => new Set(current).add(added[0].id));
  };

  /** One provider's card, or one sign-in's providers' card. */
  const cardOf = (group: ProviderConfig[], at: number) => {
    if (!target) return null;
    const lead = group[0];
    /** Saves `providers`, saying on this card why not; true once saved. */
    const save = async (providers: ProviderConfig[]) => {
      const refused = await saveProviders(target, providers);
      if (refused) fail(lead.id)(refused);
      return !refused;
    };
    const account = signInOf(lead);
    const card = {
      group,
      preset: presets?.find((preset) => preset.id === lead.preset),
      mark: markPreset(lead, presets),
      catalog,
      open: opened === lead.id,
      fresh: fresh === lead.id,
      using: host
        ? threads.filter(
            (thread) =>
              !thread.deleted &&
              thread.placement !== 'retired' &&
              thread.host === host &&
              group.some(({ id }) => thread.model.startsWith(`${id}/`)),
          ).length
        : threadsUsing(
            group.map(({ id }) => id),
            threads,
          ).length,
      place: { at, of: groups.length },
      canCheck,
      check: target.check,
      where: target.where,
      unfinished: unfinished.has(lead.id),
      onToggle: () => setOpened((id) => (id === lead.id ? null : lead.id)),
      onFinished: () =>
        setUnfinished((current) => {
          const next = new Set(current);
          next.delete(lead.id);
          return next;
        }),
      onRemove: () => {
        if (opened === lead.id) setOpened(null);
        setUnfinished((current) => {
          const next = new Set(current);
          next.delete(lead.id);
          return next;
        });
        return save(target.now().filter((provider) => !group.some(({ id }) => id === provider.id)));
      },
      onMove: (by: number) => {
        const order = providerGroups(target.now());
        const from = order.findIndex((each) => each[0].id === lead.id);
        if (from < 0) return;
        const [moved] = order.splice(from, 1);
        order.splice(from + by, 0, moved);
        void save(order.flat());
      },
      onReplace: (provider: ProviderConfig) => {
        clear(lead.id);
        return saveProviders(
          target,
          target.now().map((each) => (each.id === provider.id ? provider : each)),
        );
      },
      error: errors[lead.id],
    };
    if (account && host)
      return (
        <ProviderCard
          key={lead.id}
          {...card}
          note={`Its account is signed in on ${target.where}, or by this computer’s linked sign-in.`}
        />
      );
    if (account === 'chatgpt')
      return <AccountCard key={lead.id} {...card} account={chatgpt} label="ChatGPT" />;
    if (account)
      return (
        <SignInCard
          key={lead.id}
          {...card}
          accountId={account}
          label={signIns[account]?.name || card.preset?.name || account}
          setUp={!!signIns[account]}
          repair={
            card.preset?.oauth
              ? () =>
                  void setConfig({
                    signIns: {
                      [account]: presetSignIn(card.preset!, account, lead.name || account),
                    },
                  }).catch(reportUnscoped)
              : undefined
          }
        />
      );
    return <ProviderCard key={lead.id} {...card} />;
  };

  const addRow = (preset: ProviderPreset) => (
    <AddRow
      key={`${preset.id}${taken.has(preset.id) ? ':again' : ''}`}
      preset={preset}
      again={taken.has(preset.id)}
      open={adding === preset.id}
      error={errors[preset.id]}
      canCheck={canCheck}
      current={() => target?.now() ?? []}
      onOpen={() => {
        clear(preset.id);
        if (preset.connect === 'sign-in') void signInTo(preset);
        else setAdding(preset.id);
      }}
      onClose={() => setAdding(null)}
      onCheck={check}
      onKeep={(added) => keep(added, preset.id)}
      onError={fail(preset.id)}
    />
  );

  const customRow = custom && (
    <AddRow
      preset={custom}
      open={adding === custom.id}
      error={errors[custom.id]}
      canCheck={canCheck}
      current={() => target?.now() ?? []}
      onOpen={() => {
        clear(custom.id);
        setAdding(custom.id);
      }}
      onClose={() => setAdding(null)}
      onCheck={check}
      onKeep={(added) => keep(added, custom.id)}
      onError={fail(custom.id)}
    />
  );

  if (firstRun) {
    const ready = here.presets.filter((preset) => here.found[preset.id]?.state === 'ready');
    const looking = here.presets.some((preset) => !here.found[preset.id]);
    const elsewhere = named.filter(
      (preset) => !ready.includes(preset) && (preset.connect !== 'local' || all),
    );
    const toSignIn = elsewhere.filter((preset) => FEATURED.has(preset.id)).sort(byName);
    const others = [...elsewhere.filter((preset) => !FEATURED.has(preset.id)), ...again].sort(
      byName,
    );
    return (
      <>
        {groups.length > 0 && <Group title="Connected">{groups.map(cardOf)}</Group>}
        {addable && (
          <>
            {canCheck && (ready.length > 0 || looking) && (
              <Group title="Ready on this computer" aside="Nothing to sign in to">
                {ready.map((preset) => (
                  <HereRow
                    key={preset.id}
                    preset={preset}
                    models={here.found[preset.id]?.models ?? 0}
                    error={errors[preset.id]}
                    onUse={async () => {
                      const added = fromPreset(preset, target?.now() ?? [], {});
                      const refused = await keep(withPreset(preset, added), preset.id);
                      if (refused) fail(preset.id)(refused);
                    }}
                  />
                ))}
                {looking && !ready.length && (
                  <div className="ord srow conn fr-look" role="status">
                    <span className="spin sm" aria-hidden="true" />
                    <small>Looking for Claude Code, Ollama and LM Studio on this computer…</small>
                  </div>
                )}
              </Group>
            )}
            {canCheck && !looking && !ready.length && !all && (
              <p className="fr-none">
                <Icon name="laptop" size={14} />
                <span>
                  No Claude Code, Ollama or LM Studio on this computer yet. Sign in below, or start
                  Ollama or LM Studio and pick it under{' '}
                  <button className="link" type="button" onClick={() => setAll(true)}>
                    Every provider
                  </button>
                  .
                </span>
              </p>
            )}
            <Group
              title={ready.length ? 'Or sign in, or add a key' : 'Sign in, or add a key'}
              aside={
                all ? undefined : (
                  <button className="link" type="button" onClick={() => setAll(true)}>
                    Every provider
                  </button>
                )
              }
            >
              {toSignIn.map(addRow)}
              {chatgptLeftOut && <ChatgptNotBuilt />}
              {all && others.map(addRow)}
              {all && customRow}
            </Group>
          </>
        )}
      </>
    );
  }

  if (!target)
    return (
      <div className="box conn-empty">
        <div className="bx">
          {remote.failed ? (
            <p role="status">
              {hostName || 'That computer'} didn’t send its providers.{' '}
              <button className="link" type="button" onClick={remote.retry}>
                Try again
              </button>
            </p>
          ) : (
            <p className="conn-wait" aria-busy="true">
              <span className="spin sm" />
              Asking {hostName || 'that computer'} for its providers
            </p>
          )}
        </div>
      </div>
    );

  return (
    <>
      {groups.length ? (
        <Group
          title={host ? `Providers on ${target.where}` : 'Your providers'}
          aside={`${groups.length} connected`}
        >
          {groups.map(cardOf)}
        </Group>
      ) : (
        <div className="box conn-empty">
          <div className="bx">
            <p>
              <b>{host ? `No providers on ${target.where} yet.` : 'No providers yet.'}</b> Add one
              to choose the models {host ? 'its' : 'your'} threads use. River Pilot asks each for
              its models before anything is saved.
            </p>
          </div>
        </div>
      )}
      {addable && (
        <Group title={groups.length ? 'Add another' : 'Connect one'}>
          {featured.map(addRow)}
          {chatgptLeftOut && <ChatgptNotBuilt />}
          {all && rest.map(addRow)}
          {!all && rest.length > 0 && (
            <div className="ord srow conn" data-add="more">
              <div className="pa-top">
                <span className="tile" aria-hidden="true">
                  <Icon name="plus" size={15} />
                </span>
                <div>
                  <b>More providers</b>
                  <small>{moreLine(rest, !!custom)}</small>
                </div>
              </div>
              <button className="btn sm ring" type="button" onClick={() => setAll(true)}>
                Show all
              </button>
            </div>
          )}
          {customRow}
        </Group>
      )}
    </>
  );
}

/** What a local preset answered at first run: the models it lists, or none to use. */
interface Here {
  state: 'ready' | 'absent';
  models: number;
}

/**
 * Asks each of `presets`, servers and programs on this computer, for its models once, as the
 * first run opens: those that list some are ready to use as they are.
 */
function useReadyHere(presets: readonly ProviderPreset[], canCheck: boolean) {
  const [found, setFound] = useState<Record<string, Here>>({});
  const asked = useRef(presets);
  // Kept current before the asking below runs, which reads it.
  useEffect(() => {
    asked.current = presets;
  });
  const ids = presets.map((preset) => preset.id).join(' ');
  useEffect(() => {
    if (!canCheck || !ids) return;
    let live = true;
    for (const preset of asked.current) {
      const providers = withPreset(preset, fromPreset(preset, [], {}));
      const answer = (here: Here) => {
        if (live) setFound((current) => ({ ...current, [preset.id]: here }));
      };
      void Promise.all(providers.map((provider) => checkProvider(provider))).then(
        (results) => {
          const failed = results.find((result) => result.error !== undefined)?.error;
          const models = results.reduce((total, result) => total + (result.models?.length ?? 0), 0);
          if (failed === undefined && models > 0) answer({ state: 'ready', models });
          else answer({ state: 'absent', models: 0 });
        },
        (error: unknown) => {
          console.debug('first run: asking a local preset for its models failed', error);
          answer({ state: 'absent', models: 0 });
        },
      );
    }
    return () => {
      live = false;
    };
  }, [ids, canCheck]);
  return { presets, found };
}

/** A server or program on this computer that lists models: Use adds it as it is. */
function HereRow({
  preset,
  models,
  error,
  onUse,
}: {
  preset: ProviderPreset;
  models: number;
  error?: string;
  onUse(): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const tile = <ProviderTile name={preset.name} preset={preset} />;
  return (
    <div className="ord srow conn fr-here" data-add={preset.id}>
      <div className="pa-top">
        {tile}
        <div>
          <b>{preset.name}</b>
          <small>
            {preset.description} {modelCount(models)} here.
          </small>
          {error && (
            <small className="conn-err" role="status">
              {error}
            </small>
          )}
        </div>
      </div>
      <button
        className="btn sm ring"
        type="button"
        aria-label={`Use ${preset.name}`}
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void onUse().finally(() => setBusy(false));
        }}
      >
        {busy ? <span className="spin sm" /> : 'Use'}
      </button>
    </div>
  );
}

/**
 * ChatGPT's sign-in, which Codex uses, in a development build made without it: how to build it
 * in. Release builds leave the sign-in out without a word (docs/building.md).
 */
function ChatgptNotBuilt() {
  return (
    <div className="ord srow conn is-off" data-add="chatgpt">
      <div className="pa-top">
        <span className="tile" aria-hidden="true">
          <Icon name="lock" size={15} />
        </span>
        <div>
          <b>ChatGPT</b>
          <small>
            Signing in with ChatGPT, as Codex does, isn’t in this build. Add{' '}
            <span className="mono">RIVER_PILOT_PROVIDER_SIGNIN=openai</span> to{' '}
            <span className="mono">.env.local</span> at the repository root, then build again.
          </small>
        </div>
      </div>
    </div>
  );
}

/** `added`, each marked as `preset`'s, as the host marks a preset's providers. */
const withPreset = (preset: ProviderPreset, added: ProviderConfig[]) =>
  added.map((provider) => (provider.preset ? provider : { ...provider, preset: preset.id }));

/** "Google, DeepSeek, Groq and 6 more, or any OpenAI-style URL". */
function moreLine(rest: readonly ProviderPreset[], custom: boolean): string {
  const names = [...new Set(rest.map((preset) => preset.name))];
  const shown = names.slice(0, 5);
  const others = names.length - shown.length;
  const list = others > 0 ? `${shown.join(', ')} and ${others} more` : joinAnd(shown);
  return custom ? `${list}, or any OpenAI-style URL` : list;
}

function joinAnd(words: readonly string[]): string {
  return words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words.join('');
}

interface CardProps {
  group: ProviderConfig[];
  preset: ProviderPreset | undefined;
  /** The preset whose mark its tile shows. */
  mark: ProviderPreset | undefined;
  catalog: ReturnType<typeof useModelCatalog>;
  open: boolean;
  fresh: boolean;
  /** Threads whose model it serves, which removing it leaves without one. */
  using: number;
  place: { at: number; of: number };
  canCheck: boolean;
  /** Lists a provider's models with the key typed, on the computer it's for. */
  check(provider: ProviderConfig): Promise<CheckResult>;
  /** The computer it's kept on: "this computer", or a linked host's name. */
  where: string;
  /** A sign-in added here that has not finished: Cancel takes its providers back. */
  unfinished: boolean;
  error?: string;
  onToggle(): void;
  onFinished(): void;
  onRemove(): Promise<boolean>;
  onMove(by: number): void;
  /** Why the change was refused, or `null` once it is saved. */
  onReplace(provider: ProviderConfig): Promise<string | null>;
}

/** An OAuth account's card, with the account's state. */
function SignInCard({
  accountId,
  setUp,
  repair,
  ...card
}: CardProps & { accountId: string; label: string; setUp: boolean; repair?: () => void }) {
  const account = useSignIn(accountId, setUp);
  if (!setUp)
    return (
      <ProviderCard
        {...card}
        status={{ text: 'Sign-in not set up', tone: 'warn' }}
        action={
          repair ? (
            <button className="btn sm pri" type="button" onClick={repair}>
              Set up sign-in
            </button>
          ) : undefined
        }
        note={repair ? undefined : 'Its sign-in is missing. Remove it and add it again.'}
      />
    );
  return <AccountCard {...card} account={account} />;
}

/**
 * A sign-in's card: Sign in while signed out, the browser's progress while signing in (a
 * sign-in added here begins on its own), and Sign out once in.
 */
function AccountCard({
  account,
  label,
  unfinished,
  onFinished,
  onRemove,
  ...card
}: CardProps & { account: ChatgptAccount; label: string }) {
  const { status, phase, act } = account;
  const begun = useRef(false);
  const [canceling, setCanceling] = useState(false);
  const signedIn = !!status?.signedIn && status.ready && !status.requiresReauth;
  // A sign-in added here begins as soon as its account answers.
  useEffect(() => {
    if (!unfinished || begun.current || !status) return;
    begun.current = true;
    if (!status.signedIn || status.requiresReauth) void act('begin');
  }, [unfinished, status, act]);
  useEffect(() => {
    if (unfinished && signedIn) onFinished();
  }, [unfinished, signedIn, onFinished]);
  const pending = !!status?.pending || phase === 'begin';
  const cancel = async () => {
    setCanceling(true);
    const canceled = await act('cancel');
    if (canceled && unfinished) await onRemove();
    setCanceling(false);
  };
  const failure = !pending && phase === null ? account.error || status?.error || '' : '';
  return (
    <ProviderCard
      {...card}
      unfinished={unfinished}
      onFinished={onFinished}
      onRemove={onRemove}
      status={
        canceling
          ? { text: 'Canceling the sign-in…', tone: 'quiet' }
          : pending
            ? {
                text: status?.awaitingCode
                  ? `Sign in on the ${label} page, then paste its code`
                  : phase === 'begin' || !status?.pending
                    ? 'Opening your browser…'
                    : `Finish signing in to ${label} in your browser`,
                tone: 'quiet',
                busy: true,
              }
            : rowStatus(card.group, card.catalog, account)
      }
      account={{ status, signedIn, label }}
      error={card.error || (failure ? `Couldn’t sign in to ${label}. Try again.` : undefined)}
      action={
        canceling ? undefined : pending ? (
          <button className="btn sm ghost" type="button" onClick={() => void cancel()}>
            Cancel
          </button>
        ) : status && !status.unavailable && (!status.signedIn || status.requiresReauth) ? (
          <button
            className="btn sm pri"
            type="button"
            disabled={phase !== null}
            onClick={() => void act('begin')}
          >
            {status.signedIn ? 'Sign in again' : 'Sign in'}
          </button>
        ) : undefined
      }
      onSignOut={signedIn ? () => void act('sign_out') : undefined}
      awaitingCode={
        status?.awaitingCode && account.perform
          ? (code) => void account.perform?.('code_finish', code)
          : undefined
      }
    />
  );
}

/** One provider, or one sign-in's providers: where it stands, its models, its key, and Remove. */
function ProviderCard({
  group,
  preset,
  mark,
  catalog,
  open,
  fresh,
  using,
  place,
  canCheck,
  check,
  where,
  error,
  status: given,
  action,
  note,
  account,
  onToggle,
  onRemove,
  onMove,
  onReplace,
  onSignOut,
  awaitingCode,
}: CardProps & {
  status?: RowStatus & { busy?: boolean };
  action?: ReactNode;
  note?: string;
  account?: { status: ChatgptStatus | null; signedIn: boolean; label: string };
  onSignOut?: () => void;
  awaitingCode?: (code: string) => void;
}) {
  const highlight = useContext(SettingsContext);
  const lead = group[0];
  const name = account?.label || lead.name || lead.id;
  const program = lead.api === 'claude-code';
  const local = preset?.connect === 'local';
  const status: RowStatus & { busy?: boolean } =
    given ?? rowStatus(group, catalog, undefined, local);
  const list = 'list' in catalog ? catalog.list : undefined;
  const models = groupModels(group, list);
  const [removing, setRemoving] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [allModels, setAllModels] = useState(false);
  const [code, setCode] = useState('');
  const lit = highlight === 'providers' ? ' is-hi' : fresh ? ' is-new' : '';
  const keyed = !signInOf(lead) && !program && lead.credential !== 'none';
  const problem = status.error && problemText(status.error, { name, baseUrl: lead.baseUrl, local });

  if (removing)
    return (
      <div className="ord srow conn is-ask" data-provider={lead.id} data-setting="providers">
        <div className="pa-top">
          <ProviderTile name={name} preset={mark} />
          <div>
            <b>Remove {name}?</b>
            <small>
              {using > 0
                ? `${using === 1 ? 'A thread uses' : `${using} threads use`} its models, and ${using === 1 ? 'needs' : 'need'} another model after.`
                : 'Its models leave the model picker. You can add it again any time.'}
            </small>
          </div>
        </div>
        <div className="acts">
          <button className="btn sm ghost" type="button" onClick={() => setRemoving(false)}>
            Cancel
          </button>
          <button
            className="btn sm pri danger"
            type="button"
            onClick={() => {
              setRemoving(false);
              void onRemove();
            }}
          >
            Remove
          </button>
        </div>
      </div>
    );

  const shown = allModels ? models : models.slice(0, MODELS_SHOWN);
  return (
    <div
      className={`ord srow conn${open ? ' is-open' : ''}${lit}`}
      data-provider={lead.id}
      data-setting="providers"
      data-tone={status.tone}
    >
      <div className="pa-top">
        <ProviderTile name={name} preset={mark} />
        <div>
          <b>{name}</b>
          <small>
            <StatusDot tone={status.tone} text={status.text} busy={status.busy} />
            {status.text || describe(lead, models.length)}
          </small>
          {(error || problem) && (
            <small className="conn-err" role="status">
              {error || problem}
            </small>
          )}
          {note && <small className="muted">{note}</small>}
        </div>
      </div>
      <span className="ctl2">
        {action}
        <button
          className="sq-btn sm"
          type="button"
          aria-expanded={open}
          aria-label={`${open ? 'Hide' : 'Show'} ${name}’s settings`}
          onClick={onToggle}
        >
          <Icon name={open ? 'up' : 'down'} size={15} />
        </button>
      </span>
      {awaitingCode && (
        <form
          className="keyrow"
          onSubmit={(event) => {
            event.preventDefault();
            if (code.trim()) awaitingCode(code.trim());
          }}
        >
          <label className="key">
            <Icon name="key" size={15} />
            <input
              value={code}
              placeholder="Paste the code"
              aria-label={`${name} sign-in code`}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setCode(event.target.value)}
            />
          </label>
          <button className="btn sm pri" type="submit" disabled={!code.trim()}>
            Finish sign-in
          </button>
        </form>
      )}
      {open && (
        <div className="conn-d">
          {models.length > 0 && (
            <div className="conn-tools">
              <p>
                <b>Models</b>
                <span className="n">{models.length}</span>
                <span>In the model picker</span>
              </p>
              <div className="chips">
                {shown.map((model) => (
                  <span key={model.id} className="chip mono" title={model.id}>
                    {modelParts(list, model.id).name}
                  </span>
                ))}
                {!allModels && models.length > shown.length && (
                  <button className="chip more" type="button" onClick={() => setAllModels(true)}>
                    {models.length - shown.length} more
                  </button>
                )}
              </div>
            </div>
          )}
          {keyed &&
            (replacing ? (
              <KeyForm
                title={name}
                placeholder="Paste the new key"
                submitLabel="Check key"
                onCancel={() => setReplacing(false)}
                onSubmit={async (key) => {
                  const next = { ...lead, credential: credentialFrom(key), tokenId: undefined };
                  if (canCheck) {
                    try {
                      const answer = await check(next);
                      if (answer.error !== undefined)
                        return problemText(answer.error, { name, baseUrl: lead.baseUrl, local });
                    } catch (failure) {
                      console.debug('providers: checking failed', failure);
                      return 'River Pilot couldn’t check it. Try again.';
                    }
                  }
                  const refused = await onReplace(next);
                  if (refused) return refused;
                  setReplacing(false);
                  return null;
                }}
              />
            ) : (
              <div className="ord srow">
                <div>
                  <b>Key</b>
                  <small>{keyWhere(lead.credential, where)}</small>
                </div>
                <button className="btn sm ring" type="button" onClick={() => setReplacing(true)}>
                  {/^(env|file):/.test(lead.credential) ? 'Paste a key' : 'Replace key'}
                </button>
              </div>
            ))}
          {program && (
            <div className="ord srow">
              <div>
                <b>Signed in by Claude Code</b>
                <small>
                  River Pilot runs your own Claude Code and never sees its sign-in. Use its own
                  /login to change the account.
                </small>
              </div>
            </div>
          )}
          <button
            className="conn-adv"
            type="button"
            aria-expanded={advanced}
            onClick={() => setAdvanced((shown) => !shown)}
          >
            <Icon name={advanced ? 'down' : 'right'} size={13} stroke={2.2} />
            Advanced
          </button>
          {advanced && (
            <div className="conn-advb">
              <div className="ev-row">
                <span>{program ? 'Program' : 'Address'}</span>
                <small className="mono">{lead.baseUrl}</small>
              </div>
              <div className="ev-row">
                <span>Speaks</span>
                <small>{apiList(group)}</small>
              </div>
              <div className="ev-row">
                <span>Threads name its models</span>
                <small className="mono">
                  {group.length > 1 ? `${lead.id}/…, and ${group.length - 1} more` : `${lead.id}/…`}
                </small>
              </div>
              {place.of > 1 && (
                <div
                  className="ev-row"
                  title="A model named without its provider runs on the first provider that lists it"
                >
                  <span>Order</span>
                  <small>
                    {place.at + 1} of {place.of}
                  </small>
                  <button
                    className="sq-btn sm"
                    type="button"
                    aria-label={`Move ${name} up`}
                    disabled={place.at === 0}
                    onClick={() => onMove(-1)}
                  >
                    <Icon name="up" size={14} />
                  </button>
                  <button
                    className="sq-btn sm"
                    type="button"
                    aria-label={`Move ${name} down`}
                    disabled={place.at === place.of - 1}
                    onClick={() => onMove(1)}
                  >
                    <Icon name="down" size={14} />
                  </button>
                </div>
              )}
            </div>
          )}
          <div className="acts">
            {account && onSignOut && (
              <button className="btn sm ghost" type="button" onClick={onSignOut}>
                Sign out
              </button>
            )}
            {account?.status?.email && (
              <span className="muted">Signed in as {account.status.email}</span>
            )}
            <span className="grow" />
            <button className="btn sm ghost danger" type="button" onClick={() => setRemoving(true)}>
              Remove…
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** What a card says under its name when its status has nothing to say yet. */
function describe(provider: ProviderConfig, count: number): string {
  if (count) return modelCount(count);
  return provider.api === 'claude-code'
    ? 'Your own Claude Code on this computer'
    : hostOf(provider.baseUrl);
}

/** Where a provider's key comes from, in a few words. */
function keyWhere(credential: string, where: string): string {
  if (credential.startsWith('env:'))
    return `Read from ${credential.slice(4)} in the environment River Pilot started from.`;
  if (credential.startsWith('file:')) return `Read from ${credential.slice(5)}.`;
  return `Kept on ${where}, and never shown again.`;
}

/** The APIs a group's providers speak, as one line. */
function apiList(group: readonly ProviderConfig[]): string {
  return joinAnd([...new Set(group.map((provider) => API_LABELS[provider.api] ?? provider.api))]);
}

/** A status's mark: a dot by its tone, a spinner while something is under way. */
function StatusDot({
  tone,
  text,
  busy,
}: {
  tone: RowStatus['tone'];
  text: string;
  busy?: boolean;
}) {
  if (busy || (tone === 'quiet' && text.endsWith('…'))) return <span className="spin sm" />;
  if (tone === 'quiet') return null;
  return (
    <i className={`cdot${tone === 'warn' ? ' is-warn' : tone === 'error' ? ' is-bad' : ''}`} />
  );
}

/** A provider's tile: its preset's mark, a server for a custom one, else its first letter. */
function ProviderTile({ name, preset }: { name: string; preset?: ProviderPreset }) {
  return (
    <span className="tile" aria-hidden="true">
      {preset?.icon ? (
        <svg viewBox="0 0 24 24" width="16" height="16">
          <path d={preset.icon} fill="currentColor" />
        </svg>
      ) : preset?.connect === 'custom' ? (
        <Icon name="server" size={16} />
      ) : (
        name.trim().charAt(0).toUpperCase() || '?'
      )}
    </span>
  );
}

/**
 * A key typed in and checked: `onSubmit` answers why it was refused, or `null` once it is in.
 * The key stays in the field when it is refused, to fix.
 */
function KeyForm({
  title,
  placeholder,
  submitLabel,
  extra,
  onSubmit,
  onCancel,
}: {
  title: string;
  placeholder: string;
  submitLabel: string;
  extra?: ReactNode;
  onSubmit(key: string): Promise<string | null>;
  onCancel(): void;
}) {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (key.trim().length <= 8 || busy) return;
    setBusy(true);
    setError('');
    const refused = await onSubmit(key.trim());
    setBusy(false);
    if (refused) setError(refused);
  };
  return (
    <>
      <form className="keyrow" onSubmit={(event) => void submit(event)}>
        <label className="key">
          <Icon name="key" size={15} />
          <input
            type="password"
            value={key}
            placeholder={placeholder}
            aria-label={`${title} key`}
            spellCheck={false}
            autoComplete="off"
            autoFocus
            onChange={(event) => setKey(event.target.value)}
          />
        </label>
        <button className="btn sm pri" type="submit" disabled={key.trim().length <= 8 || busy}>
          {busy ? (
            <>
              <span className="spin sm" />
              Checking
            </>
          ) : (
            submitLabel
          )}
        </button>
        <button className="btn sm ghost" type="button" onClick={onCancel}>
          Cancel
        </button>
      </form>
      {error && (
        <small className="conn-err" role="status">
          {error}
        </small>
      )}
      {extra}
    </>
  );
}

const API_CHOICES: readonly (readonly [ProviderApi, string])[] = [
  ['chat', 'Chat Completions'],
  ['responses', 'Responses'],
  ['messages', 'Messages'],
];

/** One preset to add: its button, and the form it opens (a key, a server's address, or a URL). */
function AddRow({
  preset,
  again,
  open,
  error,
  canCheck,
  current,
  onOpen,
  onClose,
  onCheck,
  onKeep,
  onError,
}: {
  preset: ProviderPreset;
  again?: boolean;
  open: boolean;
  error?: string;
  canCheck: boolean;
  /** The providers there are on the computer it's added to. */
  current(): ProviderConfig[];
  onOpen(): void;
  onClose(): void;
  onCheck(added: ProviderConfig[], local: boolean): Promise<string | null>;
  /** Why they were refused, or `null` once they are saved. */
  onKeep(added: ProviderConfig[]): Promise<string | null>;
  onError(message: string): void;
}) {
  const highlight = useContext(SettingsContext);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState('');
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [api, setApi] = useState<ProviderApi>('chat');
  const [key, setKey] = useState('');
  const [unchecked, setUnchecked] = useState(false);
  const local = preset.connect === 'local';
  const custom = preset.connect === 'custom';
  const program = preset.providers[0]?.api === 'claude-code';
  const lit = highlight === 'providers-add' ? ' is-hi' : '';
  const title = custom ? 'Another provider' : preset.name;
  const tile = <ProviderTile name={title} preset={preset} />;
  const made = (choice: Parameters<typeof fromPreset>[2]) =>
    withPreset(preset, fromPreset(preset, current(), choice));
  /** Checks what `choice` adds and keeps it; why not, in the row. */
  const connect = async (choice: Parameters<typeof fromPreset>[2], force = false) => {
    const added = made(choice);
    setBusy(true);
    setRefused('');
    const problem = force ? null : await onCheck(added, local);
    if (problem) {
      setBusy(false);
      setRefused(problem);
      setUnchecked(custom);
      return problem;
    }
    const unsaved = await onKeep(added);
    setBusy(false);
    if (unsaved) setRefused(unsaved);
    return unsaved;
  };

  if (open && preset.connect === 'key') {
    const env = presetEnv(preset);
    const keyUrl = safeWebUrl(preset.keyUrl);
    return (
      <div
        className={`ord srow prov-add is-open${lit}`}
        data-add={preset.id}
        data-setting="providers-add"
      >
        <div className="pa-top">
          {tile}
          <div>
            <b>{again ? `Another ${preset.name} key` : preset.name}</b>
            <small>Paste a key. It’s checked by listing models before anything is saved.</small>
          </div>
        </div>
        <KeyForm
          title={preset.name}
          placeholder="Paste the key"
          submitLabel={canCheck ? 'Check key' : 'Add key'}
          onCancel={onClose}
          onSubmit={(typed) => connect({ key: typed })}
          extra={
            <span className="srow-note prov-links">
              {keyUrl && (
                <button className="link" type="button" onClick={() => openPage(keyUrl)}>
                  Make one at {hostOf(keyUrl)} ↗
                </button>
              )}
              {env && (
                <button
                  className="link"
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void connect({ env }).then((problem) => problem && onError(problem))
                  }
                >
                  Use {env} from the environment instead
                </button>
              )}
            </span>
          }
        />
        {error && (
          <small className="conn-err" role="status">
            {error}
          </small>
        )}
      </div>
    );
  }

  if (open && (custom || (local && !program))) {
    const address = url.trim() || (custom ? '' : (preset.providers[0]?.baseUrl ?? ''));
    const valid = /^https?:\/\/\S+/.test(address);
    const submit = (event: FormEvent) => {
      event.preventDefault();
      if (!valid || busy) return;
      void connect({
        baseUrl: address,
        name: name.trim() || undefined,
        api: custom ? api : undefined,
        key: key.trim() || undefined,
      });
    };
    return (
      <div
        className={`ord srow prov-add is-open${lit}`}
        data-add={preset.id}
        data-setting="providers-add"
      >
        <div className="pa-top">
          {tile}
          <div>
            <b>{title}</b>
            <small>
              {custom
                ? 'Any server with an OpenAI-style API. River Pilot asks it for its models before anything is saved.'
                : `${preset.name} didn’t answer at its usual address. Start it, or give the address it serves on.`}
            </small>
          </div>
        </div>
        <form onSubmit={submit}>
          <div className={`conn-form${custom ? '' : ' one'}`}>
            {custom && (
              <label>
                <span>Name</span>
                <input
                  className="fld"
                  value={name}
                  placeholder="My server"
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
            )}
            <label>
              <span>Address</span>
              <input
                className="fld mono"
                value={url}
                placeholder={custom ? 'https://example.com/v1' : preset.providers[0]?.baseUrl}
                spellCheck={false}
                autoComplete="off"
                autoFocus
                onChange={(event) => setUrl(event.target.value)}
              />
            </label>
            {custom && (
              <label>
                <span>Speaks</span>
                <Select<ProviderApi>
                  label="The API it speaks"
                  value={api}
                  options={API_CHOICES}
                  onChange={setApi}
                />
              </label>
            )}
          </div>
          {custom && (
            <label className="key conn-tok">
              <Icon name="key" size={15} />
              <input
                type="password"
                value={key}
                placeholder="Its key, if it takes one"
                aria-label="Key"
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => setKey(event.target.value)}
              />
            </label>
          )}
          {(refused || error) && (
            <small className="conn-err" role="status">
              {refused || error}
            </small>
          )}
          <div className="acts">
            <button className="btn sm pri" type="submit" disabled={!valid || busy}>
              {busy ? (
                <>
                  <span className="spin sm" />
                  Checking
                </>
              ) : custom ? (
                'Check and add'
              ) : (
                'Try again'
              )}
            </button>
            {unchecked && refused && !busy && (
              <button
                className="btn sm ghost"
                type="button"
                onClick={() =>
                  void connect(
                    {
                      baseUrl: address,
                      name: name.trim() || undefined,
                      api,
                      key: key.trim() || undefined,
                    },
                    true,
                  )
                }
              >
                Add it anyway
              </button>
            )}
            <button className="btn sm ghost" type="button" onClick={onClose}>
              Cancel
            </button>
          </div>
        </form>
      </div>
    );
  }

  const label =
    preset.connect === 'sign-in'
      ? again
        ? 'Sign in to another'
        : 'Sign in'
      : preset.connect === 'key'
        ? again
          ? 'Add another key'
          : 'Add key'
        : custom
          ? 'Add'
          : 'Connect';
  return (
    <div className={`ord srow conn${lit}`} data-add={preset.id} data-setting="providers-add">
      <div className="pa-top">
        {tile}
        <div>
          <b>{title}</b>
          <small>{preset.description}</small>
          {(refused || error) && (
            <small className="conn-err" role="status">
              {refused || error}
            </small>
          )}
        </div>
      </div>
      <button
        className="btn sm ring"
        type="button"
        disabled={busy}
        onClick={() => {
          setRefused('');
          // A server on this computer is tried at its usual address first.
          if (local) {
            void connect({}).then((problem) => {
              if (problem && !program) onOpen();
            });
            return;
          }
          onOpen();
        }}
      >
        {busy ? (
          <>
            <span className="spin sm" />
            Checking
          </>
        ) : (
          label
        )}
      </button>
    </div>
  );
}
