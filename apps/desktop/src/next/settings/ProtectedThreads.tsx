import { useCallback, useContext, useEffect, useState } from 'react';
import { backend } from '../../api';
import { DaemonCapabilities } from '../../hooks';
import { useHosts } from '../../hosts';
import { openWebUrl } from '../../openLink';
import { errorText, reportUnscoped } from '../../report';
import { Icon } from '../ui/icons';
import { settingsHosts } from './HostPicker';
import { Group, Row } from './parts';

/** What `host_protection` answers (`crate::sandbox::settings::Status`). */
export interface Protection {
  on: boolean;
  stuck: boolean;
  repositories: string[];
  pushToDefaultBranch: boolean;
  token: 'missing' | 'saved' | 'refused';
}

/** GitHub's page for a token that can push branches and open pull requests, and nothing else. */
export function tokenPage(repositories: readonly string[]): string {
  const page = new URL('https://github.com/settings/personal-access-tokens/new');
  page.searchParams.set('name', 'River Pilot threads');
  const owner = repositories[0]?.split('/')[0];
  if (owner) page.searchParams.set('target_name', owner);
  page.searchParams.set('contents', 'write');
  page.searchParams.set('pull_requests', 'write');
  return page.href;
}

/** What each computer that could be set up from here last said, kept while Settings is closed. */
const known = new Map<string, Protection>();

/**
 * The computers whose threads run where no sign-in can be read (`docs/sandbox.md`), and the
 * GitHub token each uses for them. Protection itself is turned on there; none on, no group.
 */
export function ProtectedThreads() {
  const hosts = useHosts();
  const own = useContext(DaemonCapabilities);
  const able = own.includes('host_protection');
  const computers = [
    ...(able && !hosts.self.shared ? [{ id: '', name: hosts.self.name || 'This computer' }] : []),
    ...settingsHosts(hosts, own, 'host_protection').filter((host) => host.id && !host.blocked),
  ];
  const asked = computers.map((computer) => computer.id).join('\n');
  const [, setRead] = useState(0);
  const keep = useCallback((id: string, protection: Protection) => {
    known.set(id, protection);
    setRead((count) => count + 1);
  }, []);
  useEffect(() => {
    if (!able) return;
    let gone = false;
    for (const id of asked.split('\n'))
      backend<Protection>('host_protection', id ? { host: id } : {}).then(
        (protection) => !gone && keep(id, protection),
        reportUnscoped,
      );
    return () => {
      gone = true;
    };
  }, [able, asked, keep]);

  const shown = computers.filter((computer) => known.get(computer.id)?.on);
  if (!shown.length) return null;
  return (
    <Group title="Protected threads">
      {shown.map((computer) => (
        <ProtectedRow
          key={computer.id || 'self'}
          id={computer.id}
          name={computer.name}
          protection={known.get(computer.id)!}
          keep={(protection) => keep(computer.id, protection)}
        />
      ))}
    </Group>
  );
}

function about({ stuck, repositories, pushToDefaultBranch, token }: Protection): string {
  if (stuck) return 'Its threads can’t run commands yet. Needs you there says what to do.';
  const keys = 'Threads there can’t read its keys.';
  if (!repositories.length) return `${keys} They can’t push to GitHub.`;
  const where = `${pushToDefaultBranch ? '' : 'branches '}to ${repositories.join(', ')}`;
  if (token === 'saved') return `${keys} They can push ${where}.`;
  if (token === 'refused')
    return `${keys} GitHub no longer accepts its token, so they can’t push ${where}.`;
  return `${keys} They can push ${where} once it has a GitHub token.`;
}

function ProtectedRow({
  id,
  name,
  protection,
  keep,
}: {
  id: string;
  name: string;
  protection: Protection;
  keep(protection: Protection): void;
}) {
  const [open, setOpen] = useState(false);
  const { repositories, token } = protection;
  return (
    <>
      <Row
        id="protected"
        title={
          <span className="pa-top">
            <span className="ord-i">
              <Icon name={id ? 'server' : 'laptop'} size={16} />
            </span>
            <bdi>{name}</bdi>
          </span>
        }
        about={about(protection)}
      >
        {repositories.length > 0 && !open && (
          <button
            className={`btn sm ${token === 'saved' ? 'ghost' : 'ring'}`}
            type="button"
            aria-label={`${token === 'missing' ? 'Add' : 'Replace'} the GitHub token on ${name}`}
            onClick={() => setOpen(true)}
          >
            {token === 'missing' ? 'Add token' : 'Replace token'}
          </button>
        )}
      </Row>
      {open && (
        <TokenForm
          id={id}
          name={name}
          repositories={repositories}
          onSaved={(saved) => {
            keep(saved);
            setOpen(false);
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function TokenForm({
  id,
  name,
  repositories,
  onSaved,
  onClose,
}: {
  id: string;
  name: string;
  repositories: readonly string[];
  onSaved(protection: Protection): void;
  onClose(): void;
}) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ready = token.trim().length > 8 && !busy;
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      onSaved(
        await backend<Protection>('host_protection_token', {
          ...(id ? { host: id } : {}),
          token: token.trim(),
        }),
      );
    } catch (reason) {
      setError(errorText(reason).replace(/^Error: /, ''));
      setBusy(false);
    }
  };
  return (
    <form
      className="ord srow is-open"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) void save();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="keyrow">
        <label className="key">
          <Icon name="key" size={15} />
          <input
            type="password"
            value={token}
            placeholder="Paste the token"
            aria-label={`GitHub token for ${name}`}
            spellCheck={false}
            autoComplete="off"
            autoFocus
            onChange={(event) => setToken(event.target.value)}
          />
        </label>
        <button className="btn sm pri" type="submit" disabled={!ready}>
          {busy ? (
            <>
              <span className="spin sm" />
              Checking
            </>
          ) : (
            'Save'
          )}
        </button>
        <button className="btn sm ghost" type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
      {error && (
        <small className="srow-note set-err" role="status">
          {error}
        </small>
      )}
      <small className="srow-note">
        <button
          className="link"
          type="button"
          onClick={() => void openWebUrl(tokenPage(repositories)).catch(reportUnscoped)}
        >
          Make one on GitHub
        </button>
        {`. Choose “Only select repositories”, then ${repositories.join(' and ')}. It’s saved on ${name}, and its threads never see it.`}
      </small>
    </form>
  );
}
