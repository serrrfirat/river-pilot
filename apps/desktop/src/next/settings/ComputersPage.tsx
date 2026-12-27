import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { backend } from '../../api';
import { useHostInstall, type HostFound, type HostStep } from '../../AddHost';
import { DaemonCapabilities } from '../../hooks';
import {
  hostMigration,
  isHostRefusal,
  isLocal,
  loadHosts,
  useHosts,
  type AllowedComputer,
  type HostLink,
} from '../../hosts';
import { openWebUrl } from '../../openLink';
import { errorText, reportUnscoped } from '../../report';
import { setConfig } from '../data/actions';
import { cloudLinks, cloudOf, useCarries } from '../data/cloud';
import { HOST_MARKS, setHostMark, useHostMark } from '../data/hostMarks';
import { useMachines } from '../data/machines';
import { useApp } from '../data/store';
import { useDismiss } from '../ui/dismiss';
import { Icon, type IconName } from '../ui/icons';
import { Sheet } from '../ui/Sheet';
import { since } from '../ui/time';
import { MachineRows } from './CloudMachines';
import { Group, Row, Select, SettingsContext } from './parts';
import { ProtectedThreads } from './ProtectedThreads';

/** A computer in the list: one this one links to over SSH, or one that linked to it. */
interface Computer {
  key: string;
  name: string;
  workspace?: string;
  link?: HostLink;
  /** This computer dials it, so it can be reconnected, updated and removed from here. */
  dialed: boolean;
  /** Reached by a command of its own rather than SSH, so Iroh does not apply. */
  command?: boolean;
}

type Asking = { host: string; update: boolean } | null;

/**
 * Other computers: this one, each it links to and each that linked to it,
 * where new threads start, and adding one over SSH. River Pilot checks a new
 * computer first and installs itself there only when asked. Below them, the
 * computers allowed to reach this one over Iroh.
 */
export function ComputersGroups() {
  const hosts = useHosts();
  const config = useApp((state) => state.config);
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [asking, setAsking] = useState<Asking>(null);
  const [adding, setAdding] = useState(false);
  /** The computer whose mark is being picked: its host id, `''` for this one. */
  const [picking, setPicking] = useState<string | null>(null);
  // Retired threads run nowhere: they are counted where they ran only while open.
  const threads = useApp((state) => state.threads).filter(
    (thread) => thread.placement !== 'retired',
  );
  const here = (id: string) =>
    threads.filter((thread) =>
      id ? thread.host === id && !isLocal(thread, hosts) : isLocal(thread, hosts),
    ).length;
  const pickFor = (id: string) => ({
    picking: picking === id,
    onPick: () => setPicking((now) => (now === id ? null : id)),
  });
  const shared = config.sharedDaemon?.enabled ?? hosts.self.shared ?? false;
  const highlight = useContext(SettingsContext);
  useEffect(() => {
    void loadHosts().catch(() => {});
  }, []);

  /** Runs `work` for `key`, keeps a refusal beside it, and reads the list again. */
  const run = (key: string, work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(key);
    setErrors((current) => {
      const rest = { ...current };
      delete rest[key];
      return rest;
    });
    void work()
      .then(() => loadHosts())
      .catch((error: unknown) => {
        setErrors((current) => ({ ...current, [key]: errorText(error) }));
        reportUnscoped(error);
      })
      .finally(() => setBusy(null));
  };
  const makeDefault = (host: string) =>
    run(`default:${host}`, () => backend('set_default_host', { host }));

  const linkOf = (name: string) => hosts.hosts.find((link) => !link.inbound && link.name === name);
  // A cloud machine is linked like the others, but is slept, woken and deleted with the cloud.
  const machines = useMachines((status) => status?.machines);
  const rented = (name: string) => !!machines?.some((machine) => machine.name === name);
  const own = hosts.config.hosts.filter((entry) => !rented(entry.name));
  const dialed: Computer[] = own.map((entry) => ({
    key: `dialed:${entry.name}`,
    name: entry.name,
    workspace: entry.workspace,
    link: linkOf(entry.name),
    dialed: true,
    command: (entry.command?.length ?? 0) > 0,
  }));
  const dialedIds = new Set(dialed.map((row) => row.link?.id).filter(Boolean));
  const computers: Computer[] = [
    ...dialed,
    ...hosts.hosts
      .filter((link) => link.inbound && !(link.id && dialedIds.has(link.id)))
      .map((link) => ({
        key: `inbound:${link.id ?? link.name}`,
        name: link.name,
        link,
        dialed: false,
      })),
  ];
  const linked = computers.filter((row) => row.link?.state === 'connected').length;
  const allowed = hosts.irohHosts?.allow ?? [];
  const self = hosts.config.defaultHost === '';

  return (
    <>
      <Group title="Other computers" aside={linked ? `${linked} linked` : undefined}>
        <Row
          id="self"
          title={
            <Titled
              mark={{ id: '', os: hosts.self.os, ...pickFor('') }}
              name={hosts.self.name || 'This computer'}
              isDefault={self}
            />
          }
          about={
            <>
              {shared
                ? 'This computer · shared, so it links to no other computer'
                : self
                  ? 'This computer · new threads start here unless you choose another'
                  : 'This computer'}
              {threadsHere(here(''))}
              {picking === '' && <MarkPick id="" os={hosts.self.os} />}
            </>
          }
        >
          {!self && (
            <button
              className="btn sm ghost"
              type="button"
              disabled={!!busy}
              onClick={() => makeDefault('')}
            >
              Make default
            </button>
          )}
        </Row>
        {computers.map((computer) => (
          <ComputerRow
            key={computer.key}
            computer={computer}
            duplicate={computers.filter((each) => each.name === computer.name).length > 1}
            isDefault={computer.dialed && hosts.config.defaultHost === computer.name}
            shared={shared}
            iroh={hosts.irohHosts !== undefined}
            onIroh={!!hosts.irohHosts?.dial.some((route) => route.host === computer.name)}
            access={
              config.hostAccess && computer.link?.id
                ? (config.hostAccess.hosts[computer.link.id] ?? 'off')
                : undefined
            }
            busy={busy}
            error={errors[computer.key]}
            run={(work) => run(computer.key, work)}
            makeDefault={() => makeDefault(computer.name)}
            update={() => setAsking({ host: computer.name, update: true })}
            count={computer.link?.id ? here(computer.link.id) : 0}
            pick={computer.link?.id ? pickFor(computer.link.id) : undefined}
          />
        ))}
        {!shared &&
          (adding ? (
            <AddRow
              onLink={(host) => {
                setAdding(false);
                setAsking({ host, update: false });
              }}
              onCancel={() => setAdding(false)}
            />
          ) : (
            <div
              className={`ord srow${highlight === 'hosts-add' ? ' is-hi' : ''}`}
              data-setting="hosts-add"
            >
              <button className="btn sm ring" type="button" onClick={() => setAdding(true)}>
                <Icon name="plus" size={14} stroke={2} />
                Add a computer
              </button>
            </div>
          ))}
      </Group>
      {!shared && <CloudGroup />}
      <ProtectedThreads />
      {allowed.length > 0 && (
        <Group title="Computers that reach this one" aside={`${allowed.length} allowed`}>
          {allowed.map((entry) => (
            <AllowedRow
              key={entry.endpoint}
              entry={entry}
              native={!!hosts.irohHosts?.linked?.includes(entry.endpoint)}
              busy={busy}
              error={errors[`allow:${entry.endpoint}`]}
              revoke={() =>
                run(`allow:${entry.endpoint}`, () =>
                  backend('host_iroh_disallow', { endpoint: entry.endpoint }),
                )
              }
            />
          ))}
        </Group>
      )}
      {asking && (
        <HostSheet
          key={`${asking.update ? 'update' : 'add'}:${asking.host}`}
          host={asking.host}
          update={asking.update}
          close={() => setAsking(null)}
        />
      )}
    </>
  );
}

/**
 * What "the cloud" is: the linked computer "Continue in cloud" sends a thread to. The user picks
 * it, since a linked laptop is no place to leave work running. An older host has no such setting.
 */
function CloudGroup() {
  const hosts = useHosts();
  const chosen = useApp((state) => state.config.cloud?.host);
  const own = useContext(DaemonCapabilities);
  const machines = useMachines((status) => status);
  if (!useCarries() || chosen === undefined) return null;
  const links = cloudLinks(hosts);
  const cloud = chosen ? cloudOf(chosen, hosts, own, machines) : undefined;
  const options = [
    ['', 'Not chosen'] as const,
    ...links.map((link) => [link.id!, link.name] as const),
    ...(chosen && !links.some((link) => link.id === chosen)
      ? [[chosen, 'A computer not linked now'] as const]
      : []),
  ];
  return (
    <Group title="Cloud">
      <Row
        id="cloud"
        title="Continue in cloud on"
        about={
          !links.length && !chosen
            ? machines
              ? 'Start a cloud machine, or add a computer that stays on, to continue threads there.'
              : 'Add a computer that stays on, such as a server, to continue threads there.'
            : cloud?.blocked
              ? `${cloud.blocked}. Threads can’t continue there until then.`
              : cloud
                ? `A thread you send to the cloud continues on ${cloud.name}, also while this computer sleeps.`
                : 'Pick one that stays on, so a thread keeps working while this computer sleeps.'
        }
      >
        <Select
          label="Your cloud"
          value={chosen}
          options={options}
          disabled={options.length < 2}
          onChange={(host) => void setConfig({ cloud: { host } }).catch(reportUnscoped)}
        />
      </Row>
      <MachineRows />
    </Group>
  );
}

/** A computer's mark, which can be picked, or a plain one while it has no host id yet. */
interface MarkFor {
  id: string;
  os?: string;
  picking: boolean;
  onPick(): void;
}

function Titled({
  icon = 'laptop',
  mark,
  name,
  isDefault,
  shared = false,
}: {
  icon?: IconName;
  mark?: MarkFor;
  name: string;
  isDefault?: boolean;
  shared?: boolean;
}) {
  return (
    <span className="pa-top">
      {mark ? (
        <MarkButton mark={mark} name={name} />
      ) : (
        <span className="ord-i">
          <Icon name={icon} size={16} />
        </span>
      )}
      <span>
        <bdi>{name}</bdi>
        {isDefault && <span className="badge xs">Default</span>}
        {shared && <span className="badge xs">Shared</span>}
      </span>
    </span>
  );
}

function MarkButton({ mark, name }: { mark: MarkFor; name: string }) {
  const shown = useHostMark(mark.id, mark.os);
  return (
    <button
      className={`ord-i mk-b${mark.picking ? ' is-on' : ''}`}
      type="button"
      aria-expanded={mark.picking}
      aria-label={`Change the mark for ${name}`}
      title="Change its mark: shown beside its threads in the sidebar"
      onClick={mark.onPick}
    >
      <Icon name={shown} size={16} />
    </button>
  );
}

/** The three marks a computer can wear, picked in place. */
function MarkPick({ id, os }: { id: string; os?: string }) {
  const shown = useHostMark(id, os);
  return (
    <span className="mark-pick" role="radiogroup" aria-label="Its mark">
      {HOST_MARKS.map(([mark, text]) => (
        <button
          key={mark}
          className={`mk${shown === mark ? ' is-on' : ''}`}
          type="button"
          role="radio"
          aria-checked={shown === mark}
          aria-label={text}
          title={text}
          onClick={() => setHostMark(id, mark)}
        >
          <Icon name={mark} size={16} />
        </button>
      ))}
      <span>{id ? 'Shown beside its threads in the sidebar' : 'Shown in a thread’s header'}</span>
    </span>
  );
}

/** How many threads run on a computer, after its link. */
function threadsHere(count: number): string {
  return ` · ${count ? `${count} ${count === 1 ? 'thread' : 'threads'} here` : 'no threads here'}`;
}

/** How a computer is linked, in a few words. */
function linkWords(computer: Computer, sharedRefusal: boolean): string {
  const { link } = computer;
  const ms = link?.rttMs !== undefined ? ` · ${Math.round(link.rttMs)} ms` : '';
  const migration = hostMigration(link);
  if (migration)
    return `Updating River Pilot there${
      migration.percent !== undefined ? ` · ${Math.min(100, Math.max(0, migration.percent))}%` : '…'
    }`;
  if (link?.state === 'connected') {
    if (!computer.dialed) return `Linked to this computer from there${ms}`;
    if (link.transport === 'iroh')
      return `Linked over Iroh${link.irohPath ? `, ${link.irohPath}` : ''}${ms}`;
    if (link.transport === 'ssh_fallback')
      return `Linked over SSH, because Iroh couldn’t connect${ms}`;
    return `Linked over SSH${ms}`;
  }
  if (link?.state === 'reconnecting')
    return link.quietSince
      ? `Offline since ${since(link.quietSince)} · River Pilot keeps trying`
      : 'Offline · River Pilot keeps trying';
  if (link?.state === 'incompatible')
    return sharedRefusal
      ? 'Refused the link: one of the two is shared'
      : 'Needs this computer’s River Pilot installed there';
  return 'Connecting…';
}

function ComputerRow({
  computer,
  duplicate,
  isDefault,
  shared,
  iroh,
  onIroh,
  access,
  busy,
  error,
  run,
  makeDefault,
  update,
  count,
  pick,
}: {
  computer: Computer;
  duplicate: boolean;
  isDefault: boolean;
  shared: boolean;
  /** This computer's daemon can route links over Iroh. */
  iroh: boolean;
  /** This one is routed over Iroh now. */
  onIroh: boolean;
  /** Whether it may run commands here, where this daemon asks. */
  access?: 'allow' | 'off';
  busy: string | null;
  error?: string;
  run(work: () => Promise<unknown>): void;
  makeDefault(): void;
  update(): void;
  /** How many threads run there. */
  count: number;
  /** Its mark, once it has a host id to keep one under. */
  pick?: { picking: boolean; onPick(): void };
}) {
  const [open, setOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  useDismiss(wrap, open, () => setOpen(false));
  const { link, name } = computer;
  const id = link?.id;
  const label = id && duplicate ? `${name} (${id.slice(0, 8)})` : name;
  const remoteShared = link?.shared === true || link?.daemon?.shared === true;
  const sharedRefusal = isHostRefusal(link, shared);
  const outdated = computer.dialed && link?.state === 'incompatible' && !sharedRefusal;
  const offline = link?.state === 'reconnecting';
  const migrating = hostMigration(link) !== null;
  const mine = busy === computer.key || busy === `default:${name}`;
  const canIroh =
    iroh &&
    computer.dialed &&
    !computer.command &&
    !shared &&
    !migrating &&
    (onIroh || (!outdated && !remoteShared && !sharedRefusal));
  const shownError =
    error ??
    (!migrating && (link?.state === 'incompatible' || offline) && link?.error
      ? link.error
      : undefined);
  const item = (
    key: string,
    icon: IconName,
    text: ReactNode,
    onClick: () => void,
    danger = false,
  ) => (
    <button
      key={key}
      className={danger ? 'danger' : undefined}
      role="menuitem"
      type="button"
      disabled={!!busy}
      onClick={() => {
        setOpen(false);
        onClick();
      }}
    >
      <Icon name={icon} size={15} />
      <span>{text}</span>
    </button>
  );

  if (removing)
    return (
      <div className="ord srow is-ask" data-setting="hosts" data-host={name}>
        <div>
          <b>Remove {label}?</b>
          <small>River Pilot stops linking to it. You can add it again later.</small>
        </div>
        <span className="ctl2 btns">
          <button
            className="btn sm ghost"
            type="button"
            autoFocus
            onClick={() => setRemoving(false)}
          >
            Cancel
          </button>
          <button
            className="btn sm ring danger"
            type="button"
            disabled={!!busy}
            onClick={() => {
              setRemoving(false);
              run(() => backend('remove_host', { host: name }));
            }}
          >
            Remove
          </button>
        </span>
      </div>
    );

  return (
    <Row
      id="hosts"
      title={
        <Titled
          mark={id && pick ? { id, os: link?.daemon?.os, ...pick } : undefined}
          icon="server"
          name={label}
          isDefault={isDefault}
          shared={remoteShared}
        />
      }
      about={
        <>
          {linkWords(computer, sharedRefusal)}
          {id && threadsHere(count)}
          {computer.workspace && (
            <>
              {' · starts in '}
              <span className="mono">{computer.workspace}</span>
            </>
          )}
          {shownError && <span className="set-err">{shownError.replace(/^Error: /, '')}</span>}
          {id && pick?.picking && <MarkPick id={id} os={link?.daemon?.os} />}
        </>
      }
    >
      {computer.dialed && (
        <span className="ctl2 btns" data-host={name}>
          {mine && <span className="spin sm" aria-label="Working" />}
          {outdated ? (
            <button className="btn sm ring" type="button" disabled={!!busy} onClick={update}>
              Update River Pilot
            </button>
          ) : offline ? (
            <button
              className="btn sm ring"
              type="button"
              disabled={!!busy || shared}
              onClick={() => run(() => backend('reconnect_host', { host: name }))}
            >
              Reconnect
            </button>
          ) : !isDefault && !shared ? (
            <button className="btn sm ghost" type="button" disabled={!!busy} onClick={makeDefault}>
              Make default
            </button>
          ) : null}
          <span className="th-mn" ref={wrap}>
            <button
              className={`sq-btn${open ? ' is-on' : ''}`}
              type="button"
              aria-label={`More for ${label}`}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={() => setOpen((now) => !now)}
            >
              <Icon name="more" size={16} />
            </button>
            {open && (
              <div className="menu-pop th-pop hst-pop" role="menu" aria-label={label}>
                {!isDefault && !shared && item('default', 'flag', 'Make default', makeDefault)}
                {!offline &&
                  !shared &&
                  item('reconnect', 'refresh', 'Reconnect', () =>
                    run(() => backend('reconnect_host', { host: name })),
                  )}
                {!outdated &&
                  computer.dialed &&
                  item('update', 'download', 'Update River Pilot there', update)}
                {canIroh &&
                  (onIroh
                    ? item('ssh', 'terminal', 'Use direct SSH', () =>
                        run(() => backend('host_iroh_disable', { host: name })),
                      )
                    : item('iroh', 'globe', 'Reach over Iroh', () =>
                        run(() => backend('host_iroh_reach', { host: name })),
                      ))}
                {access !== undefined && !remoteShared && (
                  <button
                    role="menuitemcheckbox"
                    aria-checked={access === 'allow'}
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      void setConfig({
                        hostAccess: { hosts: { [id!]: access === 'allow' ? 'off' : 'allow' } },
                      }).catch(reportUnscoped);
                    }}
                  >
                    <span>
                      Let it run commands here
                      <small>As you, with river-pilot exec</small>
                    </span>
                    <span
                      className={`switch${access === 'allow' ? ' is-on' : ''}`}
                      aria-hidden="true"
                    >
                      <i />
                    </span>
                  </button>
                )}
                <hr />
                {item('remove', 'trash', 'Remove…', () => setRemoving(true), true)}
              </div>
            )}
          </span>
        </span>
      )}
    </Row>
  );
}

function AllowedRow({
  entry,
  native,
  busy,
  error,
  revoke,
}: {
  entry: AllowedComputer;
  native: boolean;
  busy: string | null;
  error?: string;
  revoke(): void;
}) {
  const [asking, setAsking] = useState(false);
  const name =
    entry.name.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim() || `${entry.endpoint.slice(0, 10)}…`;
  const mine = busy === `allow:${entry.endpoint}`;
  return (
    <Row
      id="allowed"
      title={<Titled icon="server" name={name} />}
      about={
        <>
          {asking
            ? 'It can’t reach this computer’s SSH over Iroh again, and its open connections close now.'
            : [
                native
                  ? 'Links to River Pilot here without SSH sign-in'
                  : 'Reaches SSH here over Iroh',
                entry.addedAt ? `allowed since ${since(entry.addedAt)}` : '',
              ]
                .filter(Boolean)
                .join(' · ')}
          {error && <span className="set-err">{error.replace(/^Error: /, '')}</span>}
        </>
      }
    >
      <span className="ctl2 btns">
        {asking ? (
          <>
            <button
              className="btn sm ghost"
              type="button"
              autoFocus
              onClick={() => setAsking(false)}
            >
              Cancel
            </button>
            <button
              className="btn sm ring danger"
              type="button"
              disabled={!!busy}
              onClick={() => {
                setAsking(false);
                revoke();
              }}
            >
              {mine ? 'Revoking…' : `Revoke ${name}`}
            </button>
          </>
        ) : (
          <button
            className="btn sm ghost"
            type="button"
            disabled={!!busy}
            aria-label={`Revoke ${name}`}
            onClick={() => setAsking(true)}
          >
            {mine ? 'Revoking…' : 'Revoke…'}
          </button>
        )}
      </span>
    </Row>
  );
}

/** Where a new computer is typed: an SSH destination, with the ones ~/.ssh/config names offered. */
function AddRow({ onLink, onCancel }: { onLink(host: string): void; onCancel(): void }) {
  const [host, setHost] = useState('');
  const [known, setKnown] = useState<string[]>([]);
  useEffect(() => {
    void backend<{ hosts: string[] }>('ssh_hosts', {})
      .then((listed) => setKnown(listed.hosts ?? []))
      .catch(() => setKnown([]));
  }, []);
  const name = host.trim();
  return (
    <form
      className="ord srow is-open"
      data-setting="hosts-add"
      onSubmit={(event) => {
        event.preventDefault();
        if (name) onLink(name);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <div className="keyrow">
        <label className="key">
          <Icon name="terminal" size={15} />
          <input
            autoFocus
            list="rp-ssh-hosts"
            value={host}
            placeholder="you@computer, as you’d type it for ssh"
            aria-label="SSH destination"
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setHost(event.target.value)}
          />
        </label>
        <datalist id="rp-ssh-hosts">
          {known.map((entry) => (
            <option key={entry} value={entry} />
          ))}
        </datalist>
        <button className="btn sm pri" type="submit" disabled={!name}>
          Link
        </button>
        <button className="btn sm ghost" type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
      <small className="srow-note">
        River Pilot checks it over SSH first, and installs itself there only if you say so. Nothing
        is saved until it answers.
      </small>
    </form>
  );
}

/**
 * Adding a computer, or updating River Pilot on one: the check over SSH,
 * what it found, and the installer's steps as they go.
 */
export function HostSheet({
  host,
  update,
  close,
}: {
  host: string;
  update: boolean;
  close(): void;
}) {
  const { phase, steps, total, busy, uploading, held, dismiss, add, checkAgain, installNow } =
    useHostInstall({ host, update, close });
  const offer = phase.kind === 'offer' ? phase.found : null;
  const about =
    phase.kind === 'checking'
      ? `Checking ${host} over SSH for River Pilot…`
      : offer
        ? offerWords(host, offer)
        : phase.kind === 'installed'
          ? update
            ? `River Pilot runs on ${host} again, and reconnects to it now.`
            : `River Pilot runs on ${host}. It’s added and links now.`
          : phase.kind === 'failed'
            ? phase.during === 'check'
              ? `Couldn’t check ${host}.`
              : phase.during === 'install'
                ? `Couldn’t ${update ? 'update' : 'install'} River Pilot on ${host}.`
                : `Couldn’t add ${host}.`
            : phase.kind === 'adding'
              ? `Adding ${host}…`
              : update
                ? `Updating River Pilot on ${host}. It keeps its settings.`
                : `Installing River Pilot on ${host}.`;
  return (
    <Sheet
      className="hst"
      title={update ? `Update River Pilot on ${host}` : `Add ${host}`}
      about={about}
      close={held ? undefined : dismiss}
    >
      {steps.length > 0 && <Steps steps={steps} total={total} host={host} />}
      {phase.kind === 'failed' && (
        <p className="sh-err" role="alert">
          {phase.error.replace(/^Error: /, '')}
        </p>
      )}
      <footer className="sh-f">
        <span>
          {busy && (
            <>
              <span className="spin sm" aria-hidden="true" />
              {phase.kind === 'adding' ? `Adding ${host}…` : update ? 'Updating…' : 'Installing…'}
            </>
          )}
        </span>
        {phase.kind === 'checking' && (
          <button className="btn ghost" type="button" onClick={dismiss}>
            Cancel
          </button>
        )}
        {uploading && (
          <button className="btn ghost" type="button" onClick={dismiss}>
            Cancel
          </button>
        )}
        {offer && (
          <>
            <button className="btn ghost" type="button" onClick={dismiss}>
              Cancel
            </button>
            <button className="btn ring" type="button" onClick={() => add('close')}>
              {offer.riverPilot === 'old' ? 'Add without updating' : 'Add anyway'}
            </button>
            <button className="btn pri" type="button" data-first onClick={installNow}>
              {offer.riverPilot === 'old' ? 'Update and add' : 'Install and add'}
            </button>
          </>
        )}
        {phase.kind === 'installed' && (
          <button className="btn pri" type="button" data-first onClick={close}>
            Done
          </button>
        )}
        {phase.kind === 'failed' && (
          <>
            <button className="btn ghost" type="button" onClick={dismiss}>
              Cancel
            </button>
            {!update && phase.during !== 'add' && (
              <button className="btn ring" type="button" onClick={() => add('close')}>
                Add anyway
              </button>
            )}
            <button
              className="btn pri"
              type="button"
              data-first
              onClick={() =>
                phase.during === 'check'
                  ? checkAgain()
                  : phase.during === 'install'
                    ? installNow()
                    : add(phase.then ?? 'close')
              }
            >
              Try again
            </button>
          </>
        )}
      </footer>
    </Sheet>
  );
}

function offerWords(host: string, found: HostFound): string {
  const what =
    found.riverPilot === 'missing'
      ? `River Pilot isn’t on ${host}.`
      : `${host} runs another River Pilot build${found.installed ? ` (${found.installed})` : ''} than this computer’s ${found.build}.`;
  return `${what} ${found.riverPilot === 'missing' ? 'Installing' : 'Updating'} uploads River Pilot’s background service there for ${found.platform}, starts it, and keeps any settings already there.`;
}

const UNITS = ['KiB', 'MiB', 'GiB'];
function bytes(count: number): string {
  if (count < 1024) return `${count} B`;
  let value = count / 1024;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${UNITS[unit]}`;
}

/** The installer's numbered steps, a sign-in it waits on among them. */
function Steps({ steps, total, host }: { steps: HostStep[]; total: number; host: string }) {
  const count = Math.max(total, steps.length);
  return (
    <ol className="hst-steps" aria-label="Steps">
      {steps.map((step, index) => {
        const running = step.state === 'running';
        const text = step.state === 'done' || step.state === 'failed' ? step.summary : undefined;
        return (
          <li key={index} data-state={step.state}>
            <div className="hst-line">
              <span className="hst-mark" aria-hidden="true">
                {running ? (
                  <span className="spin sm" />
                ) : step.state === 'done' ? (
                  <Icon name="check" size={12} stroke={2.6} />
                ) : step.state === 'failed' ? (
                  <Icon name="x" size={12} stroke={2.6} />
                ) : (
                  <i />
                )}
              </span>
              <span className="hst-n">
                {index + 1}/{count}
              </span>
              <span className="hst-l">{text || step.label}</span>
              {step.millis !== undefined && (
                <span className="hst-t">{(step.millis / 1000).toFixed(1)} s</span>
              )}
            </div>
            {running && step.check ? (
              <div className="hst-sub" role="status">
                <span>
                  {host} uses Tailscale SSH, which asks you to approve this connection in your
                  browser.
                </span>
                <button
                  className="btn sm ring"
                  type="button"
                  onClick={() => void openWebUrl(step.check!).catch(() => {})}
                >
                  Open the sign-in page
                </button>
              </div>
            ) : running && step.size ? (
              <div className="hst-sub">
                <progress value={step.sent ?? 0} max={step.size} />
                <span className="hst-t">
                  {bytes(step.sent ?? 0)} of {bytes(step.size)}
                </span>
              </div>
            ) : running && step.detail ? (
              <div className="hst-sub">
                <span>{step.detail}</span>
              </div>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
