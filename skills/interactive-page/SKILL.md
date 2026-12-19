---
name: interactive-page
description: Build self-contained interactive HTML pages that send user choices back to this River Pilot thread via parent.postMessage.
---

# Interactive HTML Pages

Use this skill when building an interactive HTML file (such as a multi-question
decision form, architecture picker, review checklist, or parameter tuner) that
opens in River Pilot's workspace preview and sends the user's choice back into this
thread.

## Page rules

- **Single self-contained HTML file**: inline all CSS and JavaScript, use inline
  SVG or `data:` URLs (or workspace-relative `<img>` files), and make zero
  external network requests (no CDNs, fonts, or `fetch` calls — the preview CSP
  blocks network access).
- **Respect River Pilot's sandbox**: the page runs in an opaque origin
  (`sandbox="allow-scripts"`). Do not rely on `localStorage`, `sessionStorage`,
  cookies, `alert()`/`confirm()`/`prompt()`, `<form action>`, or `window.open`.
- **Open the page**: write the `.html` file in the workspace and call
  `ui { action: "open_document", document: "<path>" }`.

## Sending a reply to the thread

Call `parent.postMessage` **only inside a real click or key handler**, once per
click (never on page load or inside timers). River Pilot takes one message per
trusted click or key press it saw inside the preview, within 1.5 seconds, while
the preview has the keyboard; anything else is ignored:

```html
<button data-answer="cache">Use the cache</button>
<button data-answer="fresh">Compute fresh</button>
<p id="status"></p>
<script>
  for (const button of document.querySelectorAll('button[data-answer]')) {
    button.addEventListener('click', () => {
      parent.postMessage(
        {
          type: 'river-pilot.reply',
          text: button.textContent.trim(),
          data: { question: 'caching', choice: button.dataset.answer },
        },
        '*',
      );
      document.getElementById('status').textContent = 'Sending…';
    });
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    if (event.data && event.data.type === 'river-pilot.ack') {
      document.getElementById('status').textContent =
        {
          sent: 'Sent to the thread.',
          dismissed: 'Not sent.',
          limited: 'Too many replies just now; try again in a moment.',
          failed: 'River Pilot could not send it; it will offer to retry.',
        }[event.data.status] ?? '';
    }
  });
</script>
```

## Protocol & bounds

- **`river-pilot.reply`**: `{ type: "river-pilot.reply", text: string, data?: JsonValue }`
  - Only the own keys `type`, `text`, and optional `data` are accepted.
  - `text`: concise, human-readable summary (`1–2,000` chars, `<= 6,000` UTF-8
    bytes). The first time, River Pilot asks the user whether this page may
    interact with chat (**Always** or **Never**), without showing the text;
    after **Always**, each reply goes to the thread on its click. Write every
    reply so it stands on its own in the thread, as the user's choice.
  - `data`: optional JSON-serializable payload (`<= 8 KiB`, nesting depth
    `<= 8`). Batch multi-question forms behind one **Submit** button with an
    `answers` map in `data`.
- **`river-pilot.ack`** (host → page): `{ type: "river-pilot.ack", status: "sent" | "dismissed" | "limited" | "failed" }`
  posted back once the reply is saved to River Pilot's outbox (`sent`), when the user
  chose **Never** or the reply was dropped before it went (`dismissed`, also
  for every reply after Never), past the rate limit of 5 a minute (`limited`),
  or when River Pilot could not save it (`failed`; River Pilot offers the user a retry).
- **`river-pilot.open`** (optional): `{ type: "river-pilot.open", url: string }` opens an
  allowlisted URL (`https:`, `http:`, `mailto:`, `thread:`, or workspace path)
  on click.

## The MCP Apps dialect

River Pilot also speaks MCP Apps' JSON-RPC 2.0 over `postMessage`, so a page
written for MCP Apps hosts works here unchanged. Use it for new pages that
should also run elsewhere; the same gates apply (Always or Never, one message
per click, the rate limit), and every request gets a JSON-RPC answer:

```html
<script>
  let next = 1;
  const pending = new Map();
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const id = next++;
      pending.set(id, { resolve, reject });
      parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
    });
  window.addEventListener('message', (event) => {
    const { id, result, error } = event.data ?? {};
    if (event.source !== window.parent || !pending.has(id)) return;
    const { resolve, reject } = pending.get(id);
    pending.delete(id);
    error ? reject(new Error(error.message)) : resolve(result);
  });
  const host = call('ui/initialize', {
    appInfo: { name: 'Caching choice', version: '1' },
    appCapabilities: {},
    protocolVersion: '2026-01-26',
  });
  // In a click handler:
  // call('ui/message', { role: 'user', content: [{ type: 'text', text: 'Use the cache' }] })
</script>
```

- `ui/initialize` answers `hostCapabilities` (`message` and `openLinks` only
  when page replies are on) and `hostContext` (`theme`, `styles.variables`
  with River Pilot's colours and fonts under the MCP Apps names, `locale`,
  `timeZone`). Send `ui/notifications/initialized` after it.
- `ui/message` (text blocks only) goes to the thread as a page reply;
  `ui/open-link` opens a link as `river-pilot.open` does. Both answer `{}`
  once done, or error `-32000` with the reason (declined, no click, rate
  limit).
- An artifact's page (a brief) also has two tools, through `tools/call`:
  `read_data` and `write_data`, its shared data. Keep anything that grows or
  that people add to (votes, rows, cards) there instead of in `localStorage`:
  it holds far more, and you can read and edit it with your own `read_data`
  and `write_data` tools. For example
  `call('tools/call', { name: 'write_data', arguments: { collection: 'votes', key: voter, value: { choice } } })`
  and `call('tools/call', { name: 'read_data', arguments: { collection: 'votes' } })`,
  whose `structuredContent.records` lists `{ collection, key, value, revision }`.
- An artifact's page also keeps the files the user picks in it: read an
  `<input type="file">` with `FileReader`, then
  `call('tools/call', { name: 'write_file', arguments: { name, mimeType, data: base64 } })`;
  `list_files` and `read_file` (`structuredContent.data` is base64) bring
  them back on the next visit. You read text files with `read_artifact_file`.
- Offer a file the page made with
  `call('ui/download-file', { contents: [{ type: 'resource', resource: { uri: 'votes.csv', mimeType: 'text/csv', text } }] })`
  (or base64 `blob` for bytes) in a click handler: River Pilot asks the user
  where to save it. `{ isError: true }` means they cancelled.
- An artifact's page can read the user's connectors (Linear, GitHub, Notion,
  …): `call('tools/call', { name: 'connectors', arguments: {} })` lists them
  and their tools, and
  `call('tools/call', { name: 'connector_read', arguments: { connector: 'linear', tool: 'list_issues', arguments: { … } } })`
  runs a read-only one; `content[0].text` is its answer, often JSON. The
  user allows each artifact once, so the first read can wait, and a page
  without connectors gets an error result: show it and carry on.
- An artifact's page can ask the thread's model with
  `call('sampling/createMessage', { messages: [{ role: 'user', content: { type: 'text', text } }], systemPrompt, maxTokens: 400 })`;
  the answer's `content.text` is the reply. The user allows each artifact
  once, so the first question can wait; show that it is asking, and handle a
  refusal (`-32000`) or failure without breaking the page. Text only, no
  tools, 10 questions a minute: ask on a click, not on every keystroke.
- An artifact's page can read text aloud with the computer's voice:
  `call('tools/call', { name: 'speak', arguments: { text, language: 'es', rate: 1 } })`
  answers once it is said (`structuredContent.result` is `completed` or
  `stopped`), and `stop_speaking` stops it. Plain text, up to 2,000
  characters a call; a new call replaces the one speaking. It works only
  while the user is in the page (call it from a click), and `tools/list`
  leaves both out where the computer has no voice: then hide the speaker
  button. Keep the text on screen too.
- `ping` and `notifications/message` (logging) work; methods River Pilot does
  not offer answer `-32601`.
