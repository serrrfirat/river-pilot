import { act } from '../../api';
import { fileHost, useHostDirectory } from '../../hosts';
import { useModelCatalog } from '../../model-catalog';
import { modelEfforts, modelParts } from '../../models';
import { reportUnscoped } from '../../report';
import type { Thread } from '../../types';
import { openSettings } from '../data/route';
import { useApp } from '../data/store';
import { Icon } from '../ui/icons';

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
  const config = useApp((state) => state.config);
  const name = modelParts(undefined, thread.model || config.defaultModel).name || 'No model';
  const effort = thread.effort || config.defaultEffort;
  return (
    <button
      className={`mdl${open ? ' is-on' : ''}`}
      type="button"
      aria-haspopup="menu"
      aria-expanded={open}
      aria-label={`Model: ${name}${effort ? `, ${effort} effort` : ''}. Change`}
      onClick={onClick}
    >
      <b>{name}</b>
      {effort && <span>{capitalize(effort)}</span>}
      <Icon name="down" size={12} stroke={2} />
    </button>
  );
}

/** The thread's model and effort, and the way to the default. */
export function ModelMenu({ thread, onDone }: { thread: Thread; onDone(): void }) {
  const config = useApp((state) => state.config);
  // Another computer's thread takes that computer's models; this one's, this window's.
  const host = useHostDirectory((hosts) => fileHost(thread, hosts));
  const catalog = useModelCatalog(config, host);
  const list = 'list' in catalog ? catalog.list : undefined;
  const models = list?.models ?? [];
  const current = thread.model || config.defaultModel;
  const efforts = modelEfforts(current, host);
  const effort = thread.effort || config.defaultEffort;
  const choose = (model: string, nextEffort: string) => {
    void act({ action: 'set_model', id: thread.id, model, effort: nextEffort }).catch(
      reportUnscoped,
    );
  };
  return (
    <div className="menu-pop mdl-pop" role="menu" aria-label="Model for this thread">
      <div className="mp-h">Model for this thread</div>
      <div className="mdl-list">
        {models.length ? (
          models.map((model) => {
            const parts = modelParts(list, model.id);
            const on = model.id === current;
            return (
              <button
                key={model.id}
                role="menuitemradio"
                aria-checked={on}
                type="button"
                onClick={() => {
                  choose(model.id, effort);
                  onDone();
                }}
              >
                <span className="mdl-t">
                  <b>{parts.name}</b>
                  <small>{parts.provider ?? model.providerName ?? ''}</small>
                </span>
                {on && <Icon name="check" size={15} stroke={2.4} />}
              </button>
            );
          })
        ) : (
          <p className="mp-empty">
            {'refreshing' in catalog && catalog.refreshing ? 'Loading models…' : 'No models yet.'}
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
                onClick={() => choose(current, each)}
              >
                {capitalize(each)}
              </button>
            ))}
          </div>
        </>
      )}
      <p className="mp-f">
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
      </p>
    </div>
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

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
