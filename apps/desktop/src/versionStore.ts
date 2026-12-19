import { useEffect, useState } from 'react';
import { workflow } from './api';
import type { Artifact } from './types';

/** One kept revision of a plan or artifact, without its body (`artifact_versions`). */
export interface ArtifactVersion {
  revision: number;
  /** When this revision was saved. */
  at: string;
  title: string;
  summary: string;
  /** Whether this revision was an HTML page rather than Markdown. */
  html: boolean;
  /** UTF-8 bytes of its content: the page, or the Markdown. */
  bytes: number;
}

/** What a host that predates these reads answers; it is asked for `revisions` instead. */
const UNKNOWN_LIST = 'Unknown River Pilot operation: artifact_versions';
const UNKNOWN_READ = 'Unknown River Pilot operation: artifact_version';
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Version lists by document, with the revision they were read at. */
const lists = new Map<string, { revision: number; versions: ArtifactVersion[] }>();
/** Version bodies by `id:revision`. A revision never changes, so a read one is kept. */
const bodies = new Map<string, Artifact>();
/** Most version bodies kept in memory; the oldest read goes first. */
const KEPT_BODIES = 24;

function keep(body: Artifact) {
  const key = `${body.id}:${body.revision}`;
  bodies.delete(key);
  bodies.set(key, body);
  while (bodies.size > KEPT_BODIES) bodies.delete(bodies.keys().next().value!);
}

const versionOf = (body: Artifact): ArtifactVersion => {
  const html = body.kind === 'brief' && !!body.html?.trim();
  const content = html ? body.html! : body.text;
  return {
    revision: body.revision,
    at: body.at ?? '',
    title: body.title,
    summary: body.summary ?? '',
    html,
    bytes: new TextEncoder().encode(content).length,
  };
};

/** Reads every revision whole, from a host without the lighter reads, and keeps the bodies. */
async function fromRevisions(threadId: string, id: string): Promise<ArtifactVersion[]> {
  const all = await workflow<Artifact[]>(threadId, 'revisions', { id });
  for (const body of all.slice(0, KEPT_BODIES)) keep(body);
  return all.map(versionOf);
}

/** The versions already read for `id` at `revision` or later, newest first. */
export function knownVersions(id: string, revision: number): ArtifactVersion[] | undefined {
  const known = lists.get(id);
  return known && known.revision >= revision ? known.versions : undefined;
}

/** Reads the kept versions of document `id` in thread `threadId`, newest first. */
export async function readVersions(
  threadId: string,
  id: string,
  revision: number,
): Promise<ArtifactVersion[]> {
  let versions: ArtifactVersion[];
  try {
    versions = await workflow<ArtifactVersion[]>(threadId, 'artifact_versions', { id });
  } catch (error) {
    if (!message(error).includes(UNKNOWN_LIST)) throw error;
    versions = await fromRevisions(threadId, id);
  }
  const newest = Math.max(revision, versions[0]?.revision ?? 0);
  const known = lists.get(id);
  if (!known || known.revision <= newest) lists.set(id, { revision: newest, versions });
  return versions;
}

/** The body of revision `revision` of `id`, if this window already read it. */
export function knownVersion(id: string, revision: number): Artifact | undefined {
  return bodies.get(`${id}:${revision}`);
}

/** Reads revision `revision` of document `id` whole. */
export async function readVersion(
  threadId: string,
  id: string,
  revision: number,
): Promise<Artifact> {
  const known = knownVersion(id, revision);
  if (known) return known;
  let body: Artifact | undefined;
  try {
    body = await workflow<Artifact>(threadId, 'artifact_version', { id, revision });
  } catch (error) {
    if (!message(error).includes(UNKNOWN_READ)) throw error;
    await fromRevisions(threadId, id);
    body = knownVersion(id, revision);
    if (!body)
      throw new Error(`Version ${revision} of this document is not kept`, { cause: error });
  }
  keep(body);
  return body;
}

export type Load<T> =
  | { state: 'loading'; value?: T }
  | { state: 'ready'; value: T }
  | { state: 'failed'; value?: T; retry(): void };

/**
 * The versions of `id`, read when `enabled` and again whenever `revision`
 * passes the one they were read at. The last list read shows meanwhile.
 */
export function useVersions(
  threadId: string,
  id: string | undefined,
  revision: number,
  enabled: boolean,
): Load<ArtifactVersion[]> {
  const known = id ? knownVersions(id, revision) : undefined;
  const [read, setRead] = useState<{ key: string; load: Load<ArtifactVersion[]> }>();
  const [attempt, setAttempt] = useState(0);
  const key = `${threadId}:${id}:${revision}:${attempt}`;
  useEffect(() => {
    if (!enabled || !id || knownVersions(id, revision)) return;
    let current = true;
    readVersions(threadId, id, revision).then(
      (versions) => {
        if (current) setRead({ key, load: { state: 'ready', value: versions } });
      },
      (error: unknown) => {
        // The list says it could not load, beside a Retry; nothing else needs to know.
        console.debug('reading document versions', id, error);
        if (current)
          setRead({
            key,
            load: { state: 'failed', retry: () => setAttempt((n) => n + 1) },
          });
      },
    );
    return () => {
      current = false;
    };
  }, [enabled, threadId, id, revision, key]);
  if (known) return { state: 'ready', value: known };
  const stale = id ? lists.get(id)?.versions : undefined;
  if (read?.key === key)
    return read.load.state === 'failed' ? { ...read.load, value: stale } : read.load;
  return { state: 'loading', value: stale };
}

/** Revision `revision` of `id` whole, read when `revision` is set. */
export function useVersion(
  threadId: string,
  id: string | undefined,
  revision: number | undefined,
): Load<Artifact> {
  const [read, setRead] = useState<{ key: string; load: Load<Artifact> }>();
  const [attempt, setAttempt] = useState(0);
  const key = `${threadId}:${id}:${revision}:${attempt}`;
  const known = id && revision !== undefined ? knownVersion(id, revision) : undefined;
  useEffect(() => {
    if (!id || revision === undefined || knownVersion(id, revision)) return;
    let current = true;
    readVersion(threadId, id, revision).then(
      (body) => {
        if (current) setRead({ key, load: { state: 'ready', value: body } });
      },
      (error: unknown) => {
        console.debug('reading document version', id, revision, error);
        if (current)
          setRead({ key, load: { state: 'failed', retry: () => setAttempt((n) => n + 1) } });
      },
    );
    return () => {
      current = false;
    };
  }, [threadId, id, revision, key]);
  if (known) return { state: 'ready', value: known };
  return read?.key === key ? read.load : { state: 'loading' };
}

/** Forgets every read version, for tests. */
export function resetVersionsForTest() {
  lists.clear();
  bodies.clear();
}
