# Protected threads

On a computer that works for you while you are away, a thread can run any
command, so it can read every key that computer has. Protected threads can't.
Every thread on that computer then runs its commands in a sandbox that holds no
key, and uses GitHub through River Pilot, which keeps the token and signs only
what you allowed.

This is for a Linux computer that runs `river-pilot-daemon`, such as a cloud
server. It is off until you turn it on there, and it covers all of that
computer's threads. A [cloud machine](hosts.md#cloud-machines) River Pilot
starts for you has it on from the beginning; for private repositories and
pushing it still needs steps 2, 3 and 5 below.

## What a thread can and can't reach

| | |
| --- | --- |
| Its own checkout, its own home folder and `/tmp`, the system's programs | Yes |
| The model keys, connectors, sign-ins and settings River Pilot keeps | No |
| The GitHub token, SSH keys, `~/.aws`, `gh`'s sign-in, or any other file of the real home folder | No |
| Other threads' folders, history and commands | No |
| River Pilot itself, other computers it is linked to, services on this computer | No |
| GitHub, for the repository its folder is a checkout of, if you listed it | Fetch, push a branch, open and read pull requests and issues |
| GitHub, for anything public | Read, without your sign-in |
| The package registries (npm, PyPI, crates.io, Go, Maven, RubyGems) and sites you list | Yes |
| The rest of the network | No |

A thread is refused a push to the main branch (unless you allow it), a push of a
tag, deleting a branch, merging a pull request, and GitHub's settings. The
refusal says why, so the agent can tell you.

Models and connectors work as always. River Pilot itself calls them, and a
thread gets only the answer.

## Set it up

1. Install [bubblewrap](https://github.com/containers/bubblewrap), Git, and
   `gh` if you want pull request status:

   ```sh
   sudo apt install bubblewrap git gh
   ```

   Then check that the daemon's user can start a sandbox:

   ```sh
   bwrap --unshare-user --ro-bind / / true && echo works
   ```

   On Ubuntu 24.04 and later, AppArmor refuses this until a profile allows it,
   such as `/etc/apparmor.d/bwrap`, loaded with `sudo apparmor_parser -r`:

   ```
   abi <abi/4.0>,
   include <tunables/global>
   profile bwrap /usr/bin/bwrap flags=(unconfined) {
     userns,
   }
   ```

   A hardened systemd unit also has to leave three things open. The rest of a
   usual lockdown can stay (`NoNewPrivileges=`, `ProtectSystem=strict`,
   `PrivateDevices=`, an empty `CapabilityBoundingSet=` and so on):

   ```ini
   [Service]
   RestrictNamespaces=no
   ProtectKernelTunables=no
   RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
   ```

   Commands reach the network through the daemon, so the unit and the
   firewall must let the daemon reach `github.com`, `api.github.com` and the
   package registries.

2. Make a
   [fine-grained GitHub token](https://github.com/settings/personal-access-tokens/new)
   for only the repositories threads there should work on, with **Contents** and
   **Pull requests** set to read and write, and nothing else. Leave
   **Workflows** out: with it, a branch could change what your CI runs.

3. On that computer, write `sandbox.toml` in the folder of `config.toml`:

   ```toml
   enabled = true
   # Each thread may use the one its folder is a checkout of.
   repositories = ["owner/name"]
   # Whether threads may push to the main branch. Off unless you say so.
   push_to_default_branch = false
   # More sites commands may reach.
   sites = ["docs.example.com", "*.example.org"]
   ```

4. Restart the daemon. `enabled` is read when it starts; the rest, and the
   token, apply to the next request.

5. Give that computer the token: in the new app on a
   computer that links to it, **Settings → Computers and phones → Protected
   threads → Add token**. It is checked with GitHub there, saved there for the
   daemon's user alone, and never shown again.

   Without a window, save it yourself, as `github-token` in the folder of
   `config.toml`, on one line, for the daemon's user alone:

   ```sh
   (umask 077; cat > ~/.config/river-pilot/github-token)   # paste, then Ctrl-D
   ```

Remove any other sign-in to GitHub from that computer: it is of no more use to
a thread, and River Pilot's own Git there goes the same protected way.

If a sandbox can't start, no command runs without one. A card on **Needs you**
says what to do, and another says when GitHub no longer accepts the token.

A `sandbox.toml` that can't be read counts as one that is on and allows no
repository.

## Claude Code threads

Claude Code signs itself in, and River Pilot doesn't touch that sign-in. On a
protected computer Claude Code gets a sandbox of its own, with its sign-in, an
empty folder, and a way to Anthropic's own sites. Each command it starts runs in
the thread's sandbox instead, where its sign-in isn't.

So that nothing of the project runs beside its sign-in, a protected Claude Code
thread:

- works with files through commands only. It has no Read, Edit or Write tool and
  can't view pictures.
- reads none of your Claude Code settings, hooks, plugins, skills or MCP
  servers, and none of the project's. It is told to read `AGENTS.md` and
  `CLAUDE.md` itself. Your River Pilot connectors work.
- doesn't publish claude.ai artifacts.

It is tested with Claude Code 2.1.358. A later version that starts its commands
in some new way still finds no shell but the one that hands them over.

## Limits

- A thread may push anything to its own branches, and rewrite a branch other
  than the main one. Protect branches on GitHub that need more than that.
- Anything a thread can read, it can send to the sites it may reach. The
  sandbox keeps keys from it, not your code.
- A thread gets the repository that `origin` named the first time a thread
  worked in that checkout. After you point `origin` elsewhere, remove that
  checkout's line from `sandbox/repositories.json` in the daemon's data folder
  and restart it.
- The repository's Git settings and hooks are read-only in a thread, so
  `git push -u`, `git config` and `git worktree add` fail there. River Pilot's
  own worktrees work.
- What a command leaves running ends with it.
- Git LFS, SSH, and GitHub's GraphQL (so `gh pr create`) don't work from a
  thread. `gh api repos/…/pulls` does.
- A thread can't follow an instructions file, publish a page or a share from a
  file, use the Simulator, start threads in another repository or on another
  computer, or move one to another computer.
- A thread can still write to other threads, on your other computers too. Those
  read it as a message from an agent and decide for themselves.
- Two threads in the same checkout can change each other's files, as anywhere.
- It is as strong as Linux's namespaces: a hole in the kernel is a way out. Keep
  the computer updated.

## How it works

The daemon starts each command, and each of its file tools and Git calls, in
new user, process, network, IPC and mount namespaces with bubblewrap. What
shows inside is a list, so a key saved somewhere new is hidden without anyone
adding it. The only way out is a socket to the daemon's proxy, one for each
checkout. For `github.com` and `api.github.com` the proxy ends the encrypted
connection itself, with a certificate made anew each time the daemon starts and
trusted only inside. It reads each request, refuses what isn't allowed, and adds
the token on the way out. Connections to other listed sites pass unread, and
never to a private address.

The code is `crates/harness/src/sandbox.rs` and `crates/core/src/sandbox/`,
whose tests attack a real sandbox beside a stand-in for GitHub. To run the
Claude Code ones on the real program, set `RIVER_PILOT_TEST_CLAUDE` to its path.
