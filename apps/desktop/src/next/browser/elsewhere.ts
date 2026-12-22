import { invoke } from '@tauri-apps/api/core';
import { useCallback, useContext, useEffect, useState } from 'react';
import { backend } from '../../api';
import { DaemonCapabilities } from '../../hooks';
import { useHostDirectory } from '../../hosts';
import { portOf, reach, wasReached, type Tab } from './tab';

/** The daemon capability that opens another computer's page here, and serves its own to one. */
const PAGE_TUNNEL = 'page_tunnel';

/** Whether a server on this computer answers at `url`; one that can't be asked is taken to. */
export const answers = (url: string) =>
  invoke<boolean>('local_page_answers', { url }).catch((error: unknown) => {
    console.debug('asking a local server:', error);
    return true;
  });

/** Whether a server on linked computer `host` answers at `url`, an address of its own. */
export const answersOn = (host: string, url: string) =>
  backend<{ answers: boolean }>('host_page_answers', {
    host,
    port: portOf(new URL(url).origin),
  }).then(
    (answer) => answer.answers,
    (error: unknown) => {
      console.debug('asking a server on another computer:', error);
      return false;
    },
  );

/** Opens the way to `there`, an origin on `host`'s own loopback: the origin here, if it answers. */
export async function wayTo(host: string, there: string): Promise<string | undefined> {
  const page = await backend<{ answers: boolean; port?: number }>('host_page', {
    host,
    port: portOf(there),
  });
  if (!page.answers || !page.port) return undefined;
  const here = new URL(there);
  here.port = String(page.port);
  // A window whose daemon runs on yet another computer can't use the port it opened there.
  if (!(await answers(here.origin))) throw new Error('The way to the page is not on this computer');
  return here.origin;
}

/**
 * How a page on another computer stands: `opening` on the way to it, `open`, `stopped` when its
 * server isn't running, `away` when the computer isn't answering, `old` when River Pilot there
 * can't do this yet, and `refused` for anything else, whose reason is in the log.
 */
export type Standing = 'opening' | 'open' | 'stopped' | 'away' | 'old' | 'refused';

/** Opens the way to `tab`'s page when it is another computer's, and says how that stands. */
export function useElsewhere(thread: string, tab: Tab): { standing: Standing; retry(): void } {
  const { id, on } = tab;
  const host = on?.host;
  const there = on?.there;
  const own = useContext(DaemonCapabilities).includes(PAGE_TUNNEL);
  const linked = useHostDirectory(
    (hosts) => hosts.hosts.find((each) => each.id === host)?.state === 'connected',
  );
  const able = useHostDirectory(
    (hosts) =>
      !!hosts.hosts.find((each) => each.id === host)?.daemon?.capabilities?.includes(PAGE_TUNNEL),
  );
  // A page reached before shows at once, and is checked behind it.
  const [found, setFound] = useState<Standing>(() => (!on || wasReached(tab) ? 'open' : 'opening'));
  const [turn, setTurn] = useState(0);
  const can = linked && able && own;
  useEffect(() => {
    if (!host || !there || !can) return;
    let left = false;
    wayTo(host, there).then(
      (here) => {
        if (left) return;
        if (here) reach(thread, id, here);
        setFound(here ? 'open' : 'stopped');
      },
      (error: unknown) => {
        console.debug('opening a page on another computer:', error);
        if (!left) setFound((now) => (now === 'open' ? now : 'refused'));
      },
    );
    return () => {
      left = true;
    };
  }, [thread, id, host, there, can, turn]);
  const retry = useCallback(() => {
    setFound('opening');
    setTurn((now) => now + 1);
  }, []);
  // A page on show stays as it is while its computer is away: it says so itself when it is used.
  const standing =
    !on || found === 'open' || can ? found : !linked ? 'away' : ('old' satisfies Standing);
  return { standing, retry };
}
