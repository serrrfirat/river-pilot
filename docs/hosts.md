# Hosts

A host is a machine that runs `river-pilot-daemon`: your laptop, a Linux server, a
cloud VM. Link hosts and every thread on every one of them shows in one window,
and you can start a thread on whichever machine should do the work.

## Add a host

1. In **Settings → Hosts**, enter the host's ssh destination
   and choose **Add host**. River Pilot checks the host over ssh first. If River Pilot
   is missing there, or the host runs another build, the sheet offers to
   install or update it ([below](#installing-river-pilot-from-settings)).
2. **Make default** beside the host starts new threads there. The status
   bar's host chip opens this page with **Manage hosts…**.

From a terminal, `river-pilot daemon install <host>` installs or updates a daemon
on any Linux x86_64 or aarch64 machine you reach over SSH
([details](daemon-and-cli.md#daemon)). On any Linux x86_64 or aarch64 server
you can also run `install.sh` there
([details](daemon-and-cli.md#daemon-as-a-systemd-service)).

The host's threads then show beside your own, and a thread you start there
runs there, in that machine's folders, with its tools and credentials. On a
server you can keep those credentials from its threads:
[Protected threads](sandbox.md).

## How hosts link

Every machine runs a `river-pilot-daemon`: a Mac under launchd, a Linux server or
cloud VM as a service. A daemon owns the threads in its store and every
agent loop in them, so a thread keeps running when the window closes, and
one on a server keeps running while the laptop sleeps. A restart or an update
resumes the turns it interrupted. The River Pilot app is only a client of the
daemon on its own machine, over a Unix socket. That daemon links to every
other host in `hosts.toml` beside `config.toml`:

```toml
defaultHost = "vm-ada"      # where ⌘N creates a thread

[[hosts]]
name = "vm-ada"             # an ssh destination running river-pilot-daemon
workspace = ""               # a default folder there; empty uses its config
```

Each link is an `ssh -T vm-ada` running that host's `river-pilot-daemon link`
([which daemon](#which-daemon-a-link-reaches)), opened by the daemon, not
the window, so it is up whether or not the app is. Links are
symmetric: both daemons call each other, each keeps a replica of the
other's threads in its own store, and each catches up when the link
returns. Of a peer's thread a daemon keeps the row, its queue and the
items that ask or alert you, and reads the transcript from the owner a
page at a time; the owner's events stream back to the window. Sends and
edits are forwarded to the owner. `RIVER_PILOT_LEGACY_REPLICA_FETCH=1` in a
daemon's environment makes it copy transcripts into its own store
instead. A Chief of Staff on a server can spawn,
message, watch, and wait on threads on the laptop the same way, through
the `host` argument of `warp spawn` and plain thread ids, and answer their
questions with `answer_question`: the owner records the answer as that
thread's. An owner whose daemon is too old to take one (it lacks the
`peer_answer` capability) is never sent the answer; the caller is told to
update it, and the question stays pending.

A link waits on ssh's setup however long it takes on a slow connection:
connecting, authenticating, and the host's login shell. River Pilot puts no
clock of its own on any of it, and gives the daemon there 10 s to answer
only once the link's command runs on the host. ssh bounds its own setup.
Every ssh River Pilot starts itself (links, `river-pilot` CLI targets in `cli.toml`,
installs, moves) passes `ConnectTimeout=30` only when your ssh
configuration for the host sets none, so a `ConnectTimeout` in
`~/.ssh/config` applies as it is.

The host's login shell can be any shell: sh, bash, zsh, fish, csh or
tcsh, nushell. sshd runs every command River Pilot sends through it, so River Pilot
sends no script as text: the login shell gets only `sh` and the script's
base64, which every shell reads alike, and `sh` there decodes and runs it.
The host needs `sh` and `base64` (or `openssl`), which every Linux and
macOS has.

A daemon keeps one link per host. A second link from a host whose first is
live is refused, and the refusal names the cause: both ends list each other
in `hosts.toml`, one end lists the other twice, or two daemons share a host
id. A link the other daemon opened and then left silent for six seconds is
not live, even if its connection never closed: a daemon that restarts
replaces the link its old process left behind.

**Settings → Hosts** adds and removes hosts and picks the
default.

### Check GitHub on a host

Expand **GitHub** under a personal host to see which account River Pilot
can use there, the CLI version and path when available, and the last successful
PR sync. **Check again** tests the CLI on that host, not on your phone.
It does not sign you in or attach PRs. Phones need a direct pairing to check.

If Pilot cannot find `gh`, make sure it is installed and available to Pilot on
that host. If you are signed out, run `gh auth login` there. You do not
need GitHub CLI to chat. If a PR refresh fails, the phone keeps the last
information but no longer treats the PR as ready to merge.

### Shared daemons

A host whose daemon is shared (`shared-daemon.toml` there says
`enabled = true`), a team's machine rather than one of yours, is added like
any other host, and links one way. Its threads, and the warps of them, show
here with a **shared** badge on its row in **Settings → Hosts**; you can read,
steer and start threads on it, and make it the default host. Nothing of this
machine goes to it: none of your threads, events or warps, no command
(`river-pilot exec` there is refused: use `ssh`), no handoff, peer message, report,
watch or notification, and nothing it asks opens a page, a file or a menu
action here. Its threads join no warp of yours, and yours none of its.

Once a host has said it is shared, River Pilot holds it as shared until you remove
it in **Settings → Hosts**, even if its daemon later says otherwise, and keeps it
in `shared-hosts.toml` beside `hosts.toml`, which an older River Pilot does not
read. A shared daemon that claims this machine's host id, or another host's
whose threads are copied here, is refused on its row. A shared daemon takes
a daemon from before one-way links as a trusted host never, and says to
update River Pilot on it. Any profiles left on disk by the retired separate
shared-client window (`~/.local/share/river-pilot-shared-clients/v1`) are left
untouched and noted in **Settings → Hosts** until those
destinations are added there over ordinary `ssh`.

### Reaching hosts over Iroh

Host links use direct SSH by default. You can opt a dialed personal host into
Iroh so two computers can reach each other even across NATs or changing
networks, without opening an inbound firewall port.

Over Iroh, a link is native (`river-pilot/link/1`) where the far end grants
this computer native links: its control and data connections are two streams
of one end-to-end encrypted QUIC connection between the two daemons, with no
`ssh`, `sshd` or login shell in between. Each side proves its Iroh endpoint
key, and the far end takes only a peer daemon's link, as the host it was
granted for: a stream that does not start with that host's hello never
reaches its daemon. **A native grant lets that
computer link to this daemon as a peer without SSH authentication:** revoking
an SSH key does not withdraw it — **Revoke** does. **Reach over Iroh** asks for
the grant over SSH (`hosts allow --native`) once it has verified SSH over
Iroh, so only a computer that could already sign in there gets one, and a
reach that fails leaves none; a computer allowed before native links keeps its
SSH-only access until it is reached again.

A far end whose River Pilot predates native links, or that grants this computer
none, is reached as before, through SSH over Iroh (`river-pilot/ssh/1`): Iroh
is then only the network path to its
local SSH server (`127.0.0.1:22`, or `sshPort` in `iroh-hosts.toml`). SSH still
verifies the host's key against your `known_hosts` and authenticates with your
own SSH keys; Iroh never bypasses SSH or exposes an unauthenticated shell.
Because loopback connections to `127.0.0.1` reach the remote machine's local
`sshd` directly, Tailscale SSH alone does not authenticate these links —
standard SSH key authentication (such as `~/.ssh/authorized_keys`) and a
trusted host key for the local `sshd` are required. **Reach over Iroh** checks
that path before it switches a host, so fallback keeps working.

- **Switch a host in Settings:** in **Settings → Hosts**, choose
  **Reach over Iroh** on a dialed personal host. River Pilot allows this
  computer's Iroh endpoint on the remote host over SSH, probes `river-pilot/ssh/1`
  live, and verifies a full non-interactive SSH session (host-key check and SSH
  key authentication through the same `iroh-proxy` path the link uses) before
  switching the host to Iroh. If verification fails, the existing SSH link is
  left untouched and Settings shows the reason. Connected Iroh links show *Iroh,
  direct* or *Iroh, relayed* beside their round trip. Choose **Use direct SSH**
  to remove the Iroh route and return to direct SSH.
- **Automatic direct-SSH fallback:** enabled by default (`fallbackSsh = true`).
  If Iroh fails before the link becomes ready, River Pilot falls back to your
  trusted direct SSH path (showing *SSH fallback* and the reason on the host's
  row), still enforcing strict OpenSSH host-key verification and never accepting
  a new host key. Transient Iroh failures retry Iroh on later reconnects; an SSH
  host-key or authentication failure keeps the Iroh path refused with its error
  while the trusted direct SSH path continues to work, until you choose
  **Reconnect** or **Use direct SSH**.
- **Allowed computers and revocation:** computers allowed to reach this
  machine's SSH server over `river-pilot/ssh/1` are kept in `iroh-hosts.toml`
  beside `hosts.toml` (leaving `hosts.toml` unchanged for rollback safety), and
  those of them also granted native links (`river-pilot/link/1`) in
  `iroh-links.toml`, which older builds never read. A native grant is bound to
  the allowance it was given with: a computer disallowed and allowed again,
  even by an older River Pilot, holds none until it is granted one anew. Both
  show under **Allowed computers** in **Settings → Hosts**,
  computers with a native grant marked *Native link*. **Revoke** removes a
  computer from both and closes its live connections on both immediately.
  Shared daemons cannot dial outbound Iroh host links.
- **From a terminal:** `river-pilot daemon hosts` (or `river-pilot-daemon hosts`
  on a server) provides `status`, `reach <host>`, `disable <host>`,
  `allow <endpoint> [--native]`, `disallow <endpoint>`, `probe <endpoint>`, and
  `enable <host> --endpoint <id>`.

See [Privacy](privacy.md#host-links-over-iroh) for relay and lookup visibility.

### Which daemon a link reaches

A link runs a short script at the far end that finds the daemon the host's
own installation runs, whatever the ssh session's environment says there
(its login files, say):

1. The daemon `systemctl --user` runs as `river-pilot-daemon.service`, with only
   the directories the unit's own `Environment=` names: `RIVER_PILOT_HOME`,
   `RIVER_PILOT_DATA_DIR`, `RIVER_PILOT_CONFIG_DIR`, `XDG_DATA_HOME`, `XDG_CONFIG_HOME`,
   `XDG_STATE_HOME` and `XDG_RUNTIME_DIR`.
2. Else the default installation: `~/.local/share/river-pilot/daemon/current`,
   where `river-pilot daemon install` puts it, else the app's `~/.local/bin/river-pilot`,
   else `/Applications/River Pilot.app`.
3. Else an installation in the data directory `RIVER_PILOT_DATA_DIR` or
   `XDG_DATA_HOME` names.

A dev build's or a test's own variables (`RIVER_PILOT_DEV`, `RIVER_PILOT_DEV_DAEMON`,
`RIVER_PILOT_TEST_MODE`) never reach the daemon. In 2 and 3 the link takes the
daemon on the default socket, unless only the socket the session's own
`XDG_RUNTIME_DIR` or `XDG_STATE_HOME` names answers as that installation's
daemon, by its host id, as a daemon started from such a session does; in 3
a default socket another daemon answers on is refused. An installation with
no host id to check its daemon by (`remote-control-host-id` in its data
directory, which an install and the daemon's first start write) is linked
where the session's own `XDG_RUNTIME_DIR` and `XDG_STATE_HOME` say, as
before. ssh forwards nothing for a link: no agent, no X11, and none of the
forwardings `~/.ssh/config` names for the host.

**A daemon in another data directory.** A link used to follow the
`RIVER_PILOT_DATA_DIR` and `XDG_DATA_HOME` the ssh session set, and its
`RIVER_PILOT_HOME`, `RIVER_PILOT_CONFIG_DIR`, `XDG_CONFIG_HOME`, `RIVER_PILOT_DEV` and
`RIVER_PILOT_DEV_DAEMON`. Where the host also has a default installation, it now
reaches that one, with none of them. For a daemon that systemd runs from
another directory, name the directory in its unit, which the link follows:

```ini
[Service]
Environment=RIVER_PILOT_DATA_DIR=/srv/river-pilot
```

(`systemctl --user edit river-pilot-daemon` adds it, then
`systemctl --user restart river-pilot-daemon`.) A host with no default
installation is still reached through the session's `RIVER_PILOT_DATA_DIR` or
`XDG_DATA_HOME`.

### Installing River Pilot from Settings

**Add host** first checks the destination over ssh with the installer
`river-pilot daemon install` runs. That is one round trip, and it waits through a
Tailscale SSH check, which the sheet shows as *Waiting for sign-in* and
opens in the browser.

- If River Pilot is there, the same build this computer would install, the host
  is added at once.
- If River Pilot is missing, or the host runs another build, the sheet offers
  **Install River Pilot on <host>** or **Update River Pilot on <host>**. This uploads
  the daemon, starts it as a service, and keeps settings already there.
  Nothing is installed until you click. The install runs in this computer's
  daemon as the same three numbered steps the CLI prints, shown as they go.
  **Cancel** stops it while it uploads, when nothing on the host has changed
  yet; past the upload it runs to its end. Once River Pilot runs
  there the host is added, and its link signs it in to your accounts as
  any linked host's does.
- If the check or the install fails, the sheet shows the installer's own
  error with **Retry**. The host is not added unless you choose
  **Add anyway**.

A host whose daemon is too old to link at all shows *needs an update* in
the list, with an **Update River Pilot** button that runs the same install and
reconnects it. `river-pilot daemon install <host>` does all of this from a
terminal.

Neither Settings nor the terminal requires the GitHub CLI. A new daemon refuses
clients older than its link level, so before it replaces a host's daemon the
installer makes sure nobody who links to that host today is cut off:

- The terminal's `river-pilot daemon install` reads the link level of the
  published app directly over HTTPS (falling back to `GH_TOKEN`,
  `GITHUB_TOKEN`, or `gh` only when GitHub won't serve the release without
  authentication). Pass `--force-protocol` when every machine
  that links to the host already runs a River Pilot that new.
- Settings installs the daemon of the app asking, which speaks its level.
  - A published app's level is the published one, so it always installs.
  - A development build installs where it does not raise the host's level:
    on a host with no daemon yet, or one whose daemon already needs as much.
    Otherwise it is refused, and points to `river-pilot daemon install <host>`.

## Hosts in the window

In the window, every thread shows where it runs: a laptop or server glyph
at the end of its row (the default host's fades in, any other host's is
coloured), the host segment after model, effort, and context above the
composer, and the status bar's first chip, which names the selected
thread's host and its round trip. The chip opens the status board's host
table: every host with its round trip and thread counts. Settings → Hosts,
one click from there, reconnects a host or makes it the default.

`⌘N` creates a thread on the default host at once; `⌘⇧N` opens the dialog,
which has a host segment; `⌘;` opens the host menu.

## Models on other hosts

A thread runs on its host's providers, not on this computer's. For a thread
on a linked host, the model picker lists that host's models, in the order of
its providers, and the status bar names the provider there that serves the
thread's model: this computer's daemon asks the host (`models`, `model_route`
and `model_availability` take `host`, and a daemon that can says
`host_models`). A favorite, or the thread's own model, that names a provider
this computer has and the host lacks, such as a ChatGPT model on a host
without the ChatGPT sign-in, stays in the list dimmed, with why (**ChatGPT
isn't set up on vm-ada**), and cannot be applied.

A thread already set to a model its host does not serve reads unavailable on
the composer's model chip. Send still sends as always, its files and all, but
asks the host once more just before the message goes: if the host serves the
model now, as after a sign-in there, the message goes; if not, nothing is
sent, the message stays in the message box, and the composer says so, naming
the host (**isn't served by any provider on vm-ada**). A linked host's own
sign-ins and settings changes reach the window over its link
(`river-pilot-host-models`), which then asks it again. If a turn starts anyway, the
host's daemon names what is missing: `No provider "chatgpt" is configured on
vm-ada, and none of the providers there (…) lists "chatgpt/gpt-6.2-astra"`.

### Setting up another computer's providers and connectors

Each host keeps its providers in its own `config.toml`, and its connectors
in its own data. Once this computer links to another, **Settings → Models**
and **Settings → Connectors** (in the new app) open with a picker above the
list: **Providers on** this computer or the host. With the host chosen, the
page lists, checks, adds, replaces and removes that host's providers, and its
connectors, as it does this computer's. A key you paste is checked on the
host by listing its models there, and kept there, as a key added on the host
itself is (its keychain, or a file only its user can read); the page shows it
back only as stored. This computer keeps no copy. A connector's browser
sign-in opens in this computer's browser: the authorization server sends the
browser back to a loopback port, which this computer listens on in the
host's place, and it passes the host only the code, the `state` and the
issuer. The host, which alone holds the PKCE verifier, checks the `state` and
exchanges the code. A provider sign-in (ChatGPT, a Claude account, OAuth) is
not offered for another host; [linked sign-in](providers.md#signing-in-linked-hosts)
covers those that support it.

A host takes these calls (`host_providers`, `host_providers_save`,
`check_provider`, and the connector calls) only from a computer that opened
its link to it, over SSH as its user or over a native Iroh link that a
verified SSH session granted, and so could already edit its config by hand.
It refuses them from a computer it dialed itself, and a shared daemon refuses
them from every computer linked to it. Both daemons must say `host_providers`
(`host_connectors` for connectors); a host that runs an older River Pilot
shows in the picker, unavailable, with **Update River Pilot on it**.

## Opening a host's local pages

In the new app, a `localhost` link in a thread on another host opens beside the
chat, as one on this machine does. The page is the host's: its server keeps
listening on the host's own loopback, and this machine's daemon carries the
connection over the link that already joins the two (`page_tunnel.rs`), to a
port on this machine's loopback. That port has the same number when it is free.
WebSockets pass too, so live reload works. The address bar shows the address as
the host has it, with the host's name beside it. While the pane shows such a
page, any program on this machine can reach the server through that port, as any
program on the host can. The port closes with the pane, or after half an hour
without use when the page was also opened in the default browser.

A host opens its pages only for a personal computer that links to it, on the
terms it takes providers from one, and only to its own loopback: never to
another machine on its network. Both daemons must say `page_tunnel`; the pane
says so when the host runs an older River Pilot.

## When a host goes offline

When a host goes offline only its threads are affected: a line above the
thread list says `vm-ada offline since 23:14 · retrying`, its rows dim,
and the chip shows the outage for a thread there. A transcript the window
already holds stays readable. A thread opened for the first time shows the
newest turns this machine caches of each listed thread, under a notice that
its messages could not be loaded; the rest loads when the host answers. Everything else keeps working. When the host
answers again the daemon re-syncs it and the line goes away.

## Stopping a daemon

Nothing on the daemon's control socket stops it: a `stop` is refused and
logged with the caller's pid and command. Only its service manager ends a
daemon (`systemctl --user stop river-pilot-daemon`, `launchctl bootout`, or
`river-pilot daemon stop`, which signals the restart loop); its threads resume
when it starts again.

## Threads on other hosts

A thread is an append-only log with one writer: the agent loop on the host
that owns it. Every linked host holds a replica of its row that it never
writes except from the owner's events, so a thread shows on every machine. To continue a thread
on another machine, fork it there: **Fork thread…** in the thread menu, or the
fork icon beside a message, then pick the host. The fork carries the
transcript, scratchpad and saved instructions, and the source is untouched.
The fork lands in a fresh worktree of that host's own checkout of the same
repository, found by its origin: on the source's branch when it is pushed,
otherwise on a new branch off the default branch. Only the origin's
repository goes with it, without the user name, password or token its URL
may carry; an origin that cannot be sent without one (an `ext::` command,
say) is not sent, and the fork asks for a workspace. In a clone whose
fetch mapping leaves the source branch out (a single-branch clone of
another branch), the fork's branch tracks the source branch in its own
config only: River Pilot does not widen the clone's fetch mapping, so
`@{upstream}` does not resolve there and neither a plain `git fetch` nor
`git fetch origin <branch>` refreshes `origin/<branch>`; name the
destination (`git fetch origin <branch>:refs/remotes/origin/<branch>`).
A thread with history does not move between hosts; an empty thread still
moves through the host menu (`⌘;`). A thread an older build moved keeps its
`movedTo` marker and stays read-only; one it left mid-move refuses peer
events, which wait with their senders.

The import underneath (`records::import_thread`) runs in one SQLite
savepoint, so a manifest that fails validation or insertion leaves the
local copy untouched. An import whose thread id already exists compares
transcripts: a longer one replaces the local copy in place, as does the
lease coming back to a moved copy with an equal transcript. Any other
identical or older copy changes nothing, and a diverging one becomes a new
thread titled `<title> (from <host>)`, forked at the common prefix so
neither history is lost. A thread running locally refuses imports until it
stops.

### Continuing a thread in the cloud

In the new app any thread can continue on another computer while you use it,
with its unfinished work. **Settings › Computers and phones › Cloud** picks which linked computer
is "the cloud"; then **Continue in cloud…** in a thread's menu sends it there,
**Continue on this Mac…** brings it back, and Start a project asks where the
first thread runs. Both computers need a build with `thread_move`.

You can also ask the Chief of Staff, or any thread that acts for you: "move
this to the cloud", "bring the billing work back". It moves a thread or a whole
project (`warp` op=move) when you ask, not on its own.

- The thread there has the whole conversation, the same title, its scratchpad,
  artifacts and pull requests, waiting messages, schedules, and **Keep it
  going**. The one here closes and links to it. A turn under way stops first
  and picks up there; if the thread can't be sent, it resumes here.
- The threads working for it move with it, one after the other. One that can't
  stays and keeps working for it across the two computers. A worker can also
  move alone, and still reports to the thread that asked. Threads that shared
  a folder share one there.
- Commits origin doesn't have and changes not committed yet travel as a Git
  bundle (at most 256 MB), and the changes are uncommitted there too. Nothing
  is pushed.
- The other computer makes a worktree of its own checkout, on the same branch
  name, with a number added when that branch is checked out there already.
  Work on the default branch gets a branch of its own. With no checkout, it
  clones the repository into `~/Projects` with its own Git sign-in.
- Ignored files, and files named like keys (`.env`, `*.pem`, `id_ed25519` and
  the like), stay. The dialog names the ones that look like keys.
- A thread stays when it acts for you, when its folder is still being set up,
  or when that folder isn't in a repository with an origin. What you let it do
  without asking was for this computer, so it asks again there.
- The moved thread has a new id. What other threads send to the old one
  reaches it.

### Cloud machines

River Pilot can start a computer for your threads at a provider you connect
with your own account: Fly (its Sprites) or Render (its Sandboxes, in beta).
Nothing here is needed for anything else River Pilot does.

1. **Settings › Connectors › Cloud machines**: paste a key for the provider.
   It is kept on this computer, with your other keys, and never sent to a
   machine. With more than one connected, pick a default there or be asked
   each time.
2. **Settings › Computers and phones › Cloud › New cloud machine**, **Cloud**
   beside "Runs on" when you start a project, or **Continue in cloud…** in a
   thread's menu. You can also ask your Chief of Staff, which asks which
   provider when you have several and no default.
3. **Set up its models**. A machine starts with your settings and none of
   your keys or sign-ins, so give it a provider of its own
   ([below](#setting-up-another-computers-providers-and-connectors)). It
   clones public repositories. Private ones, and pushing, need a list of
   repositories and a GitHub token there ([Protected threads](sandbox.md),
   steps 2, 3 and 5).

A machine is a linked host like any other, reached over Iroh. The first one
becomes the cloud when none is chosen.

- Its threads are [protected](sandbox.md) from its first start: their commands
  run in a sandbox that can read none of the machine's keys. A machine whose
  Linux does not allow the sandbox is deleted again and says why; nothing runs
  on it unprotected.
- It sleeps when nothing runs there, keeps its files, and wakes when you open
  or write to a thread on it. A schedule on a sleeping machine waits until
  something wakes it.
- While a thread works, the machine stays awake, also when this computer
  sleeps. A Render machine is held awake from this computer, so start its work
  while this computer is on.
- When this computer's River Pilot was updated, a machine takes the same build
  the next time it wakes.
- The provider bills you. Fly can stop a machine at an amount a month, set
  when you start it; Render has no limit for one machine.
- Deleting a machine deletes its threads and their files. Only you can: the
  Chief can start one and put it to sleep, and no other thread can do either.
- A provider can be disconnected once its machines are deleted. A full reset
  forgets the keys but leaves the machines at the provider.

### Schedules on other hosts

Work scheduled on a thread (the `schedule` tool,
[Agents](agents.md#schedules)) runs on the thread's own host, so a server
keeps to its times while your laptop is closed. Any linked computer lists it
from its copy of the thread. A change made elsewhere is passed on to the
thread's host, which must be linked and on a build with the `schedules`
capability; an older one refuses and says to update. "At 9" means 9 in the
time zone of the computer the user works on, which the link tells the server.
The host has to be on at that time; otherwise the work starts once when it is
back.

## Moving a store to a new machine

`river-pilot-daemon snapshot <out>` writes a checkpointed, vacuumed, zstd
archive of a stopped daemon's store (`threads.sqlite`, `attachments/`,
`captures/`, `daily/`, `config.toml`); `river-pilot-daemon restore [--replace]
<archive>` unpacks one on another machine, in `<data dir>/restoring-*/`
first and swapped in only once it checks out. Both need the daemon
stopped. This is how a whole store moves to a new VM; it is not how a
thread moves between hosts.
