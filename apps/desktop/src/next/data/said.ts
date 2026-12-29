import type { Item } from '../../types';

/** Opens what River Pilot adds under a message for the agent that gets it (`mentions.rs`). */
const QUOTED = '\n\nItems this message links to, as they read when it was sent:';

/**
 * The words a message's sender wrote. A copy of each item the message links to follows them, for
 * the agent to read; the user has the link itself.
 */
export function ownWords(text: string): string {
  const at = text.indexOf(QUOTED);
  return at < 0 ? text : text.slice(0, at);
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string')
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** What `item` sent another thread, when it is a step that did and the message went out. */
function sentBy(item: Item): { to: string; text: string } | undefined {
  if (item.kind !== 'tool' || item.tool?.name !== 'warp' || item.state !== 'complete')
    return undefined;
  const asked = record(item.tool.arguments);
  if (asked?.op !== 'send' || typeof asked.text !== 'string' || !asked.text.trim())
    return undefined;
  // The answer names the thread it reached; a refused send answers with why instead.
  const to = record(item.tool.output)?.thread;
  return typeof to === 'string' ? { to, text: asked.text } : undefined;
}

/**
 * `items` with each message the thread sent one of `callers` as the thread's own words. A thread
 * in the middle of a turn answers the one it reports to with a tool, so its answers would
 * otherwise count as work, which stays out of sight.
 */
export function withSends(items: Item[], callers: ReadonlySet<string>): Item[] {
  let out: Item[] | undefined;
  items.forEach((item, index) => {
    const sent = sentBy(item);
    if (!sent || !callers.has(sent.to)) return;
    out ??= [...items];
    out[index] = { ...item, kind: 'assistant', text: sent.text, to: sent.to };
  });
  return out ?? items;
}
