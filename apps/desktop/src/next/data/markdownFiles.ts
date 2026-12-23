import { invoke } from '@tauri-apps/api/core';
import type { Nodes, Root } from 'mdast';
import { useEffect, useSyncExternalStore } from 'react';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { fileReference } from '../../fileReference';
import type { FilePreview } from '../../fileBuffer';
import { fileArgs, fileHost, rankHostsForPath } from '../../hosts';
import type { Thread } from '../../types';

/** The Markdown file a file link names, as its link has it; none for any other file. */
export function markdownPath(href: string | null | undefined): string | undefined {
  const path = href ? fileReference(href)?.path : undefined;
  return path && /\.(md|markdown|mdx)$/i.test(path) ? path : undefined;
}

/** A file's text, or `null` when it could not be read. */
type Read = string | null;

const KEPT = 50;
const texts = new Map<string, Read>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Reads `path` where a click on it would look first, then where it would look next. */
async function read(path: string, thread: Pick<Thread, 'cwd' | 'host'> | undefined): Promise<Read> {
  const own = fileHost(thread) ?? null;
  const { primary, fallbacks } = rankHostsForPath(path, own);
  for (const host of [primary, ...fallbacks]) {
    const cwd = host === own ? (thread?.cwd ?? '') : '';
    try {
      const found = await invoke<FilePreview | null>('preview_document', {
        path,
        ...fileArgs(cwd, host === null ? null : { host }),
      });
      if (found?.kind === 'text') return found.document.content;
    } catch (error) {
      // The card says it could not be found; a click reports it to the agent as before.
      console.debug('Markdown preview', error);
    }
  }
  return null;
}

/** The text of the Markdown file at `path`, read again each time its card shows. */
export function useMarkdownFile(
  path: string,
  thread: Pick<Thread, 'cwd' | 'host'> | undefined,
): Read | undefined {
  const cwd = thread?.cwd;
  const host = thread?.host;
  const key = JSON.stringify([host, cwd, path]);
  useEffect(() => {
    void read(path, cwd === undefined ? undefined : { cwd, host }).then((text) => {
      texts.delete(key);
      texts.set(key, text);
      if (texts.size > KEPT) texts.delete(texts.keys().next().value!);
      for (const listener of listeners) listener();
    });
  }, [key, path, cwd, host]);
  return useSyncExternalStore(subscribe, () => texts.get(key));
}

/** One piece of a document as its card shows it. */
export interface Block {
  kind: 'heading' | 'text' | 'item';
  text: string;
  /** A checklist's item: whether it is ticked. */
  done?: boolean;
}

const FRONT_MATTER = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const parser = unified().use(remarkParse).use(remarkGfm);
/** As much of a document as its card holds. */
const LENGTH = 12_000;
const BLOCKS = 40;

function plain(node: Nodes): string {
  if (node.type === 'text' || node.type === 'inlineCode') return node.value;
  if (node.type === 'break') return ' ';
  return 'children' in node ? node.children.map(plain).join('') : '';
}

const line = (node: Nodes) => plain(node).replace(/\s+/g, ' ').trim();

/**
 * A document's title and its opening, as plain words: headings, paragraphs and lists. Code,
 * tables, pictures and HTML stay out.
 */
export function openingOf(markdown: string): { title?: string; blocks: Block[] } {
  const tree: Root = parser.parse(markdown.replace(FRONT_MATTER, '').slice(0, LENGTH));
  const blocks: Block[] = [];
  let title: string | undefined;
  const add = (kind: Block['kind'], text: string, done?: boolean | null) => {
    if (text) blocks.push({ kind, text, ...(typeof done === 'boolean' && { done }) });
  };
  const visit = (nodes: readonly Nodes[]) => {
    for (const node of nodes) {
      if (blocks.length >= BLOCKS) return;
      if (node.type === 'heading') {
        if (!title && !blocks.length) title = line(node) || undefined;
        else add('heading', line(node));
      } else if (node.type === 'paragraph') add('text', line(node));
      else if (node.type === 'blockquote') visit(node.children);
      else if (node.type === 'list')
        for (const item of node.children) {
          const [first, ...rest] = item.children;
          if (first?.type === 'paragraph') add('item', line(first), item.checked);
          visit(first?.type === 'paragraph' ? rest : item.children);
        }
    }
  };
  visit(tree.children);
  // A heading with nothing under it says nothing: what it named was code or a table.
  const kept = blocks.filter(
    (block, at) => block.kind !== 'heading' || (blocks[at + 1] ?? block).kind !== 'heading',
  );
  return { title, blocks: kept.slice(0, BLOCKS) };
}
