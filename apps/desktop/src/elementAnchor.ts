import type { CommentAnchor } from './commentStore';

// The host keeps only exact/prefix/suffix. Use a versioned prefix to distinguish
// an element from quoted text, including on hosts that predate the picker.
const PREFIX = 'river-pilot:element:1:';
const TAGS = `main article aside section nav header footer address div span p h1 h2 h3 h4 h5 h6
  blockquote pre code kbd samp b i u em strong s small sub sup time mark ins del abbr cite q
  ol ul li dl dt dd figure figcaption picture img audio video canvas svg g path rect circle ellipse
  polygon polyline line text tspan use image table caption thead tbody tfoot tr th td hr a button
  details summary dialog label form input textarea select output meter progress fieldset legend menu`.split(
  /\s+/,
);
const tags = new Set(TAGS);
const MAX_DEPTH = 32;

// Labels come only from the saved source, never arbitrary strings from the
// page. Require a match to the rendered text and exclude editable/hidden data.
const EXCLUDE =
  'script,style,template,noscript,input,textarea,select,option,output,[hidden],[aria-hidden="true"],[contenteditable],[data-private]';
function sourceLabel(html: string, path: string, checksum: number) {
  // Rich pages can embed megabytes of assets. Never reparse those for a label.
  if (html.length > 128_000) return '';
  const node = new DOMParser().parseFromString(html, 'text/html').querySelector(path);
  if (
    !node ||
    node.closest(EXCLUDE) ||
    node
      .closest('[style]')
      ?.getAttribute('style')
      ?.match(/display\s*:\s*none|visibility\s*:\s*hidden/i)
  )
    return '';
  // Read only direct text, never descend into a form, hidden span or script.
  let text = '';
  for (const child of node.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) text += (child as Text).substringData(0, 128);
    if (text.length >= 128) break;
  }
  text = text.replace(/\s+/g, ' ').trim().slice(0, 128);
  let value = 0;
  for (let i = 0; i < text.length; i++) value = (31 * value + text.charCodeAt(i)) >>> 0;
  if (value !== checksum || /[<>\p{Cc}\p{Cf}]/u.test(text)) return '';
  return Array.from(text).slice(0, 48).join('');
}

/** No free text, URLs, IDs, classes or form values cross the frame boundary.
 * The tag and one-based child position at each level form an exact CSS path.
 * Keep sibling counts too, so a deleted duplicate needn't select its neighbor. */
export function elementAnchor(
  path: unknown,
  counts: unknown,
  revision: number,
  identity: unknown,
  html?: string,
  checksum?: unknown,
): CommentAnchor | undefined {
  if (
    typeof path !== 'string' ||
    path.length > 1024 ||
    typeof counts !== 'string' ||
    counts.length > 224 ||
    typeof identity !== 'number' ||
    identity !== identity >>> 0
  )
    return;
  const steps = path.split(' > ');
  const sizes = counts.split('.');
  if (
    steps.shift() !== 'body' ||
    !steps.length ||
    steps.length > MAX_DEPTH ||
    steps.length !== sizes.length
  )
    return;
  for (const [i, step] of steps.entries()) {
    const match = /^(\*|[a-z0-9]+):nth-child\(([1-9]\d{0,5})\)$/.exec(step);
    if (
      !match ||
      (match[1] !== '*' && !tags.has(match[1])) ||
      !/^[1-9]\d{0,5}$/.test(sizes[i]) ||
      Number(match[2]) > Number(sizes[i])
    )
      return;
  }
  const label =
    html && typeof checksum === 'number' && checksum ? sourceLabel(html, path, checksum) : '';
  return { exact: path, prefix: `${PREFIX}${revision}:${identity}:${label}`, suffix: counts };
}

export function elementTarget(anchor?: CommentAnchor) {
  if (!anchor?.prefix?.startsWith(PREFIX)) return;
  const fields = /^(\d+):(\d+):([^<>\p{Cc}\p{Cf}]{0,48})$/u.exec(
    anchor.prefix.slice(PREFIX.length),
  );
  if (!fields) return;
  const revision = Number(fields[1]);
  const identity = Number(fields[2]);
  const preview = fields[3];
  if (
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    !elementAnchor(anchor.exact, anchor.suffix, revision, identity)
  )
    return;
  const steps = anchor.exact
    .split(' > ')
    .slice(1)
    .map((step) => step.replace(':nth-child(', ' ').replace(')', '').replace('*', 'element'));
  const label = preview ? `${steps.at(-1)} · “${preview}”` : steps.slice(-3).join(' › ');
  return { revision, identity, label, preview, path: anchor.exact, counts: anchor.suffix };
}

/** Installed in the sandbox, not the app. A shield in the parent owns all
 * picking gestures: no page clicks, native link routing or reply gestures. */
export const ELEMENT_RUNTIME = String.raw`(() => {
  const tags = new Set(${JSON.stringify(TAGS)});
  let current = null;
  // While the page lives, distinguish even identical siblings moved in place.
  const picked = new Map();
  const mark = document.createElement('style');
  const checksum = text => {
    let value = 0;
    for (let i = 0; i < text.length; i++) value = (31 * value + text.charCodeAt(i)) >>> 0;
    return value;
  };
  const textOf = node => {
    if (!node || node.closest(${JSON.stringify(EXCLUDE)})) return '';
    let text = '';
    for (let child = node.firstChild, i = 0; child && i < 32; child = child.nextSibling, i++) {
      if (child.nodeType === Node.TEXT_NODE) text += child.substringData(0, 128);
      if (text.length >= 128) break;
    }
    return text.replace(/\s+/g,' ').trim().slice(0,128);
  };
  // A reordered card can still occupy the same position. Compare nearby
  // visible words as well as structure, without sending the words themselves.
  const identify = node => {
    const words = [textOf(node)];
    for (let i = 0; i < 3 && node && node !== document.body; i++, node = node.parentElement) {
      for (let child = node.firstElementChild, j = 0; child && j < 5; j++, child = child.nextElementSibling) {
        if (visible(child)) words.push(textOf(child));
      }
    }
    return { checksum: checksum(words[0]), identity: checksum(words.join('\n')) };
  };
  const describe = (element) => {
    const steps = [], counts = [];
    for (let node = element; node && node !== document.body; node = node.parentElement) {
      const container = node.parentElement;
      if (!container || steps.length >= ${MAX_DEPTH} || container.childElementCount > 999999) return;
      const tag = tags.has(node.localName) ? node.localName : '*';
      const index = Array.prototype.indexOf.call(container.children, node) + 1;
      steps.unshift(tag + ':nth-child(' + index + ')');
      counts.unshift(container.childElementCount);
    }
    if (steps.length) return { path: 'body > ' + steps.join(' > '), counts: counts.join('.') };
  };
  const visible = node => node && node !== document.body && document.body.contains(node) &&
    !node.closest('script,style,template,noscript,[hidden]') && node.getClientRects().length &&
    getComputedStyle(node).visibility === 'visible';
  const step = (reverse) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
    if (document.body.contains(current)) walker.currentNode = current;
    for (let i = 0; i < 2048; i++) {
      let node = reverse ? walker.previousNode() : walker.nextNode();
      if (!node || node === document.body) {
        if (reverse) {
          walker.currentNode = document.body;
          while (walker.lastChild()) {}
          node = walker.currentNode;
        } else node = walker.currentNode = document.body.firstElementChild || document.body;
      }
      if (visible(node)) return node;
      if (node === current || node === document.body) break;
    }
  };
  window.addEventListener('message', event => {
    const data = event.data;
    if (event.source !== window.parent || data?.type !== 'river-pilot.element' || !document.body) return;
    const { action, x, y } = data;
    let node;
    if (action === 'locate') {
      node = document.body;
      for (const n of data.path.matchAll(/:nth-child\((\d+)\)/g)) node = node?.children[Number(n[1])-1];
    } else if (action === 'step') node = step(data.reverse);
    else if (action === 'parent') node = current?.parentElement === document.body ? current : current?.parentElement;
    else if (action === 'pick' && x === undefined) node = current;
    else if (action === 'hover' || action === 'pick' || action === 'scroll') {
      if (action === 'scroll') window.scrollBy(data.dx, data.dy);
      node = document.elementFromPoint(x, y);
      if (action === 'hover' && current === node) return;
    }
    let target = visible(node) && describe(node);
    if (target && data.id) Object.assign(target, identify(node));
    if (action === 'pick' && target) {
      if (picked.size >= 128) picked.delete(picked.keys().next().value);
      picked.set(target.path, new WeakRef(node));
    }
    if (action === 'locate') {
      const original = picked.get(data.path)?.deref();
      if (target?.path !== data.path || target?.counts !== data.counts || target?.identity !== data.identity ||
          (original?.isConnected && original !== node)) target = null;
    }
    current = target ? node : null;
    if (current) {
      const saved = action === 'locate' || action === 'pick';
      mark.textContent = target.path + '{outline: 3px ' + (saved ? 'solid' : 'dashed') + ' #e99b17 !important; outline-offset: -2px !important; box-shadow: inset 0 0 0 9999px rgb(245 165 36 / .14) !important}';
      if (!mark.isConnected) document.head.append(mark);
      if (action === 'locate' || action === 'step' || action === 'parent') current.scrollIntoView({block:'center', inline:'nearest'});
    } else mark.remove();
    if (data.id) window.parent.postMessage({type:'river-pilot.elementResult', id:data.id, ...target}, '*');
  });
})();`;
