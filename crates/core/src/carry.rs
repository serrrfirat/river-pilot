//! Carrying a thread to another computer: "Continue in cloud" and "Continue
//! on this computer". A thread has one writer, so its history does not move
//! (`crate::handoff`): the other computer gets a copy that goes on under the
//! same name, and the one here closes, once the copy is there.
//!
//! Unlike a fork, the copy takes the thread's work along: the commits origin
//! does not have and the changes not committed yet, in a Git bundle. The other
//! computer makes a worktree of its own checkout from it, cloning the
//! repository first when it has none, and leaves the uncommitted changes
//! uncommitted. Files named like keys or credentials stay behind, and the
//! preview names them.

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    app::Core,
    credentials::Operation,
    git::SAFE_INSPECT_ARGS,
    link,
    machine::Machine,
    model::{Placement, Thread, Workspace},
    store::Store,
    workflow::{
        enter_worktree_git_mode, inspect_workspace_in_mode, run_raw_with_stdin, run_recreate_git,
        worktree_add_checked,
    },
};

/// How the bundle waiting for a carried thread's setup ends, beside its
/// intent (`worktree-<id>.json`).
pub(crate) const BUNDLE: &str = ".bundle";
/// Largest bundle carried, in bytes.
const MAX_BUNDLE: u64 = 256 * 1024 * 1024;
/// How long one Git command on the sending side may take.
const LIMIT: Duration = Duration::from_secs(120);
/// How long a clone may take on the other computer.
const CLONE_LIMIT: Duration = Duration::from_secs(15 * 60);
/// Most file names a preview lists as staying behind.
const LISTED: usize = 20;

/// Why `thread` cannot be carried now, for the user.
fn refusal(store: &Store, thread: &Thread) -> Result<Option<&'static str>> {
    let open_children = || -> Result<bool> {
        Ok(store.threads()?.iter().any(|child| {
            child.parent.as_deref() == Some(&thread.id)
                && child.placement != Placement::Retired
                && !child.deleted
        }))
    };
    Ok(if !store.owns(thread) {
        Some("It runs on another computer")
    } else if thread.placement == Placement::Retired {
        Some("It is closed")
    } else if thread.setup.is_some() {
        Some("Its folder is still being set up")
    } else if thread.delegate {
        Some("It acts for you on this computer")
    } else if thread.memory_agent || thread.publication.is_some() || thread.published.is_some() {
        Some("It belongs to this computer")
    } else if thread.parent.is_some() {
        Some("It works for another thread here")
    } else if thread.persistent.is_some() {
        Some("It keeps going on its own here. Turn off Keep it going first")
    } else if !thread.schedules.is_empty() {
        Some("It has scheduled work here. Remove the schedule first")
    } else if open_children()? {
        Some("Threads it started are still open here. Close them first")
    } else if !store.queued(Some(&thread.id))?.is_empty() {
        Some("Messages are waiting in it. Send or remove them first")
    } else {
        None
    })
}

/// A thread's folder as Git on this computer reads it.
struct Folder {
    operation: Operation,
    cwd: String,
    sandboxed: bool,
    _guard: Option<crate::team_sharing::UnsandboxedGitGuard>,
}

/// A folder's changes not committed yet.
#[derive(Default)]
struct Changes {
    /// Paths that go along, from the repository's root.
    taken: Vec<String>,
    /// Paths that stay: named like keys or credentials, or a repository
    /// inside this one.
    left: Vec<String>,
    /// A merge stopped on conflicts.
    conflicted: bool,
}

impl Folder {
    async fn open(core: &Core, id: &str, cwd: &str) -> Result<Self> {
        let check =
            crate::team_sharing::load_sandboxed_git_check(&core.state.root, &core.state.store)
                .await;
        let (guard, sandboxed) = enter_worktree_git_mode(Some((&check, Some(id))), &[cwd]).await?;
        let mut folder = Self {
            operation: Operation::new(),
            cwd: cwd.to_owned(),
            sandboxed,
            _guard: guard,
        };
        // Paths in Git's answers are from the root, so its commands run there.
        folder.cwd = folder.git(&["rev-parse", "--show-toplevel"]).await?;
        Ok(folder)
    }

    async fn git(&self, args: &[&str]) -> Result<String> {
        Ok(self.git_with(args, &[], None).await?.trim().to_owned())
    }

    async fn git_with(
        &self,
        args: &[&str],
        envs: &[(&str, &str)],
        stdin: Option<&[u8]>,
    ) -> Result<String> {
        if self.sandboxed {
            return crate::git::run_sandboxed_raw(
                &self.operation,
                LIMIT,
                &self.cwd,
                args,
                envs,
                stdin,
            )
            .await;
        }
        let mut full = SAFE_INSPECT_ARGS.to_vec();
        full.extend_from_slice(args);
        run_raw_with_stdin(&self.operation, LIMIT, "git", &self.cwd, &full, envs, stdin).await
    }

    async fn changes(&self) -> Result<Changes> {
        let status = self
            .git_with(
                &[
                    "status",
                    "--porcelain=v1",
                    "-z",
                    "--no-renames",
                    "--untracked-files=all",
                    "--ignore-submodules=all",
                ],
                &[],
                None,
            )
            .await?;
        let mut changes = Changes::default();
        for entry in status.split('\0') {
            let (Some(code), Some(path)) = (entry.get(..2), entry.get(3..)) else {
                continue;
            };
            changes.conflicted |= code.contains('U') || matches!(code, "AA" | "DD");
            if path.ends_with('/') || private(path) {
                changes.left.push(path.to_owned());
            } else {
                changes.taken.push(path.to_owned());
            }
        }
        // Ignored files never travel; only the ones a program is likely to
        // miss are worth naming.
        let ignored = self
            .git_with(
                &[
                    "ls-files",
                    "-z",
                    "--others",
                    "--ignored",
                    "--exclude-standard",
                    "--directory",
                ],
                &[],
                None,
            )
            .await?;
        changes.left.extend(
            ignored
                .split('\0')
                .filter(|path| !path.is_empty() && !path.ends_with('/') && private(path))
                .map(str::to_owned),
        );
        changes.left.sort();
        changes.left.dedup();
        Ok(changes)
    }

    /// A commit on `head` holding `paths` as they are in the folder, which
    /// neither the folder nor its index notices.
    async fn snapshot(&self, head: &str, paths: &[String], scratch: &Path) -> Result<String> {
        let index = scratch.join("index").to_string_lossy().into_owned();
        let envs = [
            ("GIT_INDEX_FILE", index.as_str()),
            ("GIT_LITERAL_PATHSPECS", "1"),
            ("GIT_AUTHOR_NAME", "River Pilot"),
            ("GIT_AUTHOR_EMAIL", "river-pilot@localhost"),
            ("GIT_COMMITTER_NAME", "River Pilot"),
            ("GIT_COMMITTER_EMAIL", "river-pilot@localhost"),
        ];
        self.git_with(&["read-tree", head], &envs, None).await?;
        let list = paths.join("\0");
        self.git_with(
            &[
                "add",
                "--all",
                "--pathspec-from-file=-",
                "--pathspec-file-nul",
            ],
            &envs,
            Some(list.as_bytes()),
        )
        .await?;
        let tree = self.git_with(&["write-tree"], &envs, None).await?;
        let commit = self
            .git_with(
                &[
                    "commit-tree",
                    tree.trim(),
                    "-p",
                    head,
                    "-m",
                    "Changes not committed yet",
                ],
                &envs,
                None,
            )
            .await?;
        Ok(commit.trim().to_owned())
    }

    /// What the other computer needs to work on from here: the bundle, and
    /// what it is laid out from.
    async fn work(&self) -> Result<Value> {
        let head = self
            .git(&["rev-parse", "--verify", "HEAD^{commit}"])
            .await
            .context("The repository has no commits yet")?;
        let branch = self
            .git(&["symbolic-ref", "--quiet", "--short", "HEAD"])
            .await
            .ok();
        let changes = self.changes().await?;
        ensure!(
            !changes.conflicted,
            "A merge there is waiting on conflicts. Finish it first"
        );
        let listed = run_recreate_git(
            &Machine,
            &self.operation,
            Duration::from_secs(30),
            self.sandboxed,
            &self.cwd,
            &["ls-remote", "--symref", "origin", "HEAD", "refs/heads/*"],
            true,
        )
        .await
        .context("Asking origin what it has")?;
        let (mut heads, mut default) = (Vec::new(), None);
        for line in listed.lines() {
            let Some((first, name)) = line.split_once('\t') else {
                continue;
            };
            if let Some(name) = first.strip_prefix("ref: refs/heads/") {
                default = Some(name.to_owned());
            } else if let Some(name) = name.strip_prefix("refs/heads/") {
                heads.push((first.to_owned(), name.to_owned()));
            }
        }
        let scratch = tempfile::tempdir()?;
        let tip = if changes.taken.is_empty() {
            head.clone()
        } else {
            self.snapshot(&head, &changes.taken, scratch.path()).await?
        };
        let reference = format!("refs/river-pilot/carry/{}", Uuid::new_v4());
        self.git(&["update-ref", &reference, &tip]).await?;
        let bundled = self.bundle(&reference, &heads, scratch.path()).await;
        let removed = self.git(&["update-ref", "-d", &reference]).await;
        let (bundle, needs) = bundled?;
        removed?;
        Ok(json!({
            "head": head,
            "tip": tip,
            "needs": if bundle.is_some() { needs } else { vec![head.clone()] },
            "bundle": bundle.map(|bytes| STANDARD.encode(bytes)),
            "pushed": heads.iter().any(|(_, name)| Some(name) == branch.as_ref()),
            "default": default,
        }))
    }

    /// The commits of `reference` that none of origin's `heads` has, as a Git
    /// bundle, `None` when it has them all, and the commits the bundle builds
    /// on.
    async fn bundle(
        &self,
        reference: &str,
        heads: &[(String, String)],
        scratch: &Path,
    ) -> Result<(Option<Vec<u8>>, Vec<String>)> {
        // A head this checkout never fetched is no commit it could leave out.
        let mut range = format!("{reference}\n");
        for (sha, _) in heads {
            range.push_str(&format!("^{sha}\n"));
        }
        let listed = self
            .git_with(
                &["rev-list", "--ignore-missing", "--boundary", "--stdin"],
                &[],
                Some(range.as_bytes()),
            )
            .await?;
        let (needs, new): (Vec<_>, Vec<_>) = listed.lines().partition(|line| line.starts_with('-'));
        if new.is_empty() {
            return Ok((None, Vec::new()));
        }
        let path = scratch.join("work.bundle");
        let file = path.to_string_lossy();
        self.git_with(
            &[
                "bundle",
                "create",
                "--quiet",
                &file,
                "--ignore-missing",
                "--stdin",
            ],
            &[],
            Some(range.as_bytes()),
        )
        .await
        .context("Packing the work origin does not have")?;
        let size = fs_err::metadata(&path)?.len();
        ensure!(
            size <= MAX_BUNDLE,
            "The work that isn’t pushed is {} MB, more than the {} MB that can be sent. Push the branch first",
            size / 1024 / 1024,
            MAX_BUNDLE / 1024 / 1024
        );
        let needs = needs
            .iter()
            .map(|line| line.trim_start_matches('-').to_owned())
            .collect();
        Ok((Some(fs_err::read(&path)?), needs))
    }
}

/// Whether a file's name says it holds a key or a credential.
fn private(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();
    if name == ".env" || name.starts_with(".env.") {
        return ![".example", ".sample", ".template"]
            .iter()
            .any(|kind| name.ends_with(kind));
    }
    [
        ".pem",
        ".key",
        ".p12",
        ".pfx",
        ".jks",
        ".keystore",
        ".tfvars",
        ".tfvars.json",
    ]
    .iter()
    .any(|end| name.ends_with(end))
        || matches!(
            name.as_str(),
            "id_rsa"
                | "id_dsa"
                | "id_ecdsa"
                | "id_ed25519"
                | "credentials"
                | "credentials.json"
                | "secrets.json"
                | "secrets.yml"
                | "secrets.yaml"
                | "secrets.toml"
                | ".netrc"
                | ".npmrc"
                | ".pypirc"
        )
}

const NO_REPOSITORY: &str =
    "Its folder isn’t a Git repository with an online copy, so the other computer can’t get it";

/// What carrying thread `id` would take along and what would stay, or why it
/// can't go. Read from its folder without asking origin, so it answers fast.
pub async fn preview(core: &Core, id: &str) -> Result<Value> {
    let (refused, cwd) = {
        let store = core.state.store.lock();
        let thread = store.thread(id)?;
        (refusal(&store, &thread)?, thread.cwd)
    };
    if let Some(why) = refused {
        return Ok(json!({"refused": why}));
    }
    let Ok(folder) = Folder::open(core, id, &cwd).await else {
        return Ok(json!({"refused": NO_REPOSITORY}));
    };
    let origin = folder.git(&["remote", "get-url", "origin"]).await.ok();
    let Some(url) = origin.as_deref().and_then(crate::credentials::repository) else {
        return Ok(json!({"refused": NO_REPOSITORY}));
    };
    let changes = folder.changes().await?;
    if changes.conflicted {
        return Ok(json!({"refused": "A merge there is waiting on conflicts. Finish it first"}));
    }
    let unpushed = folder
        .git(&["rev-list", "--count", "HEAD", "--not", "--remotes=origin"])
        .await
        .context("Counting the commits that aren’t pushed")?;
    Ok(json!({
        "repository": crate::github_files::repository(&url).unwrap_or(url),
        "changed": changes.taken.len(),
        "unpushed": unpushed.parse::<u64>().unwrap_or_default(),
        "left": changes.left.iter().take(LISTED).collect::<Vec<_>>(),
        "leftCount": changes.left.len(),
    }))
}

/// Carries thread `id` to the linked host `host` and closes it here. Returns
/// the thread that goes on there, as this daemon holds it. A turn under way
/// stops first; if the thread then can't go, it picks its work up again here.
pub async fn carry(core: &Core, id: &str, host: &str) -> Result<Value> {
    let peer = crate::handoff::target(core, id, host)?;
    ensure!(
        peer.capability(link::wire::THREAD_CARRY) == Some(true),
        "Update River Pilot on {}: it can’t take a thread’s unfinished work yet",
        peer.name
    );
    let ready = preview(core, id).await?;
    if let Some(why) = ready["refused"].as_str() {
        bail!("{why}");
    }
    let working = {
        let thread = core.state.store.lock().thread(id)?;
        thread.status.busy() || thread.active_turn
    };
    if working {
        crate::action::stop(core, id).await?;
    }
    let sent = send(core, id, &peer).await;
    let created = match sent {
        Ok(created) => created,
        Err(error) => {
            if working
                && let Err(resume) = Box::pin(crate::action::dispatch(
                    core,
                    crate::action::Actor::User,
                    crate::action::Action::Resume {
                        id: id.to_owned(),
                        request: Uuid::new_v4().to_string(),
                    },
                ))
                .await
            {
                tracing::warn!(thread = %id, error = %format!("{resume:#}"), "a thread that could not be carried did not pick its turn up again");
            }
            return Err(error);
        }
    };
    // It goes on there whatever happens here: a failed close leaves this one
    // open, which the user can close.
    if let Err(error) = Box::pin(crate::action::dispatch(
        core,
        crate::action::Actor::User,
        crate::action::Action::SetPlacement {
            id: id.to_owned(),
            placement: Placement::Retired,
        },
    ))
    .await
    {
        tracing::warn!(thread = %id, error = %format!("{error:#}"), "a carried thread did not close here");
    }
    Ok(created)
}

async fn send(core: &Core, id: &str, peer: &crate::peers::Peer) -> Result<Value> {
    let thread = core.state.store.lock().thread(id)?;
    let work = Folder::open(core, id, &thread.cwd).await?.work().await?;
    let mut manifest = crate::fork::manifest_for_host(
        core,
        id.to_owned(),
        None,
        crate::remote_control::computer_name(),
    )
    .await?;
    let copy = &mut manifest["details"]["thread"];
    copy["title"] = json!(thread.title);
    copy["untitled"] = json!(thread.untitled);
    copy["forkedFrom"]["moved"] = json!(true);
    manifest["workspaceOrigin"] = crate::handoff::workspace_origin(&manifest).await;
    manifest["carry"] = work;
    let root = core.state.root.clone();
    let manifest = tokio::task::spawn_blocking(move || {
        crate::handoff::pack(&root, &mut manifest).map(|()| manifest)
    })
    .await
    .context("joining the thread's file packing")??;
    let answer = crate::handoff::send(peer, manifest).await?;
    crate::handoff::hold(core, &answer["thread"])
}

/// Where this computer keeps, or will clone, the repository at `url` when no
/// thread here has worked in it: `~/Projects/<name>`.
pub(crate) async fn place(core: &Core, url: &str) -> Result<String> {
    #[cfg(not(test))]
    let projects = {
        let _ = core;
        crate::instance::home_dir().join("Projects")
    };
    #[cfg(test)]
    let projects = core.state.root.join("Projects");
    let last = url.trim_end_matches('/').rsplit(['/', ':']).next();
    let name = last.map(|name| name.strip_suffix(".git").unwrap_or(name));
    let name = name
        .filter(|name| !name.is_empty() && !name.starts_with('.'))
        .with_context(|| format!("{url} names no repository"))?;
    for n in 1.. {
        let path = projects.join(if n == 1 {
            name.to_owned()
        } else {
            format!("{name}-{n}")
        });
        let text = path.to_string_lossy().into_owned();
        if !path.exists() {
            return Ok(text);
        }
        if let Ok(origin) = crate::git::run_inspect(
            &Machine,
            &Operation::new(),
            &text,
            &["remote", "get-url", "origin"],
        )
        .await
            && crate::handoff::same_repository(&origin, url)
        {
            return Ok(text);
        }
    }
    unreachable!("a free name is found before the numbers run out")
}

/// Keeps the bundle a sender carried for thread `id` until its setup is done,
/// and drops those whose setup is gone.
pub(crate) fn keep_bundle(root: &Path, id: &str, encoded: &str) -> Result<PathBuf> {
    for entry in fs_err::read_dir(root)?.flatten() {
        let path = entry.path();
        if entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with("worktree-") && name.ends_with(BUNDLE))
            && !path.with_extension("json").exists()
        {
            crate::workflow::remove_intent(&path)?;
        }
    }
    let path = root.join(format!("worktree-{id}{BUNDLE}"));
    fs_err::write(&path, STANDARD.decode(encoded)?)?;
    Ok(path)
}

/// The setup of a carried thread (`operation: "carry"`): the repository,
/// cloned first when it is not here, and a worktree of it with the sender's
/// commits and, uncommitted, its uncommitted changes.
pub(crate) async fn land(
    input: &Value,
    limit: Duration,
    check: Option<(&crate::team_sharing::SandboxedGitCheck, Option<&str>)>,
) -> Result<Workspace> {
    let field = |name: &str| {
        input[name]
            .as_str()
            .with_context(|| format!("The carried work has no {name}"))
    };
    let (repository, destination) = (field("repository")?, field("cwd")?);
    let (branch, head, tip) = (field("branch")?, field("head")?, field("tip")?);
    let needs: Vec<&str> = input["needs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    // They came from another computer and go to Git as arguments.
    ensure!(
        needs.iter().chain([&head, &tip]).all(|commit| {
            commit.len() >= 40 && commit.bytes().all(|byte| byte.is_ascii_hexdigit())
        }),
        "The carried work names something that is no commit"
    );
    let operation = Operation::new();
    crate::workflow::at_destination(repository, clone(&operation, field("url")?, repository))
        .await?;
    let (guard, sandboxed) = enter_worktree_git_mode(check, &[repository, destination]).await?;
    let git = async |cwd: &str, args: &[&str], remote: bool| {
        run_recreate_git(&Machine, &operation, limit, sandboxed, cwd, args, remote).await
    };
    let has = async |commit: &str| {
        let commit = format!("{commit}^{{commit}}");
        crate::git::run_inspect(
            &Machine,
            &operation,
            repository,
            &["cat-file", "-e", &commit],
        )
        .await
        .is_ok()
    };
    if !has(tip).await {
        let mut missing = false;
        for need in &needs {
            missing |= !has(need).await;
        }
        if missing {
            git(
                repository,
                &["fetch", "--no-recurse-submodules", "origin", "refs/heads/*"],
                true,
            )
            .await
            .context("Fetching what origin has")?;
        }
        if let Some(bundle) = input["bundle"].as_str() {
            git(repository, &["bundle", "unbundle", bundle], false)
                .await
                .context("Unpacking the work that came along")?;
        }
        ensure!(
            has(tip).await,
            "Origin no longer has the commits this work builds on"
        );
    }
    if Machine.stat(destination).await?.exists {
        // A setup cut short after it made the worktree finishes here.
        let seen = inspect_workspace_in_mode(&Machine, &operation, destination, check).await?;
        ensure!(
            seen.branch.as_deref() == Some(branch)
                && crate::workflow::checked_out(&Machine, &operation, destination).await,
            "{destination} is already here and isn’t this thread’s"
        );
    } else {
        if let Some(parent) = Path::new(destination).parent() {
            Machine.create_dir_all(&parent.to_string_lossy()).await?;
        }
        worktree_add_checked(
            &Machine,
            &operation,
            limit,
            sandboxed,
            repository,
            destination,
            Some(branch),
            &["--no-track", "-b", branch, "--", destination, tip],
        )
        .await?;
    }
    if tip != head && git(destination, &["rev-parse", "HEAD"], false).await? == tip {
        // The last commit only carried the changes: they are uncommitted again.
        git(destination, &["reset", "--quiet", "--mixed", head], false).await?;
    }
    if let Some(from) = input["track"].as_str() {
        let merge = format!("refs/heads/{from}");
        for (key, value) in [("remote", "origin"), ("merge", merge.as_str())] {
            let key = format!("branch.{branch}.{key}");
            git(repository, &["config", &key, value], false).await?;
        }
    }
    drop(guard);
    inspect_workspace_in_mode(&Machine, &operation, destination, check).await
}

/// Clones `url` into `repository` unless it is there. GitHub's is tried over
/// HTTPS and SSH, since the two computers may sign in differently.
async fn clone(operation: &Operation, url: &str, repository: &str) -> Result<()> {
    if Path::new(repository).exists() {
        return Ok(());
    }
    let parent = Path::new(repository)
        .parent()
        .context("The repository has no folder to go in")?
        .to_string_lossy()
        .into_owned();
    Machine.create_dir_all(&parent).await?;
    let mut urls = vec![url.to_owned()];
    if let Some(page) = crate::github_files::repository(url) {
        let path = page.trim_start_matches("https://github.com/").to_owned();
        for other in [format!("{page}.git"), format!("git@github.com:{path}.git")] {
            let https = other.starts_with("https");
            if https != url.starts_with("https") {
                urls.push(other);
            }
        }
    }
    let mut failed = None;
    for url in &urls {
        let cloned = crate::workflow::run_within_env(
            operation,
            CLONE_LIMIT,
            "git",
            &parent,
            &["clone", "--quiet", "--", url, repository],
            &[("GIT_TERMINAL_PROMPT", "0")],
        )
        .await;
        match cloned {
            Ok(_) => return Ok(()),
            Err(error) => failed = failed.or(Some(error)),
        }
    }
    let error = failed.context("No address to clone from")?;
    Err(error.context(format!(
        "{url} is not on this machine, and cloning it failed. Sign Git in there, then retry"
    )))
}
