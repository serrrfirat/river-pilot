import { useEffect, useState } from 'react';
import { errorText } from '../../report';
import { Select } from '../settings/parts';
import { Icon } from '../ui/icons';
import { Sheet } from '../ui/Sheet';
import {
  allowFolder,
  findBrowsers,
  findSites,
  isDenied,
  linkSignIns,
  needsFolder,
  stopUsing,
  useSignInLink,
  type Source,
} from './signIns';

/** Sites listed before "Show all". */
const FIRST = 60;

const reason = (error: unknown) =>
  typeof error === 'object' && error !== null && 'message' in error
    ? String(error.message)
    : errorText(error);

const named = ({ browser, profile }: Source) => (profile ? `${browser}, ${profile}` : browser);

/**
 * Lets the user pick which of their own browser's sign-ins River Pilot's browser uses. Only site
 * names come this far; `sign_ins.rs` moves the sign-ins themselves.
 */
export function SignInsSheet({ close, used }: { close(): void; used(): void }) {
  const link = useSignInLink();
  const [sources, setSources] = useState<Source[]>();
  const [picked, setPicked] = useState<string>();
  /** The sites of a browser, or why they can't be listed. */
  const [listed, setListed] = useState<{
    source: string;
    sites: string[];
    error?: string;
    locked?: boolean;
  }>();
  const [every, setEvery] = useState(link?.sites === null);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set(link?.sites ?? []));
  const [query, setQuery] = useState('');
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState<'using' | 'stopping' | 'allowing'>();
  const [problem, setProblem] = useState<string>();

  useEffect(() => {
    let left = false;
    findBrowsers().then(
      (found) => {
        if (!left) setSources(found);
      },
      (error: unknown) => {
        console.debug('finding browsers:', error);
        if (!left) setSources([]);
      },
    );
    return () => {
      left = true;
    };
  }, []);

  const source =
    sources?.find((each) => each.id === (picked ?? link?.source)) ?? sources?.[0] ?? undefined;
  const from = source?.id;
  useEffect(() => {
    if (!from) return;
    let left = false;
    findSites(from).then(
      (sites) => {
        if (!left) setListed({ source: from, sites });
      },
      (error: unknown) => {
        if (left) return;
        setListed(
          needsFolder(error)
            ? { source: from, sites: [], locked: true }
            : { source: from, sites: [], error: reason(error) },
        );
      },
    );
    return () => {
      left = true;
    };
  }, [from]);

  const browser = source?.browser ?? link?.name ?? 'your browser';
  const locked = listed?.source === from && !!listed?.locked;
  const list = listed && listed.source === from ? listed : undefined;
  // A site chosen before stays on the list, to be let go of, after its sign-in there has ended.
  const kept = link && link.source === from ? (link.sites ?? []) : [];
  const sites = list && [...list.sites, ...kept.filter((site) => !list.sites.includes(site))];
  const words = query.trim().toLowerCase();
  const matching = sites?.filter((site) => site.toLowerCase().includes(words)) ?? [];
  const rows = all || words ? matching : matching.slice(0, FIRST);
  const picks = sites?.filter((site) => chosen.has(site)) ?? [];

  const pick = (id: string) => {
    setPicked(id);
    setProblem(undefined);
    setAll(false);
    setEvery(link?.source === id && link.sites === null);
    setChosen(new Set(link?.source === id ? (link.sites ?? []) : []));
  };
  const toggle = (site: string) =>
    setChosen((current) => {
      const next = new Set(current);
      if (!next.delete(site)) next.add(site);
      return next;
    });
  const use = () => {
    if (!source || busy) return;
    setBusy('using');
    setProblem(undefined);
    linkSignIns({ source: source.id, name: source.browser, sites: every ? null : picks }).then(
      () => {
        used();
        close();
      },
      (error: unknown) => {
        setBusy(undefined);
        setProblem(
          isDenied(error)
            ? `macOS didn’t hand over ${browser}’s key, so nothing was brought over. Try again and choose Allow.`
            : `Couldn’t bring them over: ${reason(error)}`,
        );
      },
    );
  };
  const allow = () => {
    if (!from) return;
    setBusy('allowing');
    setProblem(undefined);
    allowFolder(from)
      .then(async (allowed) => {
        if (!allowed) return;
        setListed({ source: from, sites: await findSites(from) });
      })
      .catch((error: unknown) =>
        setProblem(
          needsFolder(error)
            ? `macOS still keeps River Pilot out of ${browser}’s folder. Quit River Pilot, open it and try again.`
            : `Couldn’t read ${browser}’s sign-ins: ${reason(error)}`,
        ),
      )
      .finally(() => setBusy(undefined));
  };
  const stop = () => {
    setBusy('stopping');
    setProblem(undefined);
    stopUsing().then(
      () => {
        used();
        close();
      },
      (error: unknown) => {
        setBusy(undefined);
        setProblem(`Couldn’t sign out of them: ${reason(error)}`);
      },
    );
  };

  return (
    <Sheet
      className="imp"
      title="Use your sign-ins"
      about={
        sources?.length === 0
          ? undefined
          : `Sites you’re signed in to in ${browser} open signed in here too, and keep up when you sign in again there. They stay on this Mac, and agents aren’t given them.`
      }
      close={busy ? undefined : close}
    >
      {sources?.length === 0 ? (
        <div className="imp-none" role="status">
          <p>
            No browser here to use sign-ins from. It works with Dia, Chrome, Arc, Brave, Edge,
            Vivaldi, Chromium and Safari, not with Firefox.
          </p>
        </div>
      ) : (
        <>
          <div className="si-top">
            {sources && source && sources.length > 1 && (
              <Select
                label="Browser"
                value={source.id}
                options={sources.map((each) => [each.id, named(each)] as const)}
                disabled={!!busy}
                onChange={pick}
              />
            )}
            {!locked && (
              <label className="set-q">
                <Icon name="search" size={15} />
                <input
                  data-first
                  type="text"
                  aria-label="Find a site"
                  placeholder="Find a site"
                  value={query}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
            )}
          </div>
          {locked ? (
            <div className="si-lock">
              <p>
                <b>macOS keeps {browser}’s sign-ins in a folder of their own</b>
                Click Allow in the panel it opens to let River Pilot read that folder, and no other.
                macOS may ask again after a restart.
              </p>
              <p>
                {browser} doesn’t encrypt them, so while it’s allowed, a command an agent runs on
                this Mac could read them too. Dia’s and Chrome’s are encrypted.
              </p>
            </div>
          ) : (
            <div className="imp-list si-list" role="group" aria-label={`Sites in ${browser}`}>
              {!sites ? (
                <p className="imp-wait" role="status">
                  <span className="spin sm" aria-hidden="true" />
                  Looking for sites…
                </p>
              ) : list?.error ? (
                <p className="si-say" role="alert">
                  Couldn’t list {browser}’s sites: {list.error}
                </p>
              ) : (
                <>
                  {!words && (
                    <Site
                      name="Every site"
                      note="And ones you sign in to later"
                      on={every}
                      disabled={!!busy}
                      toggle={() => setEvery((on) => !on)}
                    />
                  )}
                  {rows.map((site) => (
                    <Site
                      key={site}
                      name={site}
                      on={every || chosen.has(site)}
                      disabled={!!busy || every}
                      toggle={() => toggle(site)}
                    />
                  ))}
                  {!rows.length && (
                    <p className="si-say" role="status">
                      {words ? `No site matches “${query.trim()}”.` : `No sign-ins in ${browser}.`}
                    </p>
                  )}
                  {rows.length < matching.length && (
                    <button className="imp-more" type="button" onClick={() => setAll(true)}>
                      Show all {matching.length}
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </>
      )}
      {problem && (
        <p className="si-bad" role="alert">
          {problem}
        </p>
      )}
      <footer className="sh-f">
        <span>
          {busy === 'using'
            ? 'Answer macOS if it asks.'
            : source &&
              !link &&
              !problem &&
              !locked &&
              !source.id.startsWith('safari/') &&
              `macOS will ask for ${browser}’s key. Choose Always Allow to be asked once.`}
        </span>
        {link && (
          <button className="btn ghost" type="button" disabled={!!busy} onClick={stop}>
            {busy === 'stopping' ? 'Signing out…' : 'Stop using them'}
          </button>
        )}
        {sources?.length === 0 ? (
          <button className="btn ghost" type="button" onClick={close}>
            Close
          </button>
        ) : locked ? (
          <button className="btn pri" type="button" disabled={!!busy} onClick={allow}>
            {busy === 'allowing' ? 'Waiting for macOS…' : `Allow ${browser}…`}
          </button>
        ) : (
          <button
            className="btn pri"
            type="button"
            disabled={!!busy || !list || !!list.error || (!every && !picks.length)}
            onClick={use}
          >
            {busy === 'using' && <span className="spin sm" aria-hidden="true" />}
            {busy === 'using'
              ? 'Bringing them over…'
              : every
                ? 'Use every sign-in'
                : picks.length
                  ? `Use ${picks.length} ${picks.length === 1 ? 'sign-in' : 'sign-ins'}`
                  : 'Use sign-ins'}
          </button>
        )}
      </footer>
    </Sheet>
  );
}

function Site({
  name,
  note,
  on,
  disabled,
  toggle,
}: {
  name: string;
  note?: string;
  on: boolean;
  disabled: boolean;
  toggle(): void;
}) {
  return (
    <button
      className="imp-r"
      type="button"
      role="checkbox"
      aria-checked={on}
      disabled={disabled}
      onClick={toggle}
    >
      <span className={`ck${on ? ' is-on' : ''}`}>
        {on && <Icon name="check" size={11} stroke={3} />}
      </span>
      <span>{name}</span>
      {note && <small>{note}</small>}
    </button>
  );
}
