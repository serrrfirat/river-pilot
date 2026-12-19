import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { backend } from '../../api';
import { useHosts } from '../../hosts';
import { keepsSwitch } from '../../PhoneSettings';
import { Ask, OutcomeText, spaced, usePairPhone } from '../../PhonePairing';
import {
  applied,
  connectionKind,
  describe,
  deviceType,
  lastActive,
  parseRelays,
  relayChoice,
} from '../../phoneText';
import { switchPhones } from '../../phonesSwitch';
import { reportUnscoped } from '../../report';
import {
  DEFAULT_CONNECTIONS,
  type ConnectionsConfig,
  type PairedPhone,
  type PhoneStatus,
} from '../../types';
import { usePhoneStatus } from '../../usePhoneStatus';
import { setConfig } from '../data/actions';
import { useApp } from '../data/store';
import { openSurface } from '../surface';
import { useDismiss } from '../ui/dismiss';
import { Icon } from '../ui/icons';
import { Sheet } from '../ui/Sheet';
import { Group, Row, Select, Switch } from './parts';

type Reach = 'public' | 'none' | 'custom';
const REACH: readonly (readonly [Reach, string])[] = [
  ['public', 'Anywhere, through public relays'],
  ['none', 'Same Wi-Fi or VPN only'],
  ['custom', 'Your own relay'],
];

const words = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(/^Error: /, '').trim() ||
  'the daemon refused it';

/**
 * Phones: the phones paired with this computer, pairing another with a
 * one-time code you then allow, and how phones reach this computer. A
 * daemon that rests phones by itself needs no switch: nothing runs for
 * phones until one is paired. Ports, lookups and listening addresses stay
 * in the classic Settings.
 */
export function PhonesGroup() {
  const config = useApp((state) => state.config);
  const status = usePhoneStatus<PhoneStatus>(reportUnscoped);
  if (config.connections === undefined || (config.phonesMoving != null && config.phones))
    return (
      <Group title="Phones">
        <Row
          id="pair"
          title="Phones"
          about={
            config.connections === undefined
              ? 'This computer’s River Pilot pairs phones the older way. Pair one from the classic Settings, or update River Pilot.'
              : 'River Pilot is moving your phones to the new connection; phones on the older app keep working. Follow it in the classic Settings.'
          }
        >
          <button
            className="btn sm ring"
            type="button"
            onClick={() => void openSurface('classic').catch(reportUnscoped)}
          >
            Open the classic Settings
          </button>
        </Row>
      </Group>
    );
  return <Phones shown={config.connections ?? DEFAULT_CONNECTIONS} status={status} />;
}

function Phones({ shown, status }: { shown: ConnectionsConfig; status: PhoneStatus | undefined }) {
  const manual = keepsSwitch(status);
  const saved = applied(shown, status?.connections);
  const endpoint = status?.endpoint;
  const ready = shown.phones && saved && endpoint?.state === 'ready';
  const phones = status?.phones;
  const [refused, setRefused] = useState('');
  const [resetting, setResetting] = useState(false);
  const save = (patch: Partial<ConnectionsConfig>) => {
    setRefused('');
    void setConfig({ connections: patch }).catch((error: unknown) => setRefused(words(error)));
  };
  const missing = ready && endpoint?.state === 'ready' && endpoint.missing.length > 0;
  return (
    <>
      <Group title="Phones" aside={phones?.length ? `${phones.length} paired` : undefined}>
        {manual && <AllowSwitch on={shown.phones} />}
        {phones?.map((phone) => (
          <PhoneRow key={phone.id} phone={phone} />
        ))}
        <Pairing
          ready={ready}
          off={!manual && !shown.phones}
          rests={!manual}
          aside={(phones?.length ?? 0) > 1 && <DisconnectAll />}
        />
        <Reach
          shown={shown}
          about={
            <>
              {describe(shown, status, saved)}
              {missing && endpoint.state === 'ready' && (
                <span className="set-err">
                  Couldn’t listen on {endpoint.missing.join(', ')}: another program may hold UDP
                  port {endpoint.port} there.
                </span>
              )}
              {refused && <span className="set-err">Couldn’t save that change: {refused}</span>}
            </>
          }
          save={save}
        />
        {status?.duplicateKey && (
          <Row
            id="phones-key"
            title="Another computer is using this one’s connection key"
            about="If you didn’t copy River Pilot’s data to another machine, someone may have its key file. Resetting makes a new key, and every phone pairs again."
          >
            <button className="btn sm ring danger" type="button" onClick={() => setResetting(true)}>
              Reset the key…
            </button>
          </Row>
        )}
        <Row
          id="phones-more"
          title="Ports, lookup and listening addresses"
          about="For networks that need them. They stay in the classic Settings for now."
        >
          <button
            className="btn sm ghost"
            type="button"
            onClick={() => void openSurface('classic').catch(reportUnscoped)}
          >
            Open the classic Settings
          </button>
        </Row>
      </Group>
      {resetting && (
        <Confirm
          title="Reset this computer’s connection key?"
          about="Only for a key file you think was taken. River Pilot makes a new connection key and unpairs every phone: each pairs again with a new code. For a lost phone, disconnect that phone instead."
          action="Reset the key"
          busy="Resetting…"
          run={() => backend('phone_reset', {})}
          close={() => setResetting(false)}
        />
      )}
    </>
  );
}

/** The switch a daemon from before it rested phones by itself still needs. */
function AllowSwitch({ on }: { on: boolean }) {
  const [asked, setAsked] = useState<boolean>();
  const [refused, setRefused] = useState('');
  return (
    <Row
      id="phones"
      title="Allow phones to connect"
      about={
        <>
          A phone you pair sees your threads and works in them, encrypted end to end.
          {refused && <span className="set-err">Couldn’t save that change: {refused}</span>}
        </>
      }
    >
      <Switch
        on={asked ?? on}
        label="Allow phones to connect"
        onChange={(next) => {
          if (asked !== undefined) return;
          setRefused('');
          setAsked(next);
          void switchPhones(next)
            .catch((error: unknown) => setRefused(words(error)))
            .finally(() => setAsked(undefined));
        }}
      />
    </Row>
  );
}

/** How phones reach this computer: public relays, none, or the user's own. */
function Reach({
  shown,
  about,
  save,
}: {
  shown: ConnectionsConfig;
  about: ReactNode;
  save(patch: Partial<ConnectionsConfig>): void;
}) {
  const current = relayChoice(shown.relays);
  const [choosing, setChoosing] = useState(false);
  const own = Array.isArray(shown.relays) ? shown.relays : [];
  const [typed, setTyped] = useState(own.join(' '));
  const [error, setError] = useState('');
  const editing = choosing || (current === 'custom' && !own.length);
  return (
    <>
      <Row id="reach" title="How phones reach this computer" about={about}>
        <Select<Reach>
          label="How phones reach this computer"
          value={editing ? 'custom' : current}
          options={REACH}
          onChange={(next) => {
            setError('');
            if (next === 'custom') {
              setTyped(own.join(' '));
              setChoosing(true);
              return;
            }
            setChoosing(false);
            save({ relays: next });
          }}
        />
      </Row>
      {(editing || current === 'custom') && (
        <form
          className="ord srow is-open"
          data-setting="relays"
          onSubmit={(event) => {
            event.preventDefault();
            const parsed = parseRelays(typed);
            if ('error' in parsed) {
              setError(parsed.error);
              return;
            }
            setError('');
            setChoosing(false);
            save({ relays: parsed.urls });
          }}
        >
          <div className="keyrow">
            <label className={`key${error ? ' bad' : ''}`}>
              <Icon name="globe" size={15} />
              <input
                value={typed}
                placeholder="https://relay.example.com"
                aria-label="Your relay addresses"
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => setTyped(event.target.value)}
              />
            </label>
            <button className="btn sm pri" type="submit" disabled={!typed.trim()}>
              Save
            </button>
            {choosing && (
              <button className="btn sm ghost" type="button" onClick={() => setChoosing(false)}>
                Cancel
              </button>
            )}
          </div>
          <small className={error ? 'srow-note set-err' : 'srow-note'}>
            {error ||
              'One or more https addresses, separated by spaces. Relays see addresses and timing, never what you send.'}
          </small>
        </form>
      )}
    </>
  );
}

/** Whether other computers are linked, where a phone may be paired too. */
const useLinked = () => useHosts().hosts.some((host) => !host.inbound);

function PhoneRow({ phone }: { phone: PairedPhone }) {
  const linked = useLinked();
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const wrap = useRef<HTMLSpanElement>(null);
  const field = useRef<HTMLInputElement>(null);
  useDismiss(wrap, open, () => setOpen(false));
  useEffect(() => {
    if (!renaming) return;
    field.current?.focus();
    field.current?.select();
  }, [renaming]);
  const how = phone.connected
    ? `Connected now, ${connectionKind(phone).replace('Iroh, ', 'Iroh ')}`
    : `Last active ${lastActive(phone)}`;

  if (renaming)
    return (
      <form
        key="rename"
        className="ord srow is-open"
        data-phone={phone.id}
        onSubmit={(event) => {
          event.preventDefault();
          const name = field.current?.value.trim() ?? '';
          if (!name || busy) return;
          if (name === phone.name) return setRenaming(false);
          setBusy(true);
          setError('');
          void backend('phone_rename', { id: phone.id, name })
            .then(() => setRenaming(false))
            .catch((failure: unknown) => setError(words(failure)))
            .finally(() => setBusy(false));
        }}
      >
        <div className="keyrow">
          <label className="key is-name">
            <Icon name="phone" size={15} />
            <input
              ref={field}
              defaultValue={phone.name}
              aria-label={`New name for ${phone.name}`}
              disabled={busy}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  setRenaming(false);
                }
              }}
            />
          </label>
          <button className="btn sm pri" type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button
            className="btn sm ghost"
            type="button"
            disabled={busy}
            onClick={() => setRenaming(false)}
          >
            Cancel
          </button>
        </div>
        {error && <small className="srow-note set-err">Couldn’t rename it: {error}</small>}
      </form>
    );

  if (asking)
    return (
      <div key="ask" className="ord srow is-ask" data-phone={phone.id}>
        <div>
          <b>
            Disconnect <bdi>{phone.name}</bdi>?
          </b>
          <small>
            It loses access now, and connects again only by pairing with a new code you allow here.
            Your other phones stay connected.
            {linked &&
              ' Linked computers it paired with keep it until you disconnect it there too.'}
            {error && <span className="set-err">{error}</span>}
          </small>
        </div>
        <span className="ctl2 btns">
          <button
            className="btn sm ghost"
            type="button"
            autoFocus
            disabled={busy}
            onClick={() => {
              setError('');
              setAsking(false);
            }}
          >
            Cancel
          </button>
          <button
            className="btn sm ring danger"
            type="button"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setError('');
              void backend('phone_revoke', { id: phone.id })
                .catch((failure: unknown) => setError(words(failure)))
                .finally(() => setBusy(false));
            }}
          >
            {busy ? 'Disconnecting…' : 'Disconnect'}
          </button>
        </span>
      </div>
    );

  return (
    <div key="row" className="ord srow" data-setting="phone" data-phone={phone.id}>
      <div className="pa-top">
        <span className="ord-i">
          <Icon name="phone" size={16} />
        </span>
        <div>
          <b>
            <bdi>{phone.name}</bdi>
            {phone.connected && <span className="dot-on" aria-hidden="true" />}
          </b>
          <small>
            <bdi>{deviceType(phone)}</bdi> · {how}
            {phone.pairedVia && (
              <>
                {' · paired through '}
                <bdi>{phone.pairedVia}</bdi>
              </>
            )}
          </small>
        </div>
      </div>
      <span className="th-mn" ref={wrap}>
        <button
          className={`sq-btn${open ? ' is-on' : ''}`}
          type="button"
          aria-label={`More for ${phone.name}`}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((now) => !now)}
        >
          <Icon name="more" size={16} />
        </button>
        {open && (
          <div className="menu-pop th-pop hst-pop" role="menu" aria-label={phone.name}>
            <button
              role="menuitem"
              type="button"
              onClick={() => {
                setOpen(false);
                setRenaming(true);
              }}
            >
              <Icon name="pencil" size={15} />
              <span>Rename…</span>
            </button>
            <button
              className="danger"
              role="menuitem"
              type="button"
              onClick={() => {
                setOpen(false);
                setAsking(true);
              }}
            >
              <Icon name="x" size={15} />
              <span>Disconnect…</span>
            </button>
          </div>
        )}
      </span>
    </div>
  );
}

/** Shown beside Pair a phone once two or more phones are paired. */
function DisconnectAll() {
  const [asking, setAsking] = useState(false);
  const linked = useLinked();
  return (
    <>
      <button className="btn sm ghost danger" type="button" onClick={() => setAsking(true)}>
        Disconnect every phone…
      </button>
      {asking && (
        <Confirm
          title="Disconnect every phone?"
          about={`Every phone loses access now, and each connects again only by pairing with a new code you allow here. This computer’s connection key stays the same.${linked ? ' Linked computers they paired with keep them until you disconnect them there too.' : ''}`}
          action="Disconnect every phone"
          busy="Disconnecting…"
          run={() => backend('phone_unpair_all', {})}
          close={() => setAsking(false)}
        />
      )}
    </>
  );
}

/** Asks before a phones step that can't be undone; a refusal stays in the sheet. */
function Confirm({
  title,
  about,
  action,
  busy,
  run,
  close,
}: {
  title: string;
  about: string;
  action: string;
  busy: string;
  run(): Promise<unknown>;
  close(): void;
}) {
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  return (
    <Sheet
      title={title}
      about={about}
      role="alertdialog"
      closeButton={false}
      close={running ? undefined : close}
    >
      {error && (
        <p className="sh-err" role="alert">
          {error}
        </p>
      )}
      <footer className="sh-f">
        <span />
        <button className="btn ghost" type="button" data-first disabled={running} onClick={close}>
          Cancel
        </button>
        <button
          className="btn pri danger"
          type="button"
          disabled={running}
          onClick={() => {
            setRunning(true);
            setError('');
            run().then(close, (failure: unknown) => {
              setRunning(false);
              setError(words(failure));
            });
          }}
        >
          {running ? busy : action}
        </button>
      </footer>
    </Sheet>
  );
}

/**
 * Pair a phone, in the list where the phone will show: a one-time code to
 * scan, then the phone that used it to allow or deny, then how it ended.
 */
function Pairing({
  ready,
  off,
  rests,
  aside,
}: {
  ready: boolean;
  off: boolean;
  rests: boolean;
  aside?: ReactNode;
}) {
  const { session, phase, showingQr, restoreRef, pair, again, close, copy, allow, deny } =
    usePairPhone({ off, rests, fail: reportUnscoped });
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  // Focus follows the panel: into it as it changes while focus was in it or
  // on the button; back to the button once it closes. Never onto Allow.
  useLayoutEffect(() => {
    if (phase === 'none') {
      if (restoreRef.current) trigger.current?.focus();
      restoreRef.current = false;
      return;
    }
    const focused = document.activeElement;
    if (!focused || focused === document.body || panel.current?.contains(focused)) {
      panel.current?.focus();
    }
  }, [phase, restoreRef]);

  if (!session)
    return (
      <div className="ord srow" data-setting="pair">
        <button
          ref={trigger}
          className="btn sm ring"
          type="button"
          disabled={!ready && !off}
          title={ready || off ? undefined : 'Wait until phones can connect'}
          onClick={() => {
            // Focus goes into the panel once it opens.
            trigger.current?.blur();
            pair();
          }}
        >
          <Icon name="phone" size={14} />
          Pair a phone
        </button>
        {aside}
      </div>
    );

  const { outcome, waiting, secret } = session;
  const left = session.remaining;
  return (
    <div
      ref={panel}
      tabIndex={-1}
      className={`pair${waiting && !outcome ? ' is-ask' : ''}`}
      data-setting="pair"
      role="group"
      aria-label={waiting && !outcome ? 'Allow this phone?' : 'Pair a phone'}
    >
      {outcome ? (
        <>
          <span className="ord-i">
            <Icon name={outcome.kind === 'paired' ? 'check' : 'phone'} size={16} />
          </span>
          <div>
            <b>{outcome.kind === 'paired' ? 'Paired' : 'This code is closed'}</b>
            <small role="status">
              <OutcomeText outcome={outcome} />
            </small>
            <div className="acts">
              {outcome.kind !== 'paired' && (
                <button className="btn sm ring" type="button" onClick={again}>
                  {outcome.kind === 'unready' ? 'Try again' : 'New code'}
                </button>
              )}
              <button
                className={`btn sm ${outcome.kind === 'paired' ? 'pri' : 'ghost'}`}
                type="button"
                onClick={close}
              >
                {outcome.kind === 'paired' ? 'Done' : 'Close'}
              </button>
            </div>
          </div>
        </>
      ) : waiting ? (
        <>
          <span className="ord-i">
            <Icon name="phone" size={16} />
          </span>
          <div>
            <b>Allow this phone?</b>
            <output className="pair-digits" aria-hidden="true">
              {spaced(waiting.digits)}
            </output>
            <small role="status">
              <Ask waiting={waiting} />
            </small>
            {session.reattached && (
              <small className="set-err">
                The phone reconnected, so its digits changed. Check them again.
              </small>
            )}
            <div className="acts">
              <button
                className="btn sm pri"
                type="button"
                disabled={!!session.answering}
                onClick={allow}
              >
                {session.answering === 'allow' ? 'Allowing…' : 'Allow'}
              </button>
              <button
                className="btn sm ring"
                type="button"
                disabled={!!session.answering}
                onClick={deny}
              >
                {session.answering === 'deny' ? 'Denying…' : 'Deny'}
              </button>
            </div>
          </div>
        </>
      ) : session.up ? (
        <>
          <span className="ord-i">
            <Icon name="clock" size={16} />
          </span>
          <div>
            <b>This code’s 10 minutes are up</b>
            <small role="status">Checking whether a phone used it in time…</small>
            <div className="acts">
              <button className="btn sm ghost" type="button" onClick={close}>
                Close
              </button>
            </div>
          </div>
        </>
      ) : showingQr && secret ? (
        <>
          <span className="qr">
            <img
              alt="Pairing code: scan it with River Pilot on your phone"
              src={`data:image/svg+xml;utf8,${encodeURIComponent(secret.svg)}`}
              width={132}
              height={132}
            />
          </span>
          <div>
            <b>Scan this with River Pilot on your phone</b>
            <small>
              Works once, for 10 minutes
              {left !== undefined && (
                <span className="pair-left">
                  {' '}
                  · {Math.floor(left / 60)}:{String(Math.floor(left % 60)).padStart(2, '0')} left
                </span>
              )}
              . Anyone with it could pair, so keep it to yourself. This computer then asks you to
              allow the phone.
            </small>
            <div className="acts">
              <button
                className="btn sm ring"
                type="button"
                disabled={session.copy === 'copying'}
                onClick={copy}
              >
                <Icon name={session.copy === 'copied' ? 'check' : 'copy'} size={14} />
                {session.copy === 'copied' ? 'Copied' : 'Copy link'}
              </button>
              <button className="btn sm ghost" type="button" onClick={close}>
                Cancel
              </button>
            </div>
          </div>
        </>
      ) : (
        <>
          <span className="ord-i">
            <span className="spin sm" aria-hidden="true" />
          </span>
          <div>
            <b>Making a code…</b>
            <small role="status">{off ? 'Letting phones connect first.' : 'One moment.'}</small>
            <div className="acts">
              <button className="btn sm ghost" type="button" onClick={close}>
                Cancel
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
