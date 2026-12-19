import { useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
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
 * computer `host` names (this one when absent). Each choice is made at once;
 * picking a model keeps the effort and window where the new model takes them.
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
  /** `done`: a model was picked, so the chooser can close. */
  onChoose(choice: ModelChoice, done: boolean): void;
  footer?: ReactNode;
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
  // Under their providers' names when more than one provider lists models.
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
  const efforts = modelEfforts(value.model, host);
  const effort = modelEffort(value.model, value.effort, host);
  const windows = useWindowChoices(config, value.model, host);
  const pick = (model: string) => {
    const contextWindow = retainedWindow(
      config,
      model,
      windowProviders(config, host, list),
      list,
      value.contextWindow,
    );
    onChoose({ model, effort: modelEffort(model, value.effort, host), contextWindow }, true);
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
      <div className="mp-h">{label}</div>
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
        ) : (
          <p className="mp-empty">
            {text
              ? `No model matches “${query.trim()}”.`
              : 'refreshing' in catalog && catalog.refreshing
                ? 'Loading models…'
                : 'No models yet. Add a provider in Settings.'}
          </p>
        )}
      </div>
      {efforts.length > 0 && (
        <>
          <div className="mp-h">Effort</div>
          <div className="seg eff" role="radiogroup" aria-label="Effort">
            {efforts.map((each) => (
              <button
                key={each}
                className={each === effort ? 'is-on' : ''}
                role="radio"
                aria-checked={each === effort}
                type="button"
                onClick={() => onChoose({ ...value, effort: each }, false)}
              >
                {effortWord(each)}
              </button>
            ))}
          </div>
        </>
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
