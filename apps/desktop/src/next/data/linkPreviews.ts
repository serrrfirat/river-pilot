import { useEffect, useSyncExternalStore } from 'react';
import { backend } from '../../api';

/** What a link leads to, as the host read it (`crates/connectors/src/preview.rs`). */
export interface LinkPreview {
  /**
   * `none`: nothing could be read. `later`: a web page, read once its link is pointed at.
   * `connect`, `sign_in`: a work tool whose connector is not set up, or needs signing in.
   */
  state: 'ready' | 'none' | 'later' | 'connect' | 'sign_in';
  /** Where it was read, such as "Basecamp". */
  source?: string;
  /** The source's logo: one SVG path on a 24×24 grid. */
  icon?: string;
  kind?: string;
  label?: string;
  title?: string;
  status?: string;
  place?: string;
  people?: string[];
  by?: string;
  due?: string;
  updatedAt?: string;
  comments?: number;
  cards?: number;
  /** Its own text, Markdown or plain paragraphs. */
  body?: string;
  /** `body` is a Markdown file. */
  document?: boolean;
}

interface Entry {
  value?: LinkPreview;
  /** When the last read finished; 0 before one. */
  at: number;
  reading: boolean;
}

/** How long a preview is shown before pointing at its link reads it again behind it. */
const FRESH_MS = 5 * 60_000;
/** The same for one that found nothing, or needs a sign-in the user may just have done. */
const RETRY_MS = 30_000;
const KEPT = 300;
/** Links of an answer read ahead at once, and at most, so a long list crowds nobody's server. */
const AT_ONCE = 3;
const AHEAD = 16;

const NONE: Entry = { at: 0, reading: false };
const NOTHING: LinkPreview = { state: 'none' };
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let waiting: string[] = [];

/** A link without its fragment, which names a part of the same thing. */
const keyOf = (url: string) => url.replace(/#.*$/, '');

function put(key: string, entry: Entry) {
  entries.delete(key);
  entries.set(key, entry);
  for (const old of entries.keys()) {
    if (entries.size <= KEPT) break;
    if (!entries.get(old)!.reading) entries.delete(old);
  }
  for (const listener of listeners) listener();
}

function due({ value, at, reading }: Entry): boolean {
  if (reading) return false;
  if (!value) return true;
  return Date.now() - at > (value.state === 'ready' ? FRESH_MS : RETRY_MS);
}

function read(key: string, ahead: boolean) {
  const held = entries.get(key) ?? NONE;
  put(key, { ...held, reading: true });
  void backend<LinkPreview | null>('link_preview', ahead ? { url: key, ahead } : { url: key })
    .catch((error: unknown) => {
      // A host from before previews, or one out of reach: the card says where the link goes.
      console.debug('Link preview', error);
      return null;
    })
    .then((found) => {
      const value = found?.state ? found : NOTHING;
      // A refresh that failed keeps what was read before.
      const keep = value.state === 'none' && held.value?.state === 'ready';
      put(key, { value: keep ? held.value : value, at: Date.now(), reading: false });
      readNext();
    });
}

function readNext() {
  let reading = 0;
  for (const entry of entries.values()) if (entry.reading) reading += 1;
  while (reading < AT_ONCE && waiting.length) {
    const key = waiting.shift()!;
    if (!due(entries.get(key) ?? NONE)) continue;
    read(key, true);
    reading += 1;
  }
}

/** Reads what `urls` lead to before one is pointed at. The latest answer's links go first. */
export function readLinksAhead(urls: readonly string[]) {
  waiting = [...new Set(urls.map(keyOf))].slice(0, AHEAD);
  readNext();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** What `url` leads to, read when its card shows; `undefined` until something is known. */
export function useLinkPreview(url: string): LinkPreview | undefined {
  const key = keyOf(url);
  useEffect(() => {
    const entry = entries.get(key) ?? NONE;
    if (entry.value?.state === 'later' ? !entry.reading : due(entry)) read(key, false);
    else if (entry.reading && !entry.value) {
      // Being read ahead, which leaves a web page for now: read it once that is known.
      const stop = subscribe(() => {
        const now = entries.get(key);
        if (now?.reading) return;
        stop();
        if (now?.value?.state === 'later') read(key, false);
      });
      return stop;
    }
  }, [key]);
  const value = useSyncExternalStore(subscribe, () => entries.get(key)?.value);
  return value?.state === 'later' ? undefined : value;
}

/** Forgets every preview, for the tests. */
export function resetLinkPreviews() {
  entries.clear();
  waiting = [];
}
