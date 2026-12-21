import {
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { fileHost, useHostDirectory } from '../../hosts';
import { useModelCatalog } from '../../model-catalog';
import { modelEffort, modelEfforts, modelParts, threadContextWindow } from '../../models';
import { retainedWindow, useWindowChoices, windowLabel, windowProviders } from '../../Palette';
import { reportUnscoped } from '../../report';
import type { Thread } from '../../types';
import { openSettings } from '../data/route';
import { actOnThread, useApp } from '../data/store';
import { Icon } from '../ui/icons';
import { effortWord } from '../ui/models';

/** The model list of the computer that runs `thread`: a linked host's, or this one's. */
function useThreadModels(thread: Pick<Thread, 'host'> | undefined) {
  const config = useApp((state) => state.config);
  const host = useHostDirectory((hosts) => fileHost(thread, hosts));
  const catalog = useModelCatalog(config, host);
  return { config, host, catalog, list: 'list' in catalog ? catalog.list : undefined };
}

/** The model and its effort, by Send: what this thread runs on. */
export function ModelButton({
  thread,
  open,
  onClick,
}: {
  thread: Thread;
  open: boolean;
  onClick(): void;
}) {
  const { config, host } = useThreadModels(thread);
  return (
    <ModelPill
      host={host}
      value={{
        model: thread.model || config.defaultModel,
        effort: thread.effort || config.defaultEffort,
        contextWindow: threadContextWindow(thread),
      }}
      open={open}
      onClick={onClick}
    />
  );
}

/** A model, its effort and its window, as a button that opens their chooser. */
export function ModelPill({
  host,
  value,
  open,
  onClick,
}: {
  host: string | undefined;
  value: ModelChoice;
  open: boolean;
  onClick(): void;
}) {
  const config = useApp((state) => state.config);
  const catalog = useModelCatalog(config, host);
  const list = 'list' in catalog ? catalog.list : undefined;
  const name = (value.model && modelParts(list, value.model).name) || 'No model';
  const { effort, contextWindow } = value;
  return (
    <button
      className={`mdl${open ? ' is-on' : ''}`}
      type="button"
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={`Model: ${name}${effort ? `, ${effort} effort` : ''}${contextWindow ? `, ${windowLabel(contextWindow)} context` : ''}. Change`}
      onClick={onClick}
    >
      <b>{name}</b>
      {effort && <span>{effortWord(effort)}</span>}
      {contextWindow ? <span>{windowLabel(contextWindow)}</span> : null}
      <Icon name="down" size={12} stroke={2} />
    </button>
  );
}

/** What a thread runs on: its model, the effort it thinks with, and the context window it keeps. */
export interface ModelChoice {
  model: string;
  effort: string;
  /** Tokens, or null for the model's own default. */
  contextWindow: number | null;
}

/** A list long enough to want a box to find a model in. */
const FIND_FROM = 8;

/**
 * Chooses a model, its effort and its context window, from the models of the
 * computer `host` names (this one when absent). It opens on the effort, a
 * slider under the level's name and the model, as Codex's does; the model
 * opens the list to pick another, which comes back to the slider. Each choice
 * is made at once; another model keeps the effort and window where it takes them.
 */
export function ModelChooser({
  label,
  host,
  value,
  onChoose,
  footer,
}: {
  label: string;
  host: string | undefined;
  value: ModelChoice;
  /** `done`: the choice is complete, so the chooser can close. */
  onChoose(choice: ModelChoice, done: boolean): void;
  footer?: ReactNode;
}) {
  const config = useApp((state) => state.config);
  const catalog = useModelCatalog(config, host);
  const list = 'list' in catalog ? catalog.list : undefined;
  // With no model yet there is no effort to set: the list comes first.
  const [view, setView] = useState<'effort' | 'models'>(value.model ? 'effort' : 'models');
  // A thread from before references named their provider keeps the bare model id: its
  // efforts are listed under the id the list gives it.
  const listed =
    value.model.includes('/') || !list
      ? value.model
      : (list.models.find((model) => model.id === value.model || model.model === value.model)?.id ??
        value.model);
  const efforts = modelEfforts(listed, host);
  const effort = modelEffort(listed, value.effort, host);
  const usual = modelEffort(listed, config.defaultEffort, host);
  const windows = useWindowChoices(config, value.model, host);
  const name = (value.model && modelParts(list, value.model).name) || 'No model';
  if (view === 'models')
    return (
      <ModelList
        label={label}
        host={host}
        value={value}
        back={value.model ? () => setView('effort') : undefined}
        onPick={(choice) => {
          onChoose(choice, false);
          setView('effort');
        }}
      />
    );
  return (
    <div className="menu-pop mdl-pop" role="dialog" aria-label={label}>
      <div className="eff-top">
        <div className="eff-now">
          <b
            className="eff-word"
            style={
              {
                '--at': efforts.length > 1 ? efforts.indexOf(effort) / (efforts.length - 1) : 0,
              } as CSSProperties
            }
          >
            {efforts.length ? effortWord(effort) : name}
          </b>
          <button
            className="eff-model"
            type="button"
            aria-label={`${name}. Choose another model`}
            onClick={() => setView('models')}
          >
            {efforts.length ? name : 'Choose another model'}
            <Icon name="right" size={13} stroke={2} />
          </button>
        </div>
        {efforts.length > 1 && effort !== usual && (
          <button
            className="sq-btn sm eff-reset"
            type="button"
            aria-label={`Back to ${effortWord(usual)}, the usual effort`}
            title={`Back to ${effortWord(usual)}`}
            onClick={() => onChoose({ ...value, effort: usual }, false)}
          >
            <Icon name="undo" size={14} />
          </button>
        )}
      </div>
      {efforts.length > 1 ? (
        <EffortSlider
          efforts={efforts}
          effort={effort}
          onChange={(next) => onChoose({ ...value, effort: next }, false)}
        />
      ) : (
        <p className="mp-empty">This model has no effort to set.</p>
      )}
      {effort === PERSISTENT && (
        <p className="eff-note">
          It keeps working on its own, for hours if the work needs it, and can use much more of your
          plan.
        </p>
      )}
      {windows.length > 1 && (
        <>
          <div className="mp-h">Context window</div>
          <div className="seg eff" role="radiogroup" aria-label="Context window">
            {windows.map((tokens, index) => {
              const on = (value.contextWindow ?? windows[0]) === tokens;
              return (
                <button
                  key={tokens}
                  className={on ? 'is-on' : ''}
                  role="radio"
                  aria-checked={on}
                  type="button"
                  title={index === 0 ? 'The model’s own default' : undefined}
                  onClick={() =>
                    onChoose({ ...value, contextWindow: index === 0 ? null : tokens }, false)
                  }
                >
                  {windowLabel(tokens)}
                </button>
              );
            })}
          </div>
        </>
      )}
      {footer && <p className="mp-f">{footer}</p>}
    </div>
  );
}

/** Codex's Persistent, the far end of the track where a model offers it: drawn as ∞. */
const PERSISTENT = 'persistent';

/**
 * The effort as a track: a native range, so arrows, Home and End move it a level, with the
 * level's fill behind the thumb. Each stop is a level the model takes.
 */
function EffortSlider({
  efforts,
  effort,
  onChange,
}: {
  efforts: readonly string[];
  effort: string;
  onChange(effort: string): void;
}) {
  const index = Math.max(0, efforts.indexOf(effort));
  const at = index / (efforts.length - 1);
  return (
    <div className="eff-track" style={{ '--at': at } as CSSProperties}>
      <i className="eff-fill" aria-hidden="true" />
      {efforts.map((each, stop) => (
        <i
          key={each}
          className={`eff-stop${stop <= index ? ' is-in' : ''}${each === PERSISTENT ? ' is-inf' : ''}`}
          style={{ '--stop': stop / (efforts.length - 1) } as CSSProperties}
          aria-hidden="true"
        >
          {each === PERSISTENT ? '∞' : null}
        </i>
      ))}
      <input
        type="range"
        min={0}
        max={efforts.length - 1}
        step={1}
        value={index}
        aria-label="Effort"
        aria-valuetext={effortWord(effort)}
        onChange={(event) => onChange(efforts[Number(event.target.value)] ?? effort)}
      />
    </div>
  );
}

/** The models to pick from, under their providers when more than one lists any. */
function ModelList({
  label,
  host,
  value,
  back,
  onPick,
}: {
  label: string;
  host: string | undefined;
  value: ModelChoice;
  back?: () => void;
  onPick(choice: ModelChoice): void;
}) {
  const config = useApp((state) => state.config);
  const catalog = useModelCatalog(config, host);
  const list = 'list' in catalog ? catalog.list : undefined;
  const models = useMemo(() => list?.models ?? [], [list]);
  const [query, setQuery] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const text = query.trim().toLowerCase();
  const shown = useMemo(
    () =>
      text
        ? models.filter((model) => {
            const parts = modelParts(list, model.id);
            return `${parts.name} ${parts.provider ?? ''} ${model.id}`.toLowerCase().includes(text);
          })
        : models,
    [models, list, text],
  );
  const groups = useMemo(() => {
    const byProvider = new Map<string, typeof shown>();
    for (const model of shown) {
      const provider = modelParts(list, model.id).provider ?? model.providerName ?? '';
      byProvider.set(provider, [...(byProvider.get(provider) ?? []), model]);
    }
    return [...byProvider];
  }, [shown, list]);
  // A thread from before references named their provider keeps the bare model id.
  const currentId =
    models.find((model) => model.id === value.model)?.id ??
    (value.model.includes('/')
      ? undefined
      : models.find((model) => model.model === value.model)?.id);
  const pick = (model: string) => {
    const contextWindow = retainedWindow(
      config,
      model,
      windowProviders(config, host, list),
      list,
      value.contextWindow,
    );
    onPick({ model, effort: modelEffort(model, value.effort, host), contextWindow });
  };
  const onFindKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && shown[0]) {
      event.preventDefault();
      pick(shown[0].id);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      listRef.current?.querySelector<HTMLElement>('button')?.focus();
    }
  };
  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const rows = [...(listRef.current?.querySelectorAll<HTMLElement>('button') ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    event.preventDefault();
    rows[Math.max(0, Math.min(rows.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))].focus();
  };
  return (
    <div className="menu-pop mdl-pop" role="dialog" aria-label={label}>
      <div className="mdl-head">
        {back && (
          <button
            className="sq-btn sm"
            type="button"
            aria-label="Back to the effort"
            onClick={back}
          >
            <Icon name="left" size={14} stroke={2} />
          </button>
        )}
        <span className="mp-h">{label}</span>
      </div>
      {models.length > FIND_FROM && (
        <label className="mdl-q">
          <Icon name="search" size={14} />
          <input
            value={query}
            placeholder="Find a model"
            aria-label="Find a model"
            spellCheck={false}
            autoFocus
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onFindKey}
          />
        </label>
      )}
      <div
        ref={listRef}
        className="mdl-list"
        role="radiogroup"
        aria-label="Model"
        onKeyDown={onListKey}
      >
        {shown.length ? (
          groups.map(([provider, each]) => (
            <div key={provider} role="presentation">
              {groups.length > 1 && provider && <div className="mdl-g">{provider}</div>}
              {each.map((model) => {
                const on = model.id === currentId;
                return (
                  <button
                    key={model.id}
                    role="radio"
                    aria-checked={on}
                    type="button"
                    onClick={() => pick(model.id)}
                  >
                    <span className="mdl-t">
                      <b>{modelParts(list, model.id).name}</b>
                      {groups.length < 2 && (
                        <small>
                          {modelParts(list, model.id).provider ?? model.providerName ?? ''}
                        </small>
                      )}
                    </span>
                    {on && <Icon name="check" size={15} stroke={2.4} />}
                  </button>
                );
              })}
            </div>
          ))
        ) : text ? (
          <p className="mp-empty">No model matches “{query.trim()}”.</p>
        ) : 'refreshing' in catalog && catalog.refreshing ? (
          <p className="mp-empty">Loading models…</p>
        ) : (
          <p className="mp-empty">
            No models yet.{' '}
            <button className="link" type="button" onClick={() => openSettings('models')}>
              Add a provider
            </button>
          </p>
        )}
      </div>
    </div>
  );
}

/** The thread's model, effort and context window, and the way to the default. */
export function ModelMenu({ thread, onDone }: { thread: Thread; onDone(): void }) {
  const { config, host, list } = useThreadModels(thread);
  const value: ModelChoice = {
    model: thread.model || config.defaultModel,
    effort: thread.effort || config.defaultEffort,
    contextWindow: threadContextWindow(thread),
  };
  return (
    <ModelChooser
      label="Model for this thread"
      host={host}
      value={value}
      onChoose={(choice, done) => {
        if (
          choice.model !== value.model ||
          choice.effort !== value.effort ||
          choice.contextWindow !== value.contextWindow
        )
          void actOnThread({ action: 'set_model', id: thread.id, ...choice }).catch(reportUnscoped);
        if (done) onDone();
      }}
      footer={
        <>
          New threads start on {modelParts(list, config.defaultModel).name || 'the default'}.{' '}
          <button
            className="link"
            type="button"
            onClick={() => {
              onDone();
              openSettings('models');
            }}
          >
            Change in Settings
          </button>
        </>
      }
    />
  );
}

/**
 * Retry under an answer: the same model, or any other the thread's computer offers. Each
 * runs in a fork, so the answer on screen stays where it is.
 */
export function RetryMenu({
  thread,
  onRetry,
}: {
  thread: Thread;
  /** Retries on `model`, or on the thread's own when absent. */
  onRetry(model?: string): void;
}) {
  const config = useApp((state) => state.config);
  const host = useHostDirectory((hosts) => fileHost(thread, hosts));
  const catalog = useModelCatalog(config, host);
  const list = 'list' in catalog ? catalog.list : undefined;
  const current = thread.model || config.defaultModel;
  const others = (list?.models ?? []).filter((model) => model.id !== current);
  return (
    <div className="menu-pop is-up retry-pop" role="menu" aria-label="Retry">
      <button role="menuitem" type="button" onClick={() => onRetry()}>
        <Icon name="refresh" size={15} />
        <span>
          Retry
          <small>{modelParts(list, current).name || 'Same model'}, a fresh answer</small>
        </span>
      </button>
      {others.length > 0 && <div className="mp-h">Retry with</div>}
      <div className="retry-list">
        {others.map((model) => {
          const parts = modelParts(list, model.id);
          return (
            <button key={model.id} role="menuitem" type="button" onClick={() => onRetry(model.id)}>
              <span className="dotm" aria-hidden="true" />
              <span>
                {parts.name}
                <small>{parts.provider ?? model.providerName ?? ''}</small>
              </span>
            </button>
          );
        })}
      </div>
      <p className="mp-f">Runs in a fork. This answer stays here.</p>
    </div>
  );
}
