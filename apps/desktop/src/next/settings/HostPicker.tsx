import { useContext, useState } from 'react';
import { DaemonCapabilities } from '../../hooks';
import { useHosts, type HostsState } from '../../hosts';
import { Icon } from '../ui/icons';

/** A computer a Settings page can set up: this one (`id` empty), or one this computer links to. */
export interface SettingsHost {
  /** The linked host's id; empty for this computer. */
  id: string;
  name: string;
  /** Why it can't be set up from here now, if it can't. */
  blocked?: string;
}

/**
 * The computers a page can set up from here, this one first: each host this computer links to
 * itself, as a personal computer (a shared one, or one that linked in to this one, takes no
 * settings from here; `crate::host_providers`). `capability` is what both daemons must run.
 */
export function settingsHosts(
  hosts: HostsState,
  own: readonly string[],
  capability: string,
): SettingsHost[] {
  const linked = hosts.hosts.flatMap((link): SettingsHost[] => {
    if (!link.id || link.id === hosts.self.id || link.inbound || link.shared || link.daemon?.shared)
      return [];
    const name = link.name;
    const blocked =
      link.state !== 'connected'
        ? `${name} isn’t connected right now`
        : !own.includes(capability)
          ? 'Update River Pilot on this computer to set up other computers'
          : !link.daemon?.capabilities?.includes(capability)
            ? `Update River Pilot on ${name} to set it up from here`
            : undefined;
    return [{ id: link.id, name, blocked }];
  });
  return linked.length ? [{ id: '', name: hosts.self.name || 'This computer' }, ...linked] : [];
}

/**
 * The computers a page can set up, and the one chosen. A chosen host stays chosen while its link
 * is down, so a key being typed for it never lands on this computer; only the user changes it.
 */
export function useSettingsHost(capability: string) {
  const linked = useHosts();
  const own = useContext(DaemonCapabilities);
  const [chosen, setChosen] = useState<SettingsHost | null>(null);
  const listed = settingsHosts(linked, own, capability);
  const now = chosen && listed.find((host) => host.id === chosen.id);
  const hosts =
    chosen && !now
      ? [
          ...(listed.length ? listed : [{ id: '', name: linked.self.name || 'This computer' }]),
          { ...chosen, blocked: `${chosen.name} isn’t connected right now` },
        ]
      : listed;
  return {
    hosts,
    host: chosen?.id,
    name: chosen?.name ?? '',
    choose: (id: string) => setChosen((id && listed.find((host) => host.id === id)) || null),
  };
}

/**
 * Which computer a Settings page sets up: this one, or another that runs threads for you. Shows
 * only once there is another; a computer that can't be set up now says why and can't be chosen.
 */
export function HostPicker({
  hosts,
  value,
  label,
  onChange,
}: {
  hosts: readonly SettingsHost[];
  /** The chosen host's id; empty for this computer. */
  value: string;
  label: string;
  onChange(id: string): void;
}) {
  if (hosts.length < 2) return null;
  const chosen = hosts.find((host) => host.id === value);
  return (
    <div className="host-pick">
      <span className="host-pick-l" id="host-pick-label">
        {label}
      </span>
      <div className="seg" role="radiogroup" aria-labelledby="host-pick-label">
        {hosts.map((host) => (
          <button
            key={host.id || 'self'}
            type="button"
            role="radio"
            aria-checked={host.id === value}
            className={host.id === value ? 'is-on' : undefined}
            disabled={!!host.blocked && host.id !== value}
            title={host.blocked}
            onClick={() => onChange(host.id)}
          >
            <Icon name={host.id ? 'server' : 'laptop'} size={13} />
            {host.name}
          </button>
        ))}
      </div>
      {chosen?.id && (
        <small className="host-pick-n">
          {chosen.blocked
            ? `${chosen.blocked}. Changes can’t be saved there until it’s back.`
            : `Saved on ${chosen.name}. Only threads that run there use these.`}
        </small>
      )}
    </div>
  );
}
