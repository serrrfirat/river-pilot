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
//!
//! Everything else goes along too, so it is the thread that moves, under a
//! new id: its records, waiting messages, schedules and heartbeat, the
//! requests it is working on, and its place among other threads. The closed
//! one keeps only its transcript, and each host that has a thread naming it
//! as parent, captain, caller or watched thread names the new one instead
//! (`follow`). Threads working for it move with it, one after the other; one
//! that can't stays and goes on working for it from where it is.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    app::Core,
    credentials::Operation,
    git::SAFE_INSPECT_ARGS,
    link,
    machine::Machine,
    model::{ForkSource, Placement, Role, Status, Thread, Workspace},
    store::{Store, rows},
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
fn refusal(store: &Store, thread: &Thread) -> Option<&'static str> {
    if !store.owns(thread) {
        Some("It runs on another computer")
    } else if thread.placement == Placement::Retired {
        Some("It is closed")
    } else if thread.setup.is_some() {
        Some("Its folder is still being set up")
    } else if thread.delegate {
        Some("It acts for you on this computer")
    } else if thread.memory_agent || thread.publication.is_some() || thread.published.is_some() {
        Some("It belongs to this computer")
    } else {
        None
    }
}

/// The open threads here that work for thread `id`, directly or through
/// another, each after the one it works for.
fn workers(store: &Store, id: &str) -> Result<Vec<Thread>> {
    let mut open: Vec<Thread> = store
        .threads()?
        .into_iter()
        .filter(|thread| {
            thread.id != id
                && store.owns(thread)
                && thread.placement != Placement::Retired
                && !thread.deleted
                && !thread.delegate
        })
        .collect();
    let mut leaders = vec![id.to_owned()];
    let mut found = Vec::new();
    let mut next = 0;
    while let Some(leader) = leaders.get(next).cloned() {
        next += 1;
        let (under, rest): (Vec<_>, Vec<_>) = open.into_iter().partition(|thread| {
            [&thread.parent, &thread.reports_to]
                .into_iter()
                .any(|to| to.as_deref() == Some(leader.as_str()))
        });
        open = rest;
        leaders.extend(under.iter().map(|thread| thread.id.clone()));
        found.extend(under);
    }
    Ok(found)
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
    let (refused, cwd, workers) = {
        let store = core.state.store.lock();
        let thread = store.thread(id)?;
        let refused = refusal(&store, &thread);
        (refused, thread.cwd, workers(&store, id)?.len())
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
        "workers": workers,
    }))
}

/// The threads being carried now: a second ask for one is refused, or it
/// would make a second copy.
static MOVING: parking_lot::Mutex<Vec<String>> = parking_lot::const_mutex(Vec::new());

struct Moving(String);

impl Moving {
    fn begin(id: &str) -> Result<Self> {
        let mut moving = MOVING.lock();
        ensure!(
            !moving.iter().any(|other| other == id),
            "It is already moving to another computer"
        );
        moving.push(id.to_owned());
        Ok(Self(id.to_owned()))
    }
}

impl Drop for Moving {
    fn drop(&mut self) {
        MOVING.lock().retain(|id| *id != self.0);
    }
}

/// Carries thread `id`, and the threads working for it, to the linked host
/// `host` and closes them here. Returns the thread that goes on there, as
/// this daemon holds it, with what became of the others in `carried`. A turn
/// under way stops first and goes on there, or here if the thread can't go.
pub async fn carry(core: &Core, id: &str, host: &str) -> Result<Value> {
    let workers = workers(&core.state.store.lock(), id)?;
    let mut folders = HashMap::new();
    let (mut created, left) = carry_one(core, id, host, &mut folders).await?;
    let (mut along, mut stayed) = (Vec::new(), Vec::new());
    for worker in workers {
        match Box::pin(carry_one(core, &worker.id, host, &mut folders)).await {
            Ok((thread, _)) => along.push(json!({
                "id": thread["id"], "title": worker.title, "was": worker.id,
            })),
            Err(error) => stayed.push(json!({
                "id": worker.id, "title": worker.title, "why": format!("{error:#}"),
            })),
        }
    }
    created["carried"] = json!({"along": along, "stayed": stayed, "left": left});
    Ok(created)
}

/// Carries one thread and returns it with the files that stay behind.
/// `folders` names, by its folder here, a thread already carried from it:
/// the two go on sharing one folder there.
async fn carry_one(
    core: &Core,
    id: &str,
    host: &str,
    folders: &mut HashMap<String, String>,
) -> Result<(Value, Value)> {
    let _moving = Moving::begin(id)?;
    crate::modules::before_host_call(core, host).await?;
    let peer = crate::handoff::target(core, id, host)?;
    ensure!(
        peer.capability(link::wire::THREAD_MOVE) == Some(true),
        "Update River Pilot on {}: it can’t take a thread’s unfinished work yet",
        peer.name
    );
    let ready = preview(core, id).await?;
    if let Some(why) = ready["refused"].as_str() {
        bail!("{why}");
    }
    let left = ready["left"].clone();
    let parked = Parked::park(core, id)?;
    let sent = async {
        if parked.working {
            crate::action::stop(core, id).await?;
        }
        send(core, id, &peer, &parked, &left, folders).await
    }
    .await;
    let created = match sent {
        Ok(created) => created,
        Err(error) => {
            if let Err(error) = parked.unpark(core, id, &peer.name) {
                crate::errors::report(core, Some(id), &format!("{error:#}"));
            }
            return Err(error);
        }
    };
    // It goes on there whatever happens here: a failed close leaves this one
    // open, which the user can close.
    if let Err(error) = leave(core, id, &created).await {
        crate::errors::report(
            core,
            None,
            &format!(
                "Closing {id}, which was carried to {}: {error:#}",
                peer.name
            ),
        );
    }
    let there = core
        .state
        .store
        .lock()
        .thread(created["id"].as_str().unwrap_or_default())?;
    Ok((json!(there), left))
}

/// A thread held still while it is carried: nothing starts in it, and the
/// requests it works on are set aside, so stopping its turn reports nothing
/// to whoever asked.
struct Parked {
    /// The turn under way is to go on.
    working: bool,
    /// It waits for threads working for it.
    delegating: bool,
    /// The user had paused it.
    paused: bool,
    /// The open requests, by id, as they were.
    requests: HashMap<String, Value>,
}

impl Parked {
    fn park(core: &Core, id: &str) -> Result<Self> {
        let mut store = core.state.store.lock();
        let thread = store.thread(id)?;
        let open = rows(
            &store.conn,
            "SELECT body FROM requests WHERE thread_id=?1 AND json_extract(body,'$.state')='active'",
            [id],
        )?;
        let parked = Self {
            working: matches!(thread.status, Status::Running | Status::Waiting)
                || thread.active_turn,
            delegating: thread.status == Status::Delegating && !thread.active_turn,
            paused: thread.queue_paused,
            requests: open
                .into_iter()
                .filter_map(|body| Some((body["id"].as_str()?.to_owned(), body)))
                .collect(),
        };
        store.atomically("park_thread", |store| {
            store.conn.execute(
                "UPDATE requests SET body=json_set(body,'$.state','completed','$.outcome','moved') WHERE thread_id=?1 AND json_extract(body,'$.state')='active'",
                [id],
            )?;
            store.pause_queue(id)
        })?;
        Ok(parked)
    }

    /// Puts the thread back to work where it was.
    fn unpark(&self, core: &Core, id: &str, name: &str) -> Result<()> {
        {
            let mut store = core.state.store.lock();
            store.atomically("unpark_thread", |store| {
                for (request, body) in &self.requests {
                    store.conn.execute(
                        "UPDATE requests SET body=?2 WHERE id=?1",
                        params![request, body.to_string()],
                    )?;
                }
                Ok(())
            })?;
        }
        go_on(
            core,
            id,
            self,
            self.working.then(|| {
                format!(
                    "Your turn stopped so this thread could move to {name}, and the move did not work out, so it stays here. Go on where you left off."
                )
            }),
        )
    }
}

/// Lets thread `id` run again after `parked` held it, with `text` as its
/// next turn when one was under way.
fn go_on(core: &Core, id: &str, parked: &Parked, text: Option<String>) -> Result<()> {
    let epochs = core.state.agent.epochs(id);
    let thread = {
        let store = core.state.store.lock();
        let mut thread = store.thread(id)?;
        thread.queue_paused = parked.paused;
        thread.stopped_by_user = false;
        if text.is_none() {
            store.arm_tick(&mut thread)?;
        }
        store.save_thread(&thread)?;
        thread
    };
    crate::warps::emit_threads(core, std::slice::from_ref(&thread))?;
    if parked.delegating {
        crate::agent::emit(
            core,
            id,
            crate::model::RuntimeEvent::Status {
                status: Status::Delegating,
                turn: false,
                failed_on: None,
            },
        );
    }
    if let Some(text) = text {
        crate::queue::submit(
            core,
            id,
            text.clone(),
            Vec::new(),
            Vec::new(),
            crate::queue::Delivery::Now,
            crate::queue::RequestOrigin::Scheduled {
                notice: crate::message::Notice::Restart { text },
                request: None,
            },
            epochs,
        )?;
        return Ok(());
    }
    if parked.paused {
        return Ok(());
    }
    // What waited in it, or arrived for it meanwhile.
    let (core, id) = (core.clone(), id.to_owned());
    core.clone().runtime().spawn(async move {
        if crate::action::await_setup(&core, &id).await.is_err() {
            return;
        }
        let waiting = core
            .state
            .store
            .lock()
            .queued(Some(&id))
            .is_ok_and(|queued| !queued.is_empty());
        if waiting {
            drop(crate::queue::advance(
                &core,
                &id,
                None,
                crate::queue::Delivery::Queue,
                epochs,
            ));
        }
        if let Err(error) = core.state.agent.wake_peer(&core, &id) {
            tracing::debug!(thread = %id, error = %format!("{error:#}"), "waking a thread that moved");
        }
    });
    Ok(())
}

async fn send(
    core: &Core,
    id: &str,
    peer: &crate::peers::Peer,
    parked: &Parked,
    left: &Value,
    folders: &mut HashMap<String, String>,
) -> Result<Value> {
    let thread = core.state.store.lock().thread(id)?;
    let beside = folders.get(&thread.cwd).cloned();
    let mut work = match &beside {
        Some(first) => json!({"beside": first}),
        None => Folder::open(core, id, &thread.cwd).await?.work().await?,
    };
    let new = Uuid::new_v4().to_string();
    let (mut manifest, lineage) = {
        let (id, new, requests) = (id.to_owned(), new.clone(), parked.requests.clone());
        crate::fork::read_apart(core, move |store| {
            Ok((departing(store, &id, &new, &requests)?, store.lineage(&id)?))
        })
        .await?
    };
    let here = crate::remote_control::computer_name();
    work["from"] = json!(id);
    work["lineage"] = json!(lineage);
    work["paused"] = json!(parked.paused);
    work["delegating"] = json!(parked.delegating);
    work["goOn"] = json!(parked.working.then(|| {
        let kept: Vec<&str> = left.as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        let kept = if kept.is_empty() {
            String::new()
        } else {
            format!(" These files stayed on {here}, because they look like keys: {}.", kept.join(", "))
        };
        format!(
            "This thread moved from {here} to {}, as thread {new}. Its commits and uncommitted changes came along to the folder you are in now; running programs did not.{kept} Go on where you left off.",
            peer.name
        )
    }));
    manifest["workspaceOrigin"] = crate::handoff::workspace_origin(&manifest).await;
    manifest["carry"] = work;
    let root = core.state.root.clone();
    let manifest = tokio::task::spawn_blocking(move || {
        crate::handoff::pack(&root, &mut manifest).map(|()| manifest)
    })
    .await
    .context("joining the thread's file packing")??;
    let sent = crate::handoff::send(peer, manifest).await;
    folders.entry(thread.cwd).or_insert(new.clone());
    match sent {
        Ok(answer) => crate::handoff::hold(core, &answer["thread"]),
        // It arrived there though its answer did not: that host said so.
        Err(error) => match core.state.store.lock().find_thread(&new)? {
            Some(thread) => Ok(json!(thread)),
            None => Err(error),
        },
    }
}

/// Everything thread `id` is, as thread `new` with `requests` open again.
fn departing(
    store: &Store,
    id: &str,
    new: &str,
    requests: &HashMap<String, Value>,
) -> Result<Value> {
    let mut thread = store.thread(id)?;
    let mut manifest = store.manifest(id)?;
    for request in manifest["details"]["requests"]
        .as_array_mut()
        .into_iter()
        .flatten()
    {
        if let Some(open) = request["id"].as_str().and_then(|id| requests.get(id)) {
            *request = open.clone();
        }
    }
    for key in [
        "details",
        "transcript",
        "dismissedNeeds",
        "artifactRevisions",
        "artifactComments",
        "artifactFiles",
        "artifactData",
        "milestoneRevisions",
    ] {
        rename(&mut manifest[key], id, new);
    }
    for item in manifest["transcript"].as_array_mut().into_iter().flatten() {
        if item["kind"] != "question"
            && matches!(item["state"].as_str(), Some("running" | "pending"))
        {
            item["state"] = json!("resolved");
        }
    }
    // What it used was counted here.
    manifest["activity"] = json!([]);
    thread.forked_from = Some(ForkSource {
        thread_id: id.to_owned(),
        event_seq: store.conn.query_row(
            "SELECT coalesce(max(seq),0) FROM events WHERE thread_id=?1",
            [id],
            |row| row.get(0),
        )?,
        moved: true,
    });
    thread.id = new.to_owned();
    // No host owns it until the other one keeps it.
    thread.host.clear();
    thread.status = Status::Idle;
    thread.active_turn = false;
    thread.compacting = false;
    thread.running_tools.clear();
    thread.waiting_on_tools = false;
    thread.failed_on = None;
    thread.retry = None;
    thread.sleep = thread.sleep.filter(|sleep| !sleep.tick);
    thread.nudge = None;
    thread.stopped_by_user = false;
    thread.stopped_by_all = false;
    thread.interrupted_by_all = false;
    thread.restart_notice_at = None;
    thread.worktree_removed = None;
    thread.lease = 0;
    thread.draft.clear();
    // Its text goes; the file is this computer's.
    thread.instructions_file = None;
    // What the user let it do without asking was about this computer.
    thread.allowed.clear();
    manifest["details"]["thread"] = json!(thread);
    Ok(manifest)
}

/// Names `new` wherever `value` names thread `id`.
fn rename(value: &mut Value, id: &str, new: &str) {
    match value {
        Value::String(text) if text == id => new.clone_into(text),
        Value::String(text) => {
            let item = format!("item:{id}:");
            if let Some(rest) = text.strip_prefix(&item) {
                *text = format!("item:{new}:{rest}");
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|item| rename(item, id, new)),
        Value::Object(fields) => fields.values_mut().for_each(|field| rename(field, id, new)),
        _ => {}
    }
}

/// Closes thread `id`, which goes on as `created`, and has every host name
/// that one where it named this.
async fn leave(core: &Core, id: &str, created: &Value) -> Result<()> {
    let new = created["id"].as_str().context("The thread has no id")?;
    let late = {
        let mut store = core.state.store.lock();
        store.atomically("leave_thread", |store| {
            let late = store.late_peers(id)?;
            store.strip(id)?;
            store.take_place(id, new)?;
            Ok(late)
        })?
    };
    follow(core, id, new)?;
    for peer in core.state.peers.all() {
        if peer.host != created["host"].as_str().unwrap_or_default()
            && !peer.is_shared()
            && peer.runs(link::wire::THREAD_MOVE)
        {
            core.state.store.lock().peer_outbox_push(
                &peer.host,
                &json!({"op": "moved", "from": id, "thread": created}),
            )?;
        }
    }
    {
        // An event that came after the thread was read goes after it.
        let mut store = core.state.store.lock();
        for event in late {
            store.insert_peer_event(new, &event.from.clone(), &event)?;
        }
    }
    Box::pin(crate::action::dispatch(
        core,
        crate::action::Actor::User,
        crate::action::Action::SetPlacement {
            id: id.to_owned(),
            placement: Placement::Retired,
        },
    ))
    .await?;
    core.emit("river-pilot-changed", id)?;
    crate::queue::emit(core, id)?;
    crate::needs_human::emit(core)
}

/// Has every thread here that named thread `from` name `to`, which it goes
/// on as.
pub(crate) fn follow(core: &Core, from: &str, to: &str) -> Result<()> {
    let changed = core.state.store.lock().follow(from, to)?;
    crate::warps::emit_threads(core, &changed)
}

/// The word of linked host `sender` that `body.from` goes on as
/// `body.thread`. When that one went there from here and its answer was lost
/// on the way, the one here closes now.
pub(crate) async fn moved(core: &Core, sender: &str, body: &Value) -> Result<()> {
    ensure!(
        !crate::peers::is_shared_host(core, sender),
        "Only the user's own computers move threads"
    );
    let from = body["from"].as_str().context("moved names no thread")?;
    let thread = crate::handoff::hold(core, &body["thread"])?;
    let to = thread["id"].as_str().context("moved names no new thread")?;
    let open = {
        let store = core.state.store.lock();
        store
            .find_thread(from)?
            .is_some_and(|from| store.owns(&from) && from.placement != Placement::Retired)
    };
    if !open {
        return follow(core, from, to);
    }
    ensure!(
        thread["host"] == sender
            && thread["forkedFrom"]["moved"] == true
            && thread["forkedFrom"]["threadId"] == from,
        "{to} is not where {from} went"
    );
    // Its own move closes it, or finds the thread held above.
    let Ok(_moving) = Moving::begin(from) else {
        return Ok(());
    };
    leave(core, from, &thread).await
}

/// Takes up thread `id`, just kept from a manifest whose `carry` is `work`:
/// what named the one it was names it, and it works as it did there.
pub(crate) fn arrive(core: &Core, host: &str, id: &str, work: &Value) -> Result<()> {
    let from = work["from"]
        .as_str()
        .context("The carried work has no from")?;
    {
        // Again, in case the answer to `host` is lost: only one of the two
        // may go on.
        let mut store = core.state.store.lock();
        let thread = store.thread(id)?;
        store.peer_outbox_push(
            host,
            &json!({"op": "moved", "from": from, "thread": thread}),
        )?;
    }
    core.state.store.lock().take_place(from, id)?;
    follow(core, from, id)?;
    let parked = Parked {
        working: work["goOn"].is_string(),
        delegating: work["delegating"] == true,
        paused: work["paused"] == true,
        requests: HashMap::new(),
    };
    go_on(core, id, &parked, work["goOn"].as_str().map(str::to_owned))
}

/// Where a thread carried beside thread `first`, from the same folder, works
/// here: the setup that waits for that one's folder, or `None` when it is
/// not here.
pub(crate) fn beside(core: &Core, first: &str) -> Result<Option<Value>> {
    let store = core.state.store.lock();
    let Some(thread) = store
        .find_thread(first)?
        .filter(|thread| store.owns(thread))
    else {
        return Ok(None);
    };
    drop(store);
    let intent = crate::workflow::intent_path(&core.state, first);
    let folder = match fs_err::read_to_string(&intent) {
        Ok(text) => serde_json::from_str::<Value>(&text)?["cwd"]
            .as_str()
            .map_or(thread.cwd, str::to_owned),
        Err(_) => thread.cwd,
    };
    Ok(Some(json!({
        "operation": "carry",
        "requestId": Uuid::new_v4().to_string(),
        "cwd": folder,
        "after": intent,
    })))
}

impl Store {
    /// The threads thread `id` was before it moved here, and itself.
    fn lineage(&self, id: &str) -> Result<Vec<String>> {
        let mut lineage = vec![id.to_owned()];
        let mut next = self.thread(id)?;
        while let Some(from) = next.forked_from.filter(|from| from.moved) {
            if lineage.contains(&from.thread_id) {
                break;
            }
            lineage.push(from.thread_id.clone());
            let Some(before) = self.find_thread(&from.thread_id)? else {
                break;
            };
            next = before;
        }
        Ok(lineage)
    }

    /// The thread that thread `id` goes on as after it moved to another
    /// computer, or `id` itself. One reopened here is itself again; what
    /// another host's row says of that may be old.
    pub(crate) fn went_on(&self, id: &str) -> Result<String> {
        let mut current = id.to_owned();
        let mut seen = HashSet::new();
        while seen.insert(current.clone()) {
            if self
                .find_thread(&current)?
                .is_some_and(|thread| self.owns(&thread) && thread.placement != Placement::Retired)
            {
                break;
            }
            let next: Option<String> = self
                .conn
                .query_row(
                    "SELECT id FROM threads WHERE json_extract(body,'$.forkedFrom.moved')=1 AND json_extract(body,'$.forkedFrom.threadId')=?1 ORDER BY rowid DESC LIMIT 1",
                    [&current],
                    |row| row.get(0),
                )
                .optional()?;
            let Some(next) = next else {
                break;
            };
            current = next;
        }
        Ok(current)
    }

    /// Takes from a thread that goes on elsewhere all but its transcript:
    /// its records, messages and requests went along, and it stands in no
    /// relation to another thread any more.
    pub(crate) fn strip(&mut self, id: &str) -> Result<()> {
        let mut thread = self.thread(id)?;
        self.atomically("strip_thread", |store| {
            for sql in [
                "DELETE FROM completed_needs WHERE id IN (SELECT id FROM human_decisions WHERE thread_id=?1)",
                "DELETE FROM brief_links WHERE thread_id=?1",
                "DELETE FROM artifact_revisions WHERE id IN (SELECT id FROM artifacts WHERE thread_id=?1)",
                "DELETE FROM artifact_comments WHERE id IN (SELECT id FROM artifacts WHERE thread_id=?1)",
                "DELETE FROM artifact_data WHERE id IN (SELECT id FROM artifacts WHERE thread_id=?1)",
                "DELETE FROM artifact_files WHERE id IN (SELECT id FROM artifacts WHERE thread_id=?1)",
                "DELETE FROM milestone_revisions WHERE id IN (SELECT id FROM milestones WHERE thread_id=?1)",
                "DELETE FROM artifacts WHERE thread_id=?1",
                "DELETE FROM milestones WHERE thread_id=?1",
                "DELETE FROM prs WHERE thread_id=?1",
                "DELETE FROM human_decisions WHERE thread_id=?1",
                "DELETE FROM queued_messages WHERE thread_id=?1",
                "DELETE FROM requests WHERE thread_id=?1",
                "DELETE FROM peer_inbox WHERE recipient=?1",
                "UPDATE items SET body=json_set(body,'$.state','resolved') WHERE thread_id=?1 AND json_extract(body,'$.kind') IN ('question','approval') AND json_extract(body,'$.state')='pending'",
            ] {
                store.conn.execute(sql, [id])?;
            }
            // That memories reached it stays true of its transcript.
            store.conn.execute(
                "DELETE FROM journal WHERE thread_id=?1 AND kind!=?2",
                params![id, crate::memory::MEMORY_EXPOSURE],
            )?;
            thread.parent = None;
            thread.delegation = None;
            thread.delivery = None;
            thread.acknowledged = None;
            thread.reports_to = None;
            thread.role = None;
            thread.persistent = None;
            thread.schedules.clear();
            thread.schedule_due = None;
            thread.sleep = None;
            thread.reminder = None;
            thread.nudge = None;
            thread.retire_on_idle = false;
            thread.unread = false;
            store.save_thread(&thread)
        })
    }

    /// Lists thread `to` where thread `from` is in this computer's sidebar.
    fn take_place(&self, from: &str, to: &str) -> Result<()> {
        if let Some(from) = self.find_thread(from)? {
            self.conn.execute(
                "UPDATE threads SET body=json_set(body,'$.position',?2) WHERE id=?1",
                params![to, from.position],
            )?;
        }
        Ok(())
    }

    /// The peer events thread `id` has not read.
    fn late_peers(&self, id: &str) -> Result<Vec<crate::delegation::PeerEvent>> {
        rows(
            &self.conn,
            "SELECT body FROM peer_inbox WHERE recipient=?1 AND consumed=0 ORDER BY seq",
            [id],
        )?
        .into_iter()
        .map(|event| Ok(serde_json::from_value(event)?))
        .collect()
    }

    /// Names `to` wherever a thread, request or watch here names `from`.
    /// Returns the threads that changed.
    fn follow(&mut self, from: &str, to: &str) -> Result<Vec<Thread>> {
        let names = |id: &Option<String>| id.as_deref() == Some(from);
        let mut changed = Vec::new();
        for mut thread in self.threads()? {
            if !self.owns(&thread) || thread.id == from || thread.deleted {
                continue;
            }
            let before = thread.clone();
            for field in [&mut thread.parent, &mut thread.reports_to] {
                if names(field) {
                    *field = Some(to.to_owned());
                }
            }
            if let Some(Role::Reviewer { author }) = &mut thread.role
                && author == from
            {
                to.clone_into(author);
            }
            for schedule in &mut thread.schedules {
                if names(&schedule.by) {
                    schedule.by = Some(to.to_owned());
                }
            }
            if thread.parent != before.parent
                || thread.reports_to != before.reports_to
                || thread.role != before.role
                || thread.schedules != before.schedules
            {
                changed.push(thread);
            }
        }
        self.atomically("follow_thread", |store| {
            for thread in &changed {
                store.save_thread(thread)?;
            }
            for sql in [
                "UPDATE requests SET body=json_set(body,'$.caller.thread',?2) WHERE json_extract(body,'$.caller.kind')='thread' AND json_extract(body,'$.caller.thread')=?1 AND json_extract(body,'$.state')!='completed'",
                "UPDATE queued_messages SET body=json_set(body,'$.from',?2) WHERE json_extract(body,'$.from')=?1",
                "UPDATE queued_messages SET body=json_set(body,'$.message.from',?2) WHERE json_extract(body,'$.message.from')=?1",
                "UPDATE peer_inbox SET body=json_set(body,'$.from',?2) WHERE consumed=0 AND json_extract(body,'$.from')=?1",
                "UPDATE OR IGNORE watches SET subscriber=?2 WHERE subscriber=?1",
                "UPDATE OR IGNORE watches SET target=?2 WHERE scope='thread' AND target=?1",
                "UPDATE OR IGNORE watch_sent SET subscriber=?2 WHERE subscriber=?1",
                "UPDATE OR IGNORE watch_sent SET target=?2 WHERE scope='thread' AND target=?1",
            ] {
                store.conn.execute(sql, params![from, to])?;
            }
            for sql in [
                "DELETE FROM watches WHERE subscriber=?1 OR (scope='thread' AND target=?1)",
                "DELETE FROM watch_sent WHERE subscriber=?1 OR (scope='thread' AND target=?1)",
            ] {
                store.conn.execute(sql, [from])?;
            }
            Ok(())
        })?;
        Ok(changed)
    }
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
    if let Some(first) = input["after"].as_str() {
        // The thread it shares the folder with lays it out.
        let folder = field("cwd")?;
        let deadline = tokio::time::Instant::now() + CLONE_LIMIT;
        while Path::new(first).exists() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        return inspect_workspace_in_mode(&Machine, &Operation::new(), folder, check).await;
    }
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
