# Interactive HTML Previews

River Pilot previews `.html` files directly in an isolated, opaque-origin frame
(`river-pilot-page:` with `sandbox="allow-scripts"`), so client-side JavaScript works
out of the box for both workspace files and agent-generated HTML pages without
sharing River Pilot's origin, storage, network, or IPC.

## Security Boundaries

- **Opaque origin**: previews run with `sandbox="allow-scripts"` (never
  `allow-same-origin`), so `self.origin === "null"`. Page scripts cannot access
  `parent.document`, `parent.__TAURI_INTERNALS__`, `parent.localStorage`,
  `sessionStorage`, cookies, popups, modals, forms, or top-frame navigation.
- **No external network**: `river-pilot-page:` serves unmodified HTML bytes with a
  strict `Content-Security-Policy` header (`default-src 'none'`; inline scripts
  and styles allowed; `img-src` limited to the preview's own session plus
  `data:` and `blob:`; `connect-src` limited to `data:` and `blob:`, which hold
  only what the page already has, plus the single exact-path
  `/__riverPilot_state__` endpoint when persistent `localStorage` is enabled). Relative workspace images render visually while keeping
  `<canvas>` tainted and workspace `fetch()` blocked.
- **Zero HTML rewriting**: River Pilot serves the file bytes as written. Trusted
  `<a href>` clicks and `⌘E` / `Ctrl+E` quote selection are observed from an
  isolated WebKit script world (`river-pilot-preview-world`) invisible to page scripts.
- **Visible lifetime**: switching to another tab or hiding the workspace pane
  unmounts the preview iframe and closes its `river-pilot-page:` session.
- **Build-specific preview scheme**: open-source builds serve previews on
  `river-pilot-page:` (`river-pilot-page://<session>/...` on macOS and Linux, or
  `http://river-pilot-page.<session>.localhost/...` on Windows WebView2).
  Distribution flavors that register a distinct `AppFlavor::page_scheme`
  (conventionally `<url_scheme>-page:`) use that build's scheme instead so
  side-by-side builds stay isolated. Preview rendering works on Windows, while
  the isolated script-world bridge (trusted link clicks, quote selection, and
  page-to-thread replies) currently requires macOS or Linux.

## Page-to-Thread Replies (Opt-In)

Page-to-thread replies and the optional `interactive-page` skill are **off by
default** so they add zero prompt overhead until enabled.

Turn them on in **Settings → Agent → HTML previews** (`pageReplies = true` in
`config.toml`; keys use camelCase and unknown keys fail parsing):

1. Agents receive the optional built-in `interactive-page` skill on each
   thread's next turn.
2. Interactive HTML previews can post structured replies to the open thread from
   inside a real click/submit handler:

```html
<button id="choose">Use SQLite</button>
<script>
  document.getElementById('choose').addEventListener('click', () => {
    parent.postMessage(
      {
        type: 'river-pilot.reply',
        text: 'Use SQLite',
        data: { storage: 'sqlite' },
      },
      '*',
    );
  });

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent) return;
    if (event.data?.type === 'river-pilot.ack') {
      console.log('River Pilot reply status:', event.data.status); // 'sent' | 'dismissed' | 'limited' | 'failed'
    }
  });
</script>
```

`pageReplies` is configured per host. Toggling **Let HTML previews reply to
threads** in desktop Settings writes `pageReplies` only to the desktop host's
own `config.toml` (the daemon the window attaches to): turning it on enables
preview replies in the window (on macOS and Linux) and lists the
`interactive-page` skill for threads running on that host. For agents on a
linked remote host to receive the `interactive-page` skill, add
`pageReplies = true` to that host's own `config.toml`
([Where settings live](settings.md#where-settings-live)); its daemon reloads
`config.toml` when it changes and includes the skill on each thread's next turn.

### Gates & Attribution

- **One message per gesture, with the keyboard in the frame**: River Pilot accepts a
  `river-pilot.reply` or `river-pilot.open` only from the preview iframe it shows, only
  while the frame has the keyboard, and only when paired with an unused trusted
  click or key press that River Pilot's isolated script world saw in that frame and
  timed (within 1.5 seconds after the gesture, with 5 ms of clock skew). Each
  gesture authorizes at most one message; a second message from the same click, a
  load-time post, or any other message without an eligible unused gesture is
  ignored (because pairing is time-based, a timer firing within 1.5 seconds of an
  unused gesture can still consume it). Moving the keyboard out of the frame, or
  turning replies off, voids whatever was pending.
- **Schema & rate limits**: `text` must be 1–2,000 characters (`<= 6,000` UTF-8
  bytes); optional `data` must be JSON `<= 8 KiB` with depth `<= 8`; at most 5
  sent replies per minute per document; past that, a notice above the preview
  says so until the minute frees a place.
- **Asking once: Always or Never**: an HTML preview shows nothing about
  replies until its page first tries to send one. Then River Pilot holds that reply
  and shows a stripe above the preview asking **Allow this page to interact
  with chat?**, with an (i) that explains the details and two answers:
  - **Always** sends the held reply, and each later reply goes on its own
    click or key press in the page, within the rate limit.
  - **Never** dismisses the held reply and ignores the file's replies after
    that, without asking again.

  Once answered, a speech-bubble icon at the right of the document's action row
  shows the answer: in the accent colour while replies are allowed, struck
  through while they are blocked, each with a tooltip saying so. Clicking it
  switches between the two and persists the change immediately.

  River Pilot never shows the reply's text before sending it, so the model is told
  the user did not review it. The answer is persisted in this app's local
  storage per `(thread, host, file path)` (bounded to the 500 most recently used
  entries): it stays in effect across thread switches, file edits on disk, and
  River Pilot restarts until you change it with the replies icon (or delete the
  thread or clear local history). Different threads and different hosts with the
  same path ask separately. Turning **Let HTML previews reply to threads** off
  in Settings immediately stops all page replies, hides the banner and icon, and
  drops any pending or held replies while keeping saved per-file choices dormant
  until you turn the setting back on.
- **What the page hears**: `river-pilot.ack` with `status` `sent` once the reply is
  saved to River Pilot's outbox; `dismissed` after **Never**, a dismissed failure, or
  a switch to blocked, turning replies off, or switching threads while a
  question is unanswered dropping a reply held for the answer or kept for Retry; `limited` past the rate limit (a
  notice above the preview says so until a place frees); and `failed` when
  River Pilot could not save it. A failed reply is kept while the page stays
  allowed: a notice above the preview offers **Retry**. At most 8 of a page's
  replies are held for the answer, failed, or being sent at once; past that,
  its next reply is refused and the notice says so.
- **Hosts that predate page replies**: a reply is sent typed only when both
  this computer's daemon and the thread's host take page replies; otherwise
  River Pilot says the host cannot take them, and every link between them refuses a
  typed reply rather than dropping its attribution.
- **Prompt & transcript attribution**: Sent replies appear in the transcript
  with a **From `<file>`** chip that opens the file on the machine it came from
  (older clients display `"From <file>: <text>"`), are framed to the model as
  page-produced output rather than direct typed instructions, do not expand
  `@thread` mentions, and are excluded from automatic user memory capture. The
  content hash is the SHA-256 of the exact live bytes the preview currently
  serves.

## The MCP Apps Dialect

Pages can also talk to River Pilot in the
[MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) dialect:
JSON-RPC 2.0 over `postMessage`, protocol version `2026-01-26`, as pages built
for MCP Apps hosts (by hand or with `@modelcontextprotocol/ext-apps`) already
do. River Pilot is the host; `src/pageRpc.ts` reads the messages.

| Method | River Pilot's answer |
| --- | --- |
| `ui/initialize` | `protocolVersion`, `hostInfo`, `hostCapabilities` (`logging`, plus `message` and `openLinks` while page replies are on, and `serverTools` and `sampling` for an artifact's page) and `hostContext` (`theme`, `displayMode: "inline"`, `platform: "desktop"`, `locale`, `timeZone`, the frame's size, and River Pilot's colours and fonts as MCP Apps style variables) |
| `ui/message` | Sent to the thread as a page reply, text blocks only; `{}` once saved |
| `ui/open-link` | Opened as `river-pilot.open` opens a link; `{}` once opened |
| `tools/list`, `tools/call` | An artifact's page: `read_data` and `write_data`, its shared data, `list_files`, `read_file` and `write_file`, its files, and, once the user allows it, `connectors` and `connector_read`, reads through the user's connectors (below). Other pages: no tools |
| `sampling/createMessage` | An artifact's page, once the user allows it: the answer of its thread's model, `{ role: "assistant", content: { type: "text", text }, model, stopReason }` (below). Other pages: error `-32000` |
| `ui/download-file` | Each embedded file (`text`, or base64 `blob`; no links to fetch) saved where the user picks in the save dialog; `{}`, or `{ isError: true }` when cancelled |
| `ui/request-display-mode` | `{ mode: "inline" }` |
| `ping` | `{}` |
| `notifications/message`, `ui/notifications/*` | No answer; logs go to the debug log |
| Anything else | Error `-32601` |

`ui/message` and `ui/open-link` pass the same gates as `river-pilot.reply`
and `river-pilot.open`: page replies on in Settings, the user's **Always**,
one per trusted gesture while the frame has the keyboard, and the rate limit.
A request they refuse is answered with error `-32000` and the reason; a
malformed request with `-32600` or `-32602`. Its answer is the only thing the
page hears (no `river-pilot.ack`), and nothing about it is kept past the page.

### Shared data

An artifact's page keeps collections of JSON records with the `read_data` and
`write_data` tools: a poll's votes, a tracker's rows. They need no gesture or
consent, like `localStorage`, but live on the host that owns the artifact
(`artifact_data` table, `crates/core/src/artifact_data.rs`), where the
thread's agents read and edit them with tools of the same names. Each record
has a collection, a key, a JSON value of at most 64 KiB, a revision that
counts its writes (pass the revision read to write only if nobody changed it
since) and who wrote it last (`page` or `agent`). An artifact keeps at most
25,000 records and 20 MiB; its records go with it when it or its thread is
deleted, and travel in the thread's archive. A page has at most 16 calls on
their way at once. A failed call answers a result with `isError: true` and
the reason, as MCP tools do.

### Files in and out

A page offers a file it made (a CSV, a chart as PNG) with `ui/download-file`:
up to 8 files of at most 20 MiB each, saved one save dialog at a time where the
user picks. River Pilot opens the dialog only while the page has the keyboard,
never two at once, and after the user cancels twice refuses the page's next
saves until it reloads.

An artifact's page keeps files the user picks in it (an `<input type="file">`
read with `FileReader`) with `write_file`, and reads them back with
`read_file` and `list_files`: at most 10 MiB a file, 200 files and 50 MiB per
artifact, in `artifact_files` on the host owning the artifact
(`crates/core/src/artifact_files.rs`). Agents list them and read text files
with `read_artifact_file`. They go with the artifact, and travel in the
thread's archive.

### Asking the model

An artifact's page asks the model of the thread that owns it with MCP's
`sampling/createMessage`: text messages (`user` and `assistant`, ending with
`user`), an optional `systemPrompt`, and no tools. River Pilot sends them to
that thread's model on the user's own provider, after a fixed preamble that
says a page wrote them, with nothing else from the thread: no chat, files,
records or tools. `maxTokens`, `temperature` and `modelPreferences` are
ignored. A thread running in Claude Code cannot be asked this way.

The page's first question waits on a stripe above it, **Allow this artifact to
ask this thread's model?**, until the user picks **Always** or **Never**,
remembered for that artifact in that thread (`localStorage`, apart from page
replies) and changed with the spark icon in the artifact's toolbar, which
breathes while a question is with the model. At most 4 questions wait for that
answer, and 3 are with the model at once; a refused one is answered `-32000`.
The engine (`ask_artifact_model`, `crates/core/src/artifact_model.rs`) holds
each artifact to 10 questions a minute, 50 messages and 64 KiB of text per
question, an 8 KiB system prompt and a 2 minute wait, refuses agents, and
stores nothing; a failure is answered `-32603` with its reason.

### Reading connectors

An artifact's page reads the work tools the user connected in Settings ›
Connectors (Linear, GitHub, Notion, …) through two tools, the ones a
thread's agent reads with: `connectors` lists them and their tools, and
`connector_read` runs a tool its server marks read-only, answering with the
tool's text. Nothing a page calls can change anything there.

The first read waits on a stripe, **Allow this artifact to read from your
connectors?**, answered and remembered like asking the model but on its own
(`localStorage` key `river-pilot-page-connector-grants`), and changed with the
plug icon in the artifact's toolbar. The artifact's own data and files need
no answer. The engine (`artifact_tool`, `crates/core/src/artifact_tools.rs`)
runs only those two tools, refuses agents and any thread whose agent may not
use them (a shared or restricted thread, the memory agent), holds each
artifact to 30 reads a minute with a 60 second wait, and stores nothing.

### Reading aloud

An artifact's page reads text aloud with the computer's own voices
(`speechSynthesis`, `apps/desktop/src/speech.ts`): `speak` takes plain text
of at most 2,000 characters, an optional BCP 47 `language` and a `rate` from
0.5 to 2, and answers `{ result: "completed" }` once it is said or
`{ result: "stopped" }`; `stop_speaking` stops it. The window answers both
itself, so nothing reaches the host or leaves the computer, and they need no
consent, only the user's presence: a page speaks only while it has the
keyboard. One reading plays at a time across the app, and a new one replaces
the last. Where the computer has no voice (a WebKitGTK built without speech
synthesis), `tools/list` leaves both out.

The artifact pane's **Read aloud** button reads the whole artifact, or the
text selected in its page, with the same voices; it shows **Stop reading**
while the artifact or its page speaks, and leaving the artifact stops it.

### Its own window

**Open in its own window** in an artifact's bar opens it in a window beside
River Pilot's, one window per artifact (`artifact.html`,
`apps/desktop/src-tauri/src/artifact_window.rs`). The window is River Pilot's
own page, made as the main one is: the same web storage (theme, page grants,
cached artifacts), the same navigation rule and the same preview bridge, and
`river-pilot-page:` serves it previews as it does the main window, never a
browser tab's page. It follows the artifact as its owner saves it, reading it
again when an `artifacts` row of its thread changes. A page there has every
tool it has in the pane (shared data, files, asking the model, connectors,
reading aloud), through the thread that keeps the artifact, under the same
consent; its replies to the thread (`ui/message`) are off, as are comments and
versions, which stay in the main window. The bar names the thread, which
brings the main window forward at it, and holds Read aloud and the page's
permission toggles. On macOS the bar is the title bar and ⌘W closes the
window (the menu bar's other actions bring the main window forward); on Linux
and Windows the system draws the title bar and Ctrl+W closes it. A download
from the page asks where to save over the window that asked.

### A page from files

A page too large for one tool call, such as an app prototype or a design board,
stays as files in the agent's workspace: an HTML page with the stylesheets,
scripts, images and fonts it links in its folder. The agent edits them with
its file tools and passes `path` (the page, or a folder holding `index.html`)
to `create_brief` instead of `text`, then to `update_brief` after each round of
changes, with no need to read the page back for its revision
(`crates/core/src/artifact_bundle.rs`). River Pilot inlines what the page links
by a relative address into one self-contained page and saves it as the
artifact's next version:

| Linked as | Becomes |
| --- | --- |
| `<link rel="stylesheet">`, CSS `@import` | `<style>` (an import's media list becomes `@media`) |
| `<script src>` | An inline script; a classic `defer` script moves to where the body ends |
| `<img src>`, `srcset`, `<video poster>`, media `src`, icons, CSS `url()` | `data:` addresses |

Only files in the page's folder or below it are read, never through a
symbolic link out of it, never a `.git` folder or River Pilot's own folders,
and only for an agent's own call on a thread of this computer. A missing file,
a link out of the folder, a stylesheet that imports itself, or a module
script that imports other files (which one page can't hold) fails the call
and names the file; network addresses are left as they are, load nothing,
and are listed back to the agent under `fromFiles.offline`. The bundled page
counts against the 2 MiB an artifact holds, and a page over it names its
largest files.

## Templates

An artifact's page can be a deck, a sheet, a whiteboard or a long document
without writing any script: the agent marks plain HTML (the
`artifact-templates` skill) and River Pilot adds the look and the behavior
(`apps/desktop/src/briefTemplates.ts`). The look applies wherever the page is
shown, including gallery thumbnails, printing and a downloaded copy, where
nothing runs; the behavior runs only in the reader, before the page's own
scripts.

| Marker | In the reader |
| --- | --- |
| `data-rp-deck` with `data-rp-slide` children | One 16:9 slide at a time, fitted to the pane, with a bar (previous, count, next, Notes, All slides). Arrows, Page Up/Down, space, Home, End, N for speaker notes (`data-rp-notes`), Esc for every slide at once. Layouts: `title`, `section`, `split`, `big-number`. |
| `table[data-rp-sheet]` | Cells edit in place (Enter, F2 or typing; Tab, arrows, Esc). Sort by a column, add and delete rows, Download CSV. `data-type="number"` columns sort by value, and `data-rp-totals` sums them. |
| `data-rp-board` with `data-rp-note` children | Sticky notes to drag, write on, recolor, add (or double-click the board) and delete. Arrow keys move a focused note. `data-rp-frame` draws a labelled area. |
| `data-rp-doc`, `data-rp-toc` | A readable column and a table of contents built from the `h2` and `h3` headings. |

What people change in a sheet or a board goes to the artifact's shared data
(collections `sheets` and `boards`, keyed by the marker's name), where the
agent reads it with `read_data`; the HTML keeps only the starting rows and
notes. Where the page has no tools to call (an earlier version on view, an
unsaved draft), it keeps the change in its own `localStorage` and says
**Saved on this computer**. A deck remembers its slide and view in
`localStorage`.

## Persistent `localStorage`

Interactive HTML previews can use standard `window.localStorage` (`getItem`,
`setItem`, `removeItem`, `clear`, `key`, `length`, direct property access, and
`Object.keys`) to keep view state (expanded `<details>` cards, scroll position,
active filters) across live file rewrites on disk, tab and thread switches, and
app restarts.

This requires **no `pageReplies` opt-in**, **no user gesture**, **no iframe
focus**, and **no custom `postMessage` protocol**:

```html
<script>
  (() => {
    const KEY = 'dashboard-state';
    const restore = () => {
      try {
        const saved = JSON.parse(localStorage.getItem(KEY) || 'null');
        if (!saved) return;
        const open = new Set(saved.open || []);
        for (const d of document.querySelectorAll('details[id]')) d.open = open.has(d.id);
        if (typeof saved.scrollY === 'number') window.scrollTo(0, saved.scrollY);
      } catch {}
    };
    const save = () => {
      const open = [...document.querySelectorAll('details[id]')].filter((d) => d.open).map((d) => d.id);
      localStorage.setItem(KEY, JSON.stringify({ open, scrollY: Math.round(window.scrollY) }));
    };

    restore();
    document.addEventListener('toggle', save, true);
    window.addEventListener('scroll', save, { passive: true });
  })();
</script>
```

`sessionStorage` is intentionally left untouched as the browser's own (it throws
`SecurityError` in the opaque preview frame). Legacy `river-pilot.state` and
`river-pilot.state.get` `postMessage` payloads from older pages are silently
ignored.

### How It Works & Bounds

- **Zero HTML rewriting**: River Pilot serves the HTML bytes unmodified. A
  `DocumentStart` `UserScript` active only inside preview iframes synchronously
  hydrates `window.localStorage` from the session's `/__riverPilot_state__`
  endpoint before `<head><script>` executes, and writes changes straight through
  via microtask-coalesced synchronous `XMLHttpRequest` `POST` (with a best-effort
  `pagehide` `fetch(..., { keepalive: true })` fallback). Unpaired UTF-16
  surrogates are normalized via `String.prototype.toWellFormed()`.
- **Storage location & bounds**: persisted in a single SQLite table under
  `<app_data_dir>/page-storage.sqlite` (WAL mode, `synchronous = NORMAL`),
  bounded to **64 KiB** serialized UTF-8 JSON per page (exceeding it throws
  `QuotaExceededError` in JS and is rejected in Rust without mutating stored
  keys). Entries are pruned on thread deletion and wiped by **Delete all local
  history** and **Full reset**.

## Threat Model

1. **Opaque origin preserved**: previews continue to run with
   `sandbox="allow-scripts"` only (never `allow-same-origin`), so
   `self.origin === "null"`, `<canvas>` stays tainted for workspace images, and
   page scripts cannot touch `parent.document`, `parent.localStorage`,
   `__TAURI_INTERNALS__`, `window.ipc`, or cookies. `handlePageMessage` requires
   both `event.source === iframe.contentWindow` and `event.origin === "null"`.
2. **Per-`(host, thread, canonicalPath)` isolation**: storage keys are derived as
   `SHA-256([host, threadId, canonicalPath])` using daemon-canonicalized
   `FileDocument.path` (anchored `openat(..., O_NOFOLLOW)` with `O_PATH` on
   Linux/FreeBSD, `O_NOFOLLOW_ANY` on Apple platforms, and
   `open_regular_nofollow` + `GetFinalPathNameByHandleW` on Windows). Persistence
   is gated on the serving daemon advertising `canonical_document_paths` and on
   the preview belonging to a thread; unverified legacy daemons, unthreaded
   previews, and scriptless briefs omit the endpoint from `connect-src`, return `404` on
   `/__riverPilot_state__`, and never read or write disk state. Two different
   files, two different threads opening the same file, or two different hosts
   never share `localStorage`.
3. **Exact-path `connect-src` confinement**: interactive previews allow
   `connect-src data: blob:`, so a self-contained page can read its own embedded
   data, and verified previews add only `<session-origin>/__riverPilot_state__`.
   Every other `fetch()` or `XMLHttpRequest` — including workspace images under
   `/__doc__/...` and all external or loopback hosts — remains blocked by
   `default-src 'none'`.
4. **No escalation**: `/__riverPilot_state__` serves and writes only flat
   `string -> string` JSON maps for that session's own storage scope (enforcing
   the 64 KiB per-page cap in both JS and Rust). It is completely separate from
   `pageReplies`, `GestureGate`, outbox submission, link opening, and Tauri IPC.
   Thread deletion detaches live preview sessions before deleting SQLite rows
   under a strict lock order (`PagePreviews` → `PageStorage`) so a concurrent
   write cannot resurrect deleted data.
5. **Local-only**: `page-storage.sqlite` stays strictly local to the desktop
   window's data directory and is never synced to daemons, peers, or remote
   hosts.

## Known Residual Risks

- A busy loop (`while (true) {}`) inside a visible preview shares the main
  window's WebContent thread until the tab is switched or closed.
- On Linux WebKitGTK, `navigator.clipboard.writeText(...)` inside a real click
  handler can overwrite the system clipboard despite `Permissions-Policy`.
