# Settings

Open Settings with `⌘,` (Ctrl+, off macOS). Everything you change there is
saved to files on the host that runs the work, so you can also edit them by
hand or ask an agent to.

## Where settings live

Settings live in `~/.config/river-pilot/` (`$XDG_CONFIG_HOME/river-pilot` when that is
set, `$RIVER_PILOT_CONFIG_DIR` to put them elsewhere). The main file is
`config.toml`; River Pilot reloads it when it changes. The folder, or any file in
it, may be a link, as a dotfile manager makes one (except `share-providers.toml`,
which must be a regular file with mode 0600): River Pilot watches where it
leads, and follows it when it is repointed. A desktop attached to a
daemon uses that daemon's files, not its own. Newer settings live in files of
their own beside `config.toml`, so that an older build, which rejects keys it
does not know in `config.toml`, still reads the rest of your configuration
after a rollback.

| File | What it holds |
| --- | --- |
| `config.toml` | Providers, the default model and effort, the default working folder, `[harness]` and other core settings ([Connect a model](providers.md)) |
| `hosts.toml` | The hosts this one links to, and the default host ([Hosts](hosts.md)) |
| `iroh-hosts.toml` | Opt-in host-to-host SSH routes over Iroh and inbound allowed computers ([Reaching hosts over Iroh](hosts.md#reaching-hosts-over-iroh)) |
| `shared-hosts.toml` | The hosts that are shared daemons, kept out of `hosts.toml` so that an older River Pilot, which reads only that file, never links to one as a trusted host |
| `keybindings.toml` | Your keyboard shortcuts ([Keyboard shortcuts](keyboard-shortcuts.md)) |
| `worktree.toml`, `worktree-cleanup.toml` | Worktree setup timeout and merged-worktree cleanup ([Folders and worktrees](workspaces.md)) |
| `web-search-mode.toml`, `web-search.toml` | Web search mode and Serper limits ([Web search](web-search.md)) |
| `share-providers.toml` | Bring-your-own HTTP share destinations ([Custom HTTP share destinations](byo-http-sharing.md)) |
| `claude-artifacts.toml` | Whether Claude Code publishes artifacts to claude.ai ([Artifacts on claude.ai](#artifacts-on-claudeai)) |
| `phones.toml` | Whether phones may connect, and where ([Phones](phones.md)) |
| `updates.toml` | Automatic update checks ([Privacy](privacy.md)) |
| `send-after-turn.toml` | Send after the turn ([Using River Pilot](using-river-pilot.md#send-after-the-turn)) |
| `chat.toml`, `chat-direction.toml`, `chat-tables.toml`, `title-bar.toml`, `sidebar.toml`, `sidebar-tabs.toml` | Chat text size, chat text direction, full-width tables, the warp in the title bar, folding idle threads in the thread list, the Needs you tab ([Appearance](appearance.md#chat-text-direction), [Split view](using-river-pilot.md#split-view)) |
| `status-bar.toml` | Which widgets the status bar shows, and where ([Appearance](appearance.md#status-bar-widgets)) |
| `cloud.toml` | The linked computer **Continue in cloud** sends a thread to ([Hosts](hosts.md#continuing-a-thread-in-the-cloud)) |
| `progress-updates.toml` | How often your Chief of Staff tells you how the work goes ([Chief of Staff](chief-of-staff.md#regular-updates)) |
| `sandbox.toml`, `github-token` | Keeping this computer's keys from its threads, and what those may do on GitHub ([Protected threads](sandbox.md)) |
| `web-links.toml` | Whether a web link you open goes to your default browser instead of a browser tab ([Web links](#web-links)) |
| `review-effort.toml` | The reasoning effort of reviewer threads ([Reviewer threads](agents.md#the-reviewer-model)) |
| `memory.toml`, `memory-agent.toml` | Agent memory ([Memory](memory.md)) |
| `themes/` | Your own themes, read on the machine the window runs on ([Appearance](appearance.md#your-own-theme)) |
| `AGENTS.md` | Global instructions every thread reads |
| `skills/` | Your own agent skills, one folder with a `SKILL.md` each. A skill here shadows one of the same name in `~/.agents/skills`, then `~/.claude/skills`; a skill reached twice through symlinks is listed once |

Threads, transcripts, attachments and sign-ins live in the data directory,
`~/.local/share/river-pilot/`.

## Searching settings

Settings opens with the cursor in **Search settings** above its pages; **⌘F**
(`find_in_chat`) returns to it from anywhere in Settings. Typing shows, from
every page at once, each setting whose name, description, menu choices,
`config.toml` key (such as `keepAwake`), or shortcut contains every word
typed, in any order, ignoring case and accents. A page or heading name matches
all the settings under it. Each result is the setting itself, ready to change,
under a **Page › Heading** line that opens the page at that heading. The page
list counts each page's results; clicking a page scrolls to them. The down
arrow or Enter moves to the first result. Esc clears the search, and a second
Esc closes Settings.

**Done** stores what is still unsaved and closes Settings. If a change cannot
be stored, Settings stays open and says so.

## Preventing sleep

**Settings → General → Power → Keep the computer awake while agents work**
(`keepAwake`, on by default) holds a `caffeinate -i` assertion while any thread runs a turn or a tool,
and releases it 30 seconds after the last one stops. The display can still sleep.
Closing the lid still sleeps the Mac unless it is on power with an external display.
On a Linux desktop the window holds a `systemd-inhibit --what=idle:sleep` lock
instead while its daemon's agents work: logind grants inhibitors to the
graphical session the window runs in, not to a daemon under `systemd --user`.
A lock that systemd refuses is reported once in the log and not retried. The
window holds one only for a daemon that sends it its state as it attaches
(the `keep_awake_state` capability); against an older daemon it holds none.

## Artifacts on claude.ai

**Settings → Agent → Artifacts → Sign in with Claude** (also an optional step of
first-run setup) lets Claude Code publish the artifacts agents make to
claude.ai. Signing in with Claude is only for this: threads keep the models
they run on.

River Pilot runs Claude Code's own `claude auth login`, which opens your
browser; if the page shows a code instead of finishing by itself, paste it
into the field River Pilot shows. Claude Code keeps the sign-in, as it does at
a terminal, and River Pilot never reads it. Where Claude Code is not
installed, the sign-in installs it first with its official installer.

Signing in turns publishing on (`publish = true` in `claude-artifacts.toml`).
Then each HTML artifact an agent makes is published to claude.ai by a
background `claude` run that may use only its Artifact tool, and every new
revision of it is published as a new version of the same page. A page is
private to you until you share it on claude.ai. claude.ai is also the first
place offered when you share an artifact yourself, and threads that run on
Claude Code get its Artifact tool. Unsharing asks Claude Code to delete the
page, and says so when it could not. Artifacts on
claude.ai need a Pro, Max, Team or Enterprise plan.

Signed in, you can also see the artifacts you made on claude.ai: **On
claude.ai** in the Artifacts tab, or **Artifacts on claude.ai → Show them**
under Settings → Models → Claude account in the new app. A background `claude`
run lists them with its Artifact tool. Each opens on claude.ai in your browser;
nothing is copied into River Pilot. An artifact an earlier version brought over
from claude.ai stays a copy here: nothing is published over its claude.ai page,
and deleting the copy leaves that page alone. See [Your artifacts on
claude.ai](using-river-pilot.md#your-artifacts-on-claudeai).

**Publish artifacts to claude.ai** turns publishing off and on again without
signing out. **Sign out of Claude** stops publishing and signs Claude Code
out on this computer, for the `claude` command too. If Claude Code is signed
out when it publishes, a Needs-you card asks you to sign in again.

## Web links

On macOS a web link (`http://` or `https://`) you click opens in a browser tab
beside the chat. **Settings → Appearance → Layout → Open web links in the
default browser** (off by default) sends it to your default browser instead.
The choice is `defaultBrowser` in `web-links.toml`:

```toml
defaultBrowser = true
```

It applies as soon as it is saved, with no restart, from Settings or a hand
edit of the file. A desktop attached to a daemon uses that daemon's file; one
attached to a daemon from before this setting does not offer it and opens
links in a browser tab. Browser tabs are on macOS only, so elsewhere every web
link already opens in the default browser and Settings does not offer the
setting.

The new app has the same browser, one page beside each conversation, in the
place an artifact opens. It stays shut until you open it: from the globe in a
thread's header, with **Open the browser** in ⌘K, or by clicking a `localhost`
link in a conversation of a thread on this computer. Every other web link you
click there opens in your default browser, and with `defaultBrowser = true`
the `localhost` ones do too.

That browser can use the sign-ins of the one you already use: **More → Use your
sign-ins…** in its address bar lists the sites you are signed in to in Dia,
Chrome, Arc, Brave, Edge, Vivaldi, Chromium or Safari, one browser at a time. Pick some, or every site. macOS
asks for that browser's key (its "Safe Storage" item in the Keychain); **Always
Allow** keeps it from asking each time River Pilot starts. From then on River
Pilot reads the chosen sites' cookies when a page opens or reloads and when you
come back to its window, so a new sign-in there works here too. **Stop using
them** signs the browser out of those sites. Safari has no key: macOS keeps its
folder of cookies closed to other apps, so River Pilot opens a panel on that
folder for you to click **Allow**, and may ask again after a restart. That lets
in River Pilot alone and needs no Full Disk Access, but Safari's cookies are not
encrypted, so a command an agent runs on that Mac could read them meanwhile.
Only Safari's default profile is read. Firefox is not supported, and a site that ties a sign-in to one browser, or keeps it outside
its cookies, still asks you to sign in here.

The setting covers what you open:

- a web link you click in a chat message, a plan or brief, a Markdown or HTML
  preview, or a Needs-you card;
- **Open on GitHub** (or another forge) in a file link's menu or a file tab's
  menu.

It leaves alone:

- a link's own menu, which offers both **Open in default browser** and **Open
  in River Pilot tab** either way;
- **New browser tab**, an address typed into a tab, a link followed inside a
  page, and the tabs already open: these stay in their tab;
- agents. No agent tool opens or drives a browser tab (navigates, takes a
  screenshot or reads a page), so nothing an agent does changes; a sign-in an
  agent starts opens in the default browser, as before.

River Pilot hands the default browser only an `http` or `https` address with a
host, checked on the host side before it opens anything. It refuses any other,
and tells the thread's agent, never you.
