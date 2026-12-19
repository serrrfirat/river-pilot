import { invoke } from '@tauri-apps/api/core';
import { useState } from 'react';
import { backend } from '../../api';
import { deleteLocalHistory } from '../../DeleteHistoryDialog';
import { useHosts } from '../../hosts';
import { closeAllTaggedBrowserTabs } from '../../linkActions';
import { useUpdates } from '../../UpdateControls';
import { activeUpdateChannel, failureTitles, type UpdateChannel } from '../../updateInstall';
import { useApp } from '../data/store';
import { Icon } from '../ui/icons';
import { shortPath } from '../ui/path';
import { Sheet } from '../ui/Sheet';
import { timeOf } from '../ui/time';
import { Row, Select } from './parts';

const CHANNELS = [
  ['release', 'Release'],
  ['main', 'Main'],
] as const;

/**
 * The installed build and its updates: what this build is, a check now, the
 * update a check got ready and its restart, the channel, and going back to
 * an older build of it. The host does the work; the window shows where it
 * stands (`useUpdates`, as classic's update dialog uses it).
 */
export function UpdateRows({ version }: { version: string }) {
  const updates = useUpdates();
  const { status, phase, progress, busy, saving, error } = updates;
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  const [backAsked, setBackAsked] = useState<string | null>(null);
  const name = status?.instanceName ?? 'River Pilot';
  const renamed = !!status?.renamedInstance;
  const packageManager = status?.packageManager;
  const elsewhere = renamed || !!packageManager || !!status?.clientOnly;
  const development = !!status?.development || status?.installedChannel === 'dev';
  const available = elsewhere ? null : (status?.available ?? null);
  const behind = !available && !development && !elsewhere ? (status?.behind ?? null) : null;
  const channel = activeUpdateChannel(status);
  const channelName = channel === 'main' ? 'Main' : 'Release';
  const restarting = phase === 'installing' && !saving;
  const ready = !!available && phase === 'ready';
  const confirmingBack = !!behind && backAsked === behind.buildId && !busy;
  const failed = status?.error && error === status.error ? status.failed : null;

  const check = () => void updates.check().then(() => setCheckedAt(new Date().toISOString()));

  const about = renamed
    ? `Updates are off on this side-by-side copy (“${name}”), so it never overwrites River Pilot.`
    : packageManager
      ? `Updates come from your system’s package manager (${packageManager}).`
      : status?.clientOnly
        ? 'This window doesn’t manage updates. Update its app and its background service apart.'
        : development
          ? 'A development build doesn’t install updates.'
          : saving
            ? 'Saving what you typed, then restarting…'
            : restarting
              ? 'Restarting…'
              : updates.goingBack
                ? `Getting ${updates.goingBack} ready…`
                : updates.checking
                  ? 'Checking…'
                  : phase === 'downloading'
                    ? `Downloading the update${progress === null ? '…' : ` · ${progress}%`}`
                    : phase === 'staging'
                      ? 'Getting the update ready…'
                      : error
                        ? `${failed ? failureTitles[failed] : ready ? 'Restart failed' : 'The update didn’t finish'}.`
                        : ready && available?.back
                          ? `Goes back to this older build when you restart, and updates again once the ${channelName} channel has a newer one.`
                          : ready
                            ? 'Ready. Restarting stops running turns and keeps what you typed. If it doesn’t start, River Pilot goes back to this build.'
                            : confirmingBack
                              ? `This goes back to ${behind.buildId}, older than the ${status?.currentBuildId} you run. It downloads now and switches only when you restart.`
                              : behind
                                ? `The ${channelName} channel’s newest build, ${behind.buildId}, is older than this one. River Pilot stays on this one until the channel has a newer build.`
                                : updates.checked
                                  ? `Up to date${checkedAt ? ` · checked ${timeOf(checkedAt)}` : ''}`
                                  : `On the ${channelName} channel.`;

  const title = ready
    ? `${name} ${available.buildId} is ready`
    : `${name} ${status?.currentBuildId ?? version}`;
  return (
    <>
      <Row
        id="version"
        title={title}
        about={
          <>
            {about}
            {error && !elsewhere && (
              <span className="set-err">{error.replace(/^Error: /, '')}</span>
            )}
          </>
        }
      >
        {status && !elsewhere && !development && (
          <span className="ctl2 btns">
            {confirmingBack ? (
              <>
                <button className="btn sm ghost" type="button" onClick={() => setBackAsked(null)}>
                  Cancel
                </button>
                <button
                  className="btn sm ring"
                  type="button"
                  onClick={() => {
                    setBackAsked(null);
                    void updates.goBack(behind.buildId);
                  }}
                >
                  Go back to {behind.buildId}
                </button>
              </>
            ) : saving ? (
              <button className="btn sm ghost" type="button" onClick={updates.dismiss}>
                Cancel
              </button>
            ) : ready || restarting ? (
              <>
                {available?.back && (
                  <button
                    className="btn sm ghost"
                    type="button"
                    disabled={busy}
                    onClick={() => void updates.cancelGoBack()}
                  >
                    Stay on this build
                  </button>
                )}
                <button
                  className="btn sm pri"
                  type="button"
                  disabled={busy}
                  onClick={() => void updates.install()}
                >
                  {restarting ? 'Restarting…' : error ? 'Try again' : 'Restart now'}
                </button>
              </>
            ) : (
              <>
                {behind && (
                  <button
                    className="btn sm ghost"
                    type="button"
                    disabled={busy}
                    onClick={() => setBackAsked(behind.buildId)}
                  >
                    Go back…
                  </button>
                )}
                <button
                  className="btn sm ring"
                  type="button"
                  disabled={busy || !!available}
                  aria-busy={updates.checking}
                  onClick={check}
                >
                  {updates.checking && <span className="spin sm" aria-hidden="true" />}
                  {error ? 'Try again' : 'Check now'}
                </button>
              </>
            )}
          </span>
        )}
      </Row>
      {status && !elsewhere && (
        <Row
          id="channel"
          title="Channel"
          about="Release follows published releases. Main follows every build of main."
        >
          <Select<UpdateChannel>
            label="Update channel"
            value={channel}
            options={CHANNELS}
            disabled={busy}
            onChange={(next) => void updates.setChannel(next)}
          />
        </Row>
      )}
    </>
  );
}

type Scope = 'history' | 'everything';

/** Delete all local history, and the full reset, each asking first in a sheet. */
export function DeleteRows() {
  const [asking, setAsking] = useState<Scope | null>(null);
  return (
    <>
      <Row
        id="delete"
        title="Delete all local history"
        about="Threads, messages and artifacts on this computer. Projects, their files and your settings stay."
      >
        <button className="btn sm ring danger" type="button" onClick={() => setAsking('history')}>
          Delete history…
        </button>
      </Row>
      <Row
        id="reset"
        title="Full reset"
        about="Everything River Pilot keeps, providers and settings too, as if it were new."
      >
        <button
          className="btn sm ring danger"
          type="button"
          onClick={() => setAsking('everything')}
        >
          Reset…
        </button>
      </Row>
      {asking && <DeleteSheet scope={asking} close={() => setAsking(null)} />}
    </>
  );
}

function DeleteSheet({ scope, close }: { scope: Scope; close(): void }) {
  const config = useApp((state) => state.config);
  const home = useApp((state) => state.home);
  const linked = useHosts().hosts.length > 0;
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const everything = scope === 'everything';
  const remove = () => {
    setDeleting(true);
    setError('');
    // As classic's Settings asks it: River Pilot restarts to delete, and the
    // window follows the deletion's record from its next start.
    deleteLocalHistory({
      // A full reset is its own operation: a daemon from before full resets
      // refuses it as unknown rather than deleting only history.
      ask: (id) => backend(everything ? 'full_reset' : 'delete_local_history', { id }),
      linked: () => backend('delete_local_history_status', {}),
      state: () => invoke('history_state'),
      ensure: () => invoke('ensure_daemon'),
      seal: () => invoke('compose_seal'),
      unseal: () => invoke('compose_unseal'),
      beforeReload: closeAllTaggedBrowserTabs,
    }).catch((failure: unknown) => {
      setDeleting(false);
      setError(
        (failure instanceof Error ? failure.message : String(failure)).replace(/^Error: /, ''),
      );
    });
  };
  return (
    <Sheet
      title={everything ? 'Reset River Pilot?' : 'Delete all local history?'}
      about={
        everything
          ? 'Everything River Pilot keeps on this computer goes: threads, Memory and Daily, providers and sign-ins, settings and phone pairings. It signs out of each provider first, then starts as on a new computer.'
          : 'Every thread with its messages and artifacts, your drafts, Daily and Memory go from this computer, and can’t be brought back. Projects and their files, your providers, sign-ins, phones and settings stay.'
      }
      role="alertdialog"
      close={deleting ? undefined : close}
      closeButton={false}
    >
      {(linked || config.archiveDirectory) && (
        <ul className="sh-notes">
          {linked && (
            <li>
              {everything
                ? 'Your other computers and phones see a new computer, and every phone must pair again.'
                : 'Your other computers keep their own threads, and this one gets its copies back when they link again.'}
            </li>
          )}
          {config.archiveDirectory && (
            <li>
              River Pilot’s archive in{' '}
              <span className="mono">{shortPath(config.archiveDirectory, home)}</span> goes too. If
              that folder syncs, as Dropbox or iCloud do, it goes on every device that has it.
            </li>
          )}
        </ul>
      )}
      {error && (
        <p className="sh-err" role="alert">
          {error}
        </p>
      )}
      <footer className="sh-f">
        <span>
          <Icon name="alert" size={14} />
          River Pilot restarts, so running threads stop.
        </span>
        <button className="btn ghost" type="button" data-first disabled={deleting} onClick={close}>
          Cancel
        </button>
        <button className="btn pri danger" type="button" disabled={deleting} onClick={remove}>
          {deleting
            ? everything
              ? 'Resetting…'
              : 'Deleting…'
            : everything
              ? 'Reset everything'
              : 'Delete history'}
        </button>
      </footer>
    </Sheet>
  );
}
