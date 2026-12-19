import { memo, useCallback, useLayoutEffect, useRef, useState } from 'react';
import { act } from '../../api';
import { useComposerDraft, useComposerPosition } from '../../composerDrafts';
import { fileHost, useHostDirectory } from '../../hosts';
import { useModelCatalog } from '../../model-catalog';
import { modelEfforts, modelParts } from '../../models';
import { reportUnscoped } from '../../report';
import type { Thread } from '../../types';
import { sendDraft, stop } from '../data/actions';
import { isWorking } from '../data/model';
import { openSettings } from '../data/route';
import { useApp } from '../data/store';
import { useDismiss } from '../ui/dismiss';
import { Icon } from '../ui/icons';

const MAX_HEIGHT = 240;

/**
 * The message box: what the user types stays in the thread's draft, across
 * switches and restarts. Enter sends; while the thread works, Enter joins
 * its turn and Tab sends after it. The model and its effort sit by Send.
 */
export const Composer = memo(function Composer({
  thread,
  placeholder,
  focus = true,
}: {
  thread: Thread;
  placeholder: string;
  focus?: boolean;
}) {
  const fail = useCallback((error: unknown) => reportUnscoped(error), []);
  const [draft, update] = useComposerDraft(thread, fail);
  const box = useComposerPosition(thread.id, focus);
  const working = isWorking(thread);
  const [menu, setMenu] = useState<'model' | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  useDismiss(wrap, menu !== null, closeMenu);

  // The box grows with what is typed, up to a point, then scrolls.
  useLayoutEffect(() => fitHeight(box.current), [box, draft.text]);

  const empty = !draft.text.trim() && !draft.attachments.length;
  const submit = (delivery: 'steer' | 'queue') => {
    if (empty) return;
    sendDraft(thread, { delivery }).catch((error: unknown) => reportUnscoped(error));
  };

  return (
    <div className="cmp-wrap" ref={wrap}>
      {menu === 'model' && <ModelMenu thread={thread} onDone={closeMenu} />}
      <div className="composer v7">
        <textarea
          ref={box}
          value={draft.text}
          placeholder={placeholder}
          aria-label="Message"
          rows={1}
          onChange={(event) => {
            const text = event.target.value;
            update((current) => (current.text === text ? current : { ...current, text }));
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
              event.preventDefault();
              submit('steer');
            } else if (event.key === 'Tab' && !event.shiftKey && working && !empty) {
              event.preventDefault();
              submit('queue');
            }
          }}
        />
        <div className="cmp-bar">
          <span className="grow" />
          <ModelButton
            thread={thread}
            open={menu === 'model'}
            onClick={() => setMenu((current) => (current === 'model' ? null : 'model'))}
          />
          {working && empty ? (
            <button
              className="stop"
              type="button"
              aria-label="Stop the turn"
              title="Stop"
              onClick={() => void stop(thread.id).catch(fail)}
            >
              <Icon name="stop" size={14} stroke={2.2} />
            </button>
          ) : (
            <button
              className="send"
              type="button"
              aria-label={working ? 'Send into this turn' : 'Send'}
              title={working ? 'Send into this turn' : 'Send'}
              disabled={empty}
              onClick={() => submit('steer')}
            >
              <Icon name="up" size={16} stroke={2.2} />
            </button>
          )}
        </div>
      </div>
      <div className="cmp-line">
        {working ? (
          <span>Enter joins this turn · Tab sends after it</span>
        ) : (
          <span>Enter sends · ⇧Enter for a new line</span>
        )}
      </div>
    </div>
  );
});

function ModelButton({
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

function ModelMenu({ thread, onDone }: { thread: Thread; onDone(): void }) {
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

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Sizes the box to what is typed, up to `MAX_HEIGHT`, past which it scrolls. */
function fitHeight(element: HTMLTextAreaElement | null) {
  if (!element) return;
  element.style.height = '';
  element.style.height = `${Math.min(element.scrollHeight, MAX_HEIGHT)}px`;
}
