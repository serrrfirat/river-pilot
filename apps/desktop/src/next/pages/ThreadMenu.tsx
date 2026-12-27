import { useRef, useState, type ReactNode } from 'react';
import { act, workflow } from '../../api';
import { copyText } from '../../clipboard';
import { deletable } from '../../DeleteDialog';
import { useOwnerSupports } from '../../HostChip';
import { isLocal, useHostDirectory } from '../../hosts';
import { reportUnscoped } from '../../report';
import { busyStatus } from '../../threadMenu';
import { mentionToken } from '../../threadMentions';
import { localDateTime, sleepDeadline, sleepPreset } from '../../threadSleep';
import { showToast } from '../../Toast';
import type { Thread } from '../../types';
import { forkThread } from '../data/actions';
import {
  listed,
  thisComputer,
  useBackBlocked,
  useCarries,
  useCloud,
  type Destination,
} from '../data/cloud';
import { connectedProviders, useMachines } from '../data/machines';
import { titleOf } from '../data/model';
import { go, openSettings } from '../data/route';
import { actOnThread } from '../data/store';
import { useDismiss } from '../ui/dismiss';
import { Icon, type IconName } from '../ui/icons';
import { Sheet } from '../ui/Sheet';
import { CarrySheet } from './CarrySheet';
import { NewMachineSheet } from './NewMachineSheet';

type Asking = 'carry' | 'machine' | 'rename' | 'sleep' | 'kill' | 'delete';

/** Where a thread was going, once the machine it waited for failed to start. */
const GONE: Destination = {
  id: '',
  name: 'the cloud',
  blocked: 'The cloud machine didn’t start. Computers and phones in Settings says why',
};

/**
 * A thread's own settings and actions, in the "More" menu of its header:
 * renaming and forking it, whether it acts for you, sleeps or keeps going,
 * copying what names it, and stopping or deleting it. Its model, effort and
 * context window sit by Send, where you write to it.
 */
export function ThreadMenu({ thread }: { thread: Thread }) {
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [forking, setForking] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useDismiss(wrap, open, () => setOpen(false));
  const canDelete = deletable(thread, useOwnerSupports(thread.host, 'delete_thread'));
  // A thread its host has not confirmed yet takes none of these until it has.
  const made = !thread.provisional && !thread.setup;
  const closed = thread.placement === 'retired';
  const worker = !!thread.parent;
  const busy = busyStatus(thread.status);
  const local = useHostDirectory((hosts) => isLocal(thread, hosts));
  const selfId = useHostDirectory((hosts) => hosts.self.id);
  const [machine, setMachine] = useState<string>();
  const cloud = useCloud(machine);
  const backBlocked = useBackBlocked(thread);
  const carries = useCarries();
  const canMake = useMachines((status) => connectedProviders(status).length > 0);
  const going = local ? cloud : { id: selfId, name: thisComputer(), blocked: backBlocked };

  const run = (work: () => unknown) => {
    setOpen(false);
    work();
  };
  const set = (action: Parameters<typeof actOnThread>[0]) =>
    run(() => void actOnThread(action).catch((error: unknown) => fail(error)));
  const fail = (error: unknown) => reportUnscoped(error);
  const copy = (what: string, text: () => Promise<string> | string) =>
    run(
      () =>
        void Promise.resolve()
          .then(text)
          .then(copyText)
          .then(() => showToast(`Copied ${what}`, button.current), fail),
    );
  const fork = () =>
    run(() => {
      setForking(true);
      void forkThread(thread)
        .then((created) => go({ page: 'thread', id: created.id }), fail)
        .finally(() => setForking(false));
    });

  const delegateOk = !!thread.delegate || (thread.placement === 'active' && !worker);
  return (
    <span className="th-mn" ref={wrap}>
      <button
        ref={button}
        className={`sq-btn${open ? ' is-on' : ''}`}
        type="button"
        aria-label="More for this thread"
        title="More"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((now) => !now)}
      >
        <Icon name="more" size={16} />
      </button>
      {open && (
        <div className="menu-pop th-pop" role="menu" aria-label="This thread">
          <Item icon="pencil" disabled={!made} onClick={() => run(() => setAsking('rename'))}>
            Rename…
          </Item>
          <Item
            icon="fork"
            disabled={!made || forking || !!thread.delegate}
            note={
              thread.delegate
                ? 'Not while it acts for you'
                : 'A new thread with this one’s history, in the same folder'
            }
            onClick={fork}
          >
            {forking ? 'Forking…' : 'Fork'}
          </Item>
          {carries && !closed && !thread.delegate && (
            <Item
              icon={local ? 'cloud' : 'laptop'}
              disabled={!made || (!!going?.blocked && !going.starting)}
              note={
                going?.blocked ??
                (!going
                  ? canMake
                    ? 'On a new cloud machine, with its unfinished work'
                    : 'Choose your cloud in Settings first'
                  : local
                    ? `On ${going.name}, with its unfinished work`
                    : 'Bring it back, with its unfinished work')
              }
              onClick={() =>
                run(() =>
                  going
                    ? setAsking('carry')
                    : canMake
                      ? setAsking('machine')
                      : openSettings('computers'),
                )
              }
            >
              {local ? 'Continue in cloud…' : `Continue on ${thisComputer()}…`}
            </Item>
          )}
          {thread.forkedFrom && listed(thread.forkedFrom.threadId) && (
            <Item
              icon="arrow"
              onClick={() => run(() => go({ page: 'thread', id: thread.forkedFrom!.threadId }))}
            >
              Open the thread it came from
            </Item>
          )}
          <Item
            icon="book"
            note={
              thread.instructions?.trim()
                ? 'What you asked it to always do'
                : 'Tell it what to always do in this thread'
            }
            onClick={() =>
              run(() =>
                go({ page: 'thread', id: thread.id, tab: 'instructions' }, { replace: true }),
              )
            }
          >
            Instructions
          </Item>
          <Item
            icon="sticky"
            note={
              thread.scratchpad?.trim()
                ? 'Its own notes: what’s open, what it waits on'
                : 'Empty for now: it writes here as it works'
            }
            onClick={() =>
              run(() => go({ page: 'thread', id: thread.id, tab: 'scratchpad' }, { replace: true }))
            }
          >
            Scratchpad
          </Item>
          <hr />
          {(!thread.published || thread.delegate) && !closed && (
            <Toggle
              on={!!thread.delegate}
              disabled={!made || !delegateOk}
              note={
                delegateOk
                  ? 'Answers its workers and approves what your orders allow'
                  : 'Only a thread that isn’t a worker can act for you'
              }
              onClick={() =>
                set({ action: 'set_delegate', id: thread.id, delegate: !thread.delegate })
              }
            >
              Acts for me
            </Toggle>
          )}
          {!closed && (
            <Toggle
              on={!!thread.persistent}
              disabled={!made}
              note="Never idles: what happens wakes it, and it checks in every hour"
              onClick={() =>
                set({
                  action: 'set_persistent',
                  id: thread.id,
                  persistent: thread.persistent ? null : { tickSecs: 3600 },
                })
              }
            >
              Keep it going
            </Toggle>
          )}
          {thread.sleep || thread.reminder ? (
            <Item
              icon="sun"
              disabled={!made}
              onClick={() =>
                run(() => void workflow(thread.id, 'wake_thread').catch((error) => fail(error)))
              }
            >
              {thread.sleep
                ? thread.sleep.pending
                  ? 'Cancel sleep'
                  : 'Wake now'
                : 'Cancel reminder'}
            </Item>
          ) : (
            !closed && (
              <Item
                icon="clock"
                disabled={!made || busy}
                note={busy ? 'Once its turn ends' : undefined}
                onClick={() => run(() => setAsking('sleep'))}
              >
                Sleep until…
              </Item>
            )
          )}
          {worker && !thread.published && thread.delegation !== 'finished' && (
            <Item
              icon="check"
              disabled={thread.delegation !== 'result_ready' || busy}
              note="Keeps its conversation and files. Approves and merges nothing."
              onClick={() =>
                run(
                  () =>
                    void act({ action: 'finish_delegation', id: thread.id }).catch((error) =>
                      fail(error),
                    ),
                )
              }
            >
              Mark finished
            </Item>
          )}
          {worker && !thread.published && (
            <Item
              icon="branch"
              note="It stops working for its lead and stands on its own"
              onClick={() => set({ action: 'make_independent', id: thread.id })}
            >
              Make independent
            </Item>
          )}
          {thread.hold && (
            <Item
              icon="play"
              note={thread.hold}
              onClick={() => set({ action: 'set_hold', id: thread.id, hold: '' })}
            >
              Clear the hold
            </Item>
          )}
          <hr />
          <Item
            icon="at"
            onClick={() => copy('the thread’s reference', () => mentionToken(thread))}
          >
            Copy reference
          </Item>
          {thread.cwd && (
            <Item icon="folder" onClick={() => copy('the folder’s path', () => thread.cwd)}>
              Copy folder path
            </Item>
          )}
          <Item
            icon="file"
            disabled={!made}
            onClick={() =>
              copy('the transcript’s path', () =>
                workflow<{ transcript: string }>(thread.id, 'export').then(
                  (paths) => paths.transcript,
                ),
              )
            }
          >
            Copy transcript path
          </Item>
          <hr />
          <Item
            icon="stop"
            danger
            disabled={!busy}
            note={busy ? undefined : 'Only while it works'}
            onClick={() => run(() => setAsking('kill'))}
          >
            Kill…
          </Item>
          {canDelete && (
            <Item icon="trash" danger onClick={() => run(() => setAsking('delete'))}>
              Delete…
            </Item>
          )}
        </div>
      )}
      {asking === 'carry' && (
        <CarrySheet
          thread={thread}
          to={going ?? GONE}
          back={!local}
          close={() => setAsking(null)}
        />
      )}
      {asking === 'machine' && (
        <NewMachineSheet
          onStarted={(name) => {
            setMachine(name);
            setAsking('carry');
          }}
          close={() => setAsking(null)}
        />
      )}
      {asking === 'rename' && <RenameSheet thread={thread} close={() => setAsking(null)} />}
      {asking === 'sleep' && <SleepSheet thread={thread} close={() => setAsking(null)} />}
      {asking === 'kill' && <KillSheet thread={thread} close={() => setAsking(null)} />}
      {asking === 'delete' && <DeleteSheet thread={thread} close={() => setAsking(null)} />}
    </span>
  );
}

export function Item({
  icon,
  note,
  danger,
  disabled,
  onClick,
  children,
}: {
  icon: IconName;
  note?: string;
  danger?: boolean;
  disabled?: boolean;
  onClick(): void;
  children: ReactNode;
}) {
  return (
    <button
      className={danger ? 'danger' : undefined}
      role="menuitem"
      type="button"
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name={icon} size={15} />
      <span>
        {children}
        {note && <small>{note}</small>}
      </span>
    </button>
  );
}

/** A setting of the thread that is on or off, shown with its switch. */
function Toggle({
  on,
  note,
  disabled,
  onClick,
  children,
}: {
  on: boolean;
  note: string;
  disabled?: boolean;
  onClick(): void;
  children: ReactNode;
}) {
  return (
    <button
      role="menuitemcheckbox"
      aria-checked={on}
      type="button"
      disabled={disabled}
      onClick={onClick}
    >
      <span>
        {children}
        <small>{note}</small>
      </span>
      <span className={`switch${on ? ' is-on' : ''}`} aria-hidden="true">
        <i />
      </span>
    </button>
  );
}

/** What a sheet's action failed with, in its own words, beside its buttons. */
const words = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(/^Error: /, '');

function RenameSheet({ thread, close }: { thread: Thread; close(): void }) {
  const [title, setTitle] = useState(thread.untitled ? '' : thread.title);
  const save = () => {
    const next = title.trim();
    close();
    if (next && next !== thread.title)
      void actOnThread({ action: 'set_title', id: thread.id, title: next }).catch(reportUnscoped);
  };
  return (
    <Sheet title="Rename this thread" className="sm" close={close}>
      <form
        className="sh-form"
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <input
          className="fld"
          value={title}
          maxLength={200}
          placeholder={titleOf(thread)}
          aria-label="The thread’s name"
          spellCheck={false}
          data-first
          onChange={(event) => setTitle(event.target.value)}
          onFocus={(event) => event.currentTarget.select()}
        />
        <footer className="sh-f">
          <span />
          <button className="btn ghost" type="button" onClick={close}>
            Cancel
          </button>
          <button className="btn pri" type="submit" disabled={!title.trim()}>
            Rename
          </button>
        </footer>
      </form>
    </Sheet>
  );
}

const PRESETS = [
  ['hour', 'In an hour'],
  ['tomorrow', 'Tomorrow, 9 AM'],
  ['week', 'In a week'],
] as const;

function SleepSheet({ thread, close }: { thread: Thread; close(): void }) {
  const [until, setUntil] = useState(() => localDateTime(sleepPreset('tomorrow')));
  const [reminder, setReminder] = useState(titleOf(thread));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const submit = () => {
    let deadline: string;
    try {
      deadline = sleepDeadline(until);
    } catch (failure) {
      setError(words(failure));
      return;
    }
    setSaving(true);
    setError('');
    workflow(thread.id, 'sleep_thread', { until: deadline, reminder: reminder.trim() }).then(
      close,
      (failure: unknown) => {
        setSaving(false);
        setError(words(failure));
      },
    );
  };
  return (
    <Sheet
      title="Sleep until…"
      about="It stays as it is. At the time you pick it shows you the reminder, unread, without running its agent."
      className="sm"
      close={saving ? undefined : close}
    >
      <form
        className="sh-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!saving) submit();
        }}
      >
        <fieldset disabled={saving}>
          <div className="seg sl-pre" role="group" aria-label="When">
            {PRESETS.map(([key, text]) => {
              const at = localDateTime(sleepPreset(key));
              return (
                <button
                  key={key}
                  className={until === at ? 'is-on' : ''}
                  type="button"
                  aria-pressed={until === at}
                  onClick={() => setUntil(at)}
                >
                  {text}
                </button>
              );
            })}
          </div>
          <label className="sh-fld">
            <span>Wake at</span>
            <input
              className="fld"
              type="datetime-local"
              required
              value={until}
              data-first
              onChange={(event) => setUntil(event.target.value)}
            />
            <small>Local time · {zone}</small>
          </label>
          <label className="sh-fld">
            <span>Reminder</span>
            <textarea
              className="fld"
              rows={2}
              required
              maxLength={2000}
              value={reminder}
              onChange={(event) => setReminder(event.target.value)}
            />
          </label>
        </fieldset>
        {error && (
          <p className="sh-err" role="alert">
            {error}
          </p>
        )}
        <footer className="sh-f">
          <span />
          <button className="btn ghost" type="button" disabled={saving} onClick={close}>
            Cancel
          </button>
          <button className="btn pri" type="submit" disabled={saving || !reminder.trim()}>
            {saving ? 'Saving…' : 'Sleep'}
          </button>
        </footer>
      </form>
    </Sheet>
  );
}

function KillSheet({ thread, close }: { thread: Thread; close(): void }) {
  const kill = (tools: boolean) => {
    close();
    void act({ action: tools ? 'kill_thread_and_tools' : 'kill_thread', id: thread.id }).catch(
      reportUnscoped,
    );
  };
  return (
    <Sheet
      title={`Kill “${titleOf(thread)}”?`}
      about="Its agent stops now and the thread goes on hold. Killing its tools too ends every process they started, the ones left running in the background included."
      role="alertdialog"
      className="sm"
      close={close}
      closeButton={false}
    >
      <footer className="sh-f">
        <span />
        <button className="btn ghost" type="button" data-first onClick={close}>
          Cancel
        </button>
        <button className="btn ring danger" type="button" onClick={() => kill(true)}>
          Kill it and its tools
        </button>
        <button className="btn pri danger" type="button" onClick={() => kill(false)}>
          Kill thread
        </button>
      </footer>
    </Sheet>
  );
}

function DeleteSheet({ thread, close }: { thread: Thread; close(): void }) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const remove = () => {
    setDeleting(true);
    setError('');
    act({ action: 'delete_thread', id: thread.id }).then(
      () => {
        close();
        go({ page: 'chief' }, { replace: true });
      },
      (failure: unknown) => {
        setDeleting(false);
        setError(words(failure));
      },
    );
  };
  return (
    <Sheet
      title={`Delete “${titleOf(thread)}”?`}
      about="Its conversation, plans, milestones, pull request links and Needs-you cards go, on every computer, and can’t be brought back. Its folder and files stay as they are."
      role="alertdialog"
      className="sm"
      close={deleting ? undefined : close}
      closeButton={false}
    >
      {error && (
        <p className="sh-err" role="alert">
          {error}
        </p>
      )}
      <footer className="sh-f">
        <span>
          <Icon name="alert" size={14} />
          {busyStatus(thread.status) ? 'Its turn is stopped first.' : 'This can’t be undone.'}
        </span>
        <button className="btn ghost" type="button" data-first disabled={deleting} onClick={close}>
          Cancel
        </button>
        <button className="btn pri danger" type="button" disabled={deleting} onClick={remove}>
          {deleting ? 'Deleting…' : 'Delete thread'}
        </button>
      </footer>
    </Sheet>
  );
}
