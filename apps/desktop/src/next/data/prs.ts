import { useEffect, useState } from 'react';
import { followPrIndex, type PrIndex } from '../../prIndex';
import type { PullRequest } from '../../types';

/**
 * Every pull request the host's threads attached, kept current from the
 * rows and linked hosts (`prIndex.ts`). Open ones only unless `closed`.
 * A failed read goes to the debug log: the list keeps what it last had.
 */
export function usePrIndex(closed = false): PrIndex | undefined {
  const [index, setIndex] = useState<PrIndex>();
  useEffect(
    () => followPrIndex(setIndex, (error) => console.debug('PR index', error), closed),
    [closed],
  );
  return index;
}

/** Where a pull request stands, in the three states the sidebar and the projects show. */
export function prState(pr: PullRequest): 'merged' | 'closed' | 'ready' | 'running' | 'failing' {
  if (pr.mergedAt || pr.state === 'MERGED') return 'merged';
  if (pr.state === 'CLOSED') return 'closed';
  if (pr.checks === 'failed' || pr.checks === 'cancelled') return 'failing';
  if (pr.checks === 'pending') return 'running';
  return 'ready';
}
