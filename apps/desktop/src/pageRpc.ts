/**
 * The page bridge in the MCP Apps dialect: JSON-RPC 2.0 over `postMessage`
 * between an artifact page (the View) and River Pilot (the Host), as the
 * MCP Apps extension specifies it (`ui/initialize`, `ui/message`,
 * `ui/open-link`, ...). A page written for MCP Apps hosts, by hand or with
 * the `@modelcontextprotocol/ext-apps` SDK, talks to River Pilot unchanged.
 *
 * Messages to the thread and links ride the same gates as `river-pilot.reply`
 * and `river-pilot.open` (`pageBridge.ts`): the user's Always or Never, one
 * per trusted gesture in the frame, and the rate limit. Methods that change
 * nothing (`ui/initialize`, `ping`, logging) need none of them.
 */

import { parsePageMessage, type ParsedPageMessage } from './pageBridge';

/** The MCP Apps protocol version River Pilot speaks. */
export const MCP_APPS_PROTOCOL = '2026-01-26';

/** JSON-RPC error codes. */
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;
/** MCP Apps' code for a request the host or user declined. */
export const RPC_DENIED = -32000;

const MAX_METHOD_CHARS = 128;
const MAX_ID_CHARS = 64;

export type RpcId = string | number;

export type PageRpc =
  | { kind: 'request'; id: RpcId; method: string; params: Record<string, unknown> }
  | { kind: 'notification'; method: string; params: Record<string, unknown> };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Whether `raw` claims to be JSON-RPC, whatever else is wrong with it. */
export const isJsonRpc = (raw: unknown): boolean => isRecord(raw) && raw.jsonrpc === '2.0';

/** The JSON-RPC id of `raw`, when it carries a usable one. */
function idOf(raw: Record<string, unknown>): RpcId | undefined {
  const id = raw.id;
  if (typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_CHARS) return id;
  if (typeof id === 'number' && Number.isSafeInteger(id)) return id;
  return undefined;
}

/**
 * A request or notification from a page, or null for anything else: a
 * response (River Pilot sends the page no requests), a malformed message, or
 * one that is not JSON-RPC at all.
 */
export function parsePageRpc(raw: unknown): PageRpc | null {
  if (!isRecord(raw) || raw.jsonrpc !== '2.0') return null;
  const { method } = raw;
  if (typeof method !== 'string' || !method || method.length > MAX_METHOD_CHARS) return null;
  if (raw.params !== undefined && !isRecord(raw.params)) return null;
  const params = (raw.params as Record<string, unknown> | undefined) ?? {};
  if (!('id' in raw)) return { kind: 'notification', method, params };
  const id = idOf(raw);
  return id === undefined ? null : { kind: 'request', id, method, params };
}

/** The id of a malformed request, so it can still be answered with an error. */
export function malformedRequestId(raw: unknown): RpcId | undefined {
  return isRecord(raw) && raw.jsonrpc === '2.0' && typeof raw.method === 'string'
    ? idOf(raw)
    : undefined;
}

export const rpcResult = (id: RpcId, result: Record<string, unknown>) => ({
  jsonrpc: '2.0' as const,
  id,
  result,
});

export const rpcError = (id: RpcId, code: number, message: string) => ({
  jsonrpc: '2.0' as const,
  id,
  error: { code, message },
});

/** A notification from River Pilot to the page. */
export const rpcNotification = (method: string, params: Record<string, unknown>) => ({
  jsonrpc: '2.0' as const,
  method,
  params,
});

const RPC_NONCE = 'rpc-';

/**
 * A nonce for a JSON-RPC request carried through the reply gates as a
 * `river-pilot.reply` or `river-pilot.open`. It names one request of one page
 * load, so nothing about it is kept past the page.
 */
export const rpcNonce = () => `${RPC_NONCE}${crypto.randomUUID()}`;
export const isRpcNonce = (nonce: string | undefined): nonce is string =>
  !!nonce?.startsWith(RPC_NONCE);

/** What the page hears when River Pilot does not send its message or open its link. */
export function deniedMessage(status: 'dismissed' | 'limited' | 'failed'): string {
  if (status === 'dismissed') return 'The user declined this page’s messages';
  if (status === 'limited') return 'Too many messages from this page; try again in a minute';
  return 'River Pilot could not do this. A page messages and opens links only on a click or key press in it';
}

/**
 * The `river-pilot.reply` that a `ui/message` request stands for, or a reason
 * it cannot be one. MCP Apps sends content as a list of blocks (and, in its
 * first version, one block); River Pilot takes text blocks only.
 */
export function messageFromRpc(
  params: Record<string, unknown>,
  nonce: string,
): ParsedPageMessage | string {
  if (params.role !== undefined && params.role !== 'user') return 'Only role "user" is supported';
  const blocks = Array.isArray(params.content) ? params.content : [params.content];
  const texts: string[] = [];
  for (const block of blocks) {
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string')
      return 'Only text content is supported';
    texts.push(block.text);
  }
  const message = parsePageMessage({ type: 'river-pilot.reply', text: texts.join('\n\n'), nonce });
  return message ?? 'The message is empty or longer than 2,000 characters';
}

/** The `river-pilot.open` that a `ui/open-link` request stands for, or a reason it cannot be one. */
export function linkFromRpc(
  params: Record<string, unknown>,
  nonce: string,
): ParsedPageMessage | string {
  const message = parsePageMessage({ type: 'river-pilot.open', url: params.url });
  if (message?.type !== 'river-pilot.open') return 'The link is missing or too long';
  return { ...message, nonce };
}

/** River Pilot's theme tokens under the MCP Apps names a page may style itself with. */
const STYLE_TOKENS: Record<string, string> = {
  '--color-background-primary': '--canvas',
  '--color-background-secondary': '--surface',
  '--color-background-tertiary': '--panel',
  '--color-background-inverse': '--accent',
  '--color-background-danger': '--error-bg',
  '--color-background-success': '--success-bg',
  '--color-background-warning': '--warning-bg',
  '--color-background-disabled': '--hover',
  '--color-text-primary': '--text',
  '--color-text-secondary': '--muted',
  '--color-text-tertiary': '--subtle',
  '--color-text-inverse': '--accent-ink',
  '--color-text-info': '--unread',
  '--color-text-danger': '--error',
  '--color-text-success': '--success',
  '--color-text-warning': '--warning',
  '--color-text-disabled': '--control',
  '--color-border-primary': '--border',
  '--color-border-secondary': '--border',
  '--color-border-danger': '--error',
  '--color-border-success': '--success',
  '--color-border-warning': '--warning',
  '--color-ring-primary': '--accent',
  '--font-mono': '--mono',
};

/** The MCP Apps style variables for River Pilot's current theme. */
export function hostStyles(root: Element = document.documentElement): Record<string, string> {
  const style = getComputedStyle(root);
  const variables: Record<string, string> = {};
  for (const [name, token] of Object.entries(STYLE_TOKENS)) {
    const value = style.getPropertyValue(token).replace(/\s+/g, ' ').trim();
    if (value) variables[name] = value;
  }
  const sans = document.body
    ? getComputedStyle(document.body).fontFamily.replace(/\s+/g, ' ').trim()
    : '';
  if (sans) variables['--font-sans'] = sans;
  return variables;
}

/** What River Pilot offers a page, as `ui/initialize` answers it. */
export function initializeResult(options: {
  theme: 'light' | 'dark';
  /** Whether the page may message its thread and open links (`pageReplies`). */
  replies: boolean;
  /** Whether the page has tools to call (`pageTools.ts`): an artifact's page does. */
  tools?: boolean;
  /** Whether the page may ask its thread's model (`pageModel.ts`): an artifact's page may. */
  sampling?: boolean;
  width?: number;
  height?: number;
  styles?: Record<string, string>;
}) {
  const { theme, replies, tools, sampling, width, height, styles } = options;
  return {
    protocolVersion: MCP_APPS_PROTOCOL,
    hostInfo: { name: 'River Pilot', version: '1' },
    hostCapabilities: {
      logging: {},
      downloadFile: {},
      ...(replies ? { message: { text: {} }, openLinks: {} } : {}),
      ...(tools ? { serverTools: {} } : {}),
      ...(sampling ? { sampling: {} } : {}),
    },
    hostContext: {
      theme,
      displayMode: 'inline',
      availableDisplayModes: ['inline'],
      platform: 'desktop',
      userAgent: 'River Pilot',
      locale: navigator.language,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(width && height ? { containerDimensions: { width, height } } : {}),
      ...(styles && Object.keys(styles).length ? { styles: { variables: styles } } : {}),
    },
  };
}

/** Most files one `ui/download-file` saves, and the largest of them, in bytes. */
export const MAX_DOWNLOAD_FILES = 8;
export const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
/** Longest file name a page suggests, in characters. */
const MAX_FILE_NAME = 120;

const EXTENSIONS: Record<string, string> = {
  'text/csv': 'csv',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/html': 'html',
  'application/json': 'json',
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/svg+xml': 'svg',
};

/**
 * The name a page's file saves as: the last part of its URI, without
 * anything a file name cannot hold, or `download` with an extension for its
 * type.
 */
export function downloadName(uri: string, mimeType?: string): string {
  let last = uri.split(/[?#]/)[0].split(/[/\\]/).pop() ?? '';
  try {
    last = decodeURIComponent(last);
  } catch {
    // Kept as written.
  }
  const name = [...last.replace(/[\p{Cc}<>:"/\\|?*]+/gu, '-').replace(/^[\s.]+|[\s.]+$/g, '')]
    .slice(0, MAX_FILE_NAME)
    .join('');
  if (name) return name;
  const extension = mimeType ? EXTENSIONS[mimeType.split(';')[0].trim().toLowerCase()] : undefined;
  return extension ? `download.${extension}` : 'download';
}

/** The bytes of base64 `text`, or undefined when it is not base64. */
function base64Bytes(text: string): Uint8Array | undefined {
  try {
    const binary = atob(text.replace(/\s+/g, ''));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return undefined;
  }
}

/**
 * The files a `ui/download-file` request offers, each with the name it saves
 * as, or why it cannot: River Pilot saves only what the page includes (MCP
 * embedded resources, as `text` or base64 `blob`), never a link to fetch.
 */
export function downloadsFromRpc(
  params: Record<string, unknown>,
): { name: string; bytes: Uint8Array }[] | string {
  const { contents } = params;
  if (!Array.isArray(contents) || !contents.length) return 'Name at least one file in contents';
  if (contents.length > MAX_DOWNLOAD_FILES) return `At most ${MAX_DOWNLOAD_FILES} files at once`;
  const files: { name: string; bytes: Uint8Array }[] = [];
  for (const content of contents) {
    if (isRecord(content) && content.type === 'resource_link')
      return 'River Pilot saves only files the page includes, not links to fetch';
    const resource =
      isRecord(content) && content.type === 'resource' ? content.resource : undefined;
    if (!isRecord(resource) || typeof resource.uri !== 'string')
      return 'Each file is an embedded resource with a uri';
    const mimeType = typeof resource.mimeType === 'string' ? resource.mimeType : undefined;
    const bytes =
      typeof resource.text === 'string'
        ? new TextEncoder().encode(resource.text)
        : typeof resource.blob === 'string'
          ? base64Bytes(resource.blob)
          : undefined;
    if (!bytes) return 'Each file has its text, or its bytes as base64 in blob';
    if (bytes.length > MAX_DOWNLOAD_BYTES) return 'A file is at most 20 MiB';
    files.push({ name: downloadName(resource.uri, mimeType), bytes });
  }
  return files;
}
