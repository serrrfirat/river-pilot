//! Protected threads: on a computer that turns this on (`sandbox.toml`),
//! every thread's commands, file tools and Git run where none of its
//! sign-ins and keys can be reached, and use GitHub through a proxy that
//! holds the token (`docs/sandbox.md`).
//!
//! `river_pilot_harness::sandbox` is the box; `proxy` is the way out of it, by
//! the `rules`; `host` decides what each thread gets. A box that cannot start
//! stops the tool: nothing here ever runs one without it.

#[cfg(unix)]
mod host;
#[cfg(unix)]
mod proxy;
#[cfg_attr(not(unix), allow(dead_code, reason = "the proxy is Unix only"))]
mod rules;
pub mod settings;
#[cfg(all(test, target_os = "linux"))]
#[path = "sandbox_tests.rs"]
mod tests;

use std::path::Path;

use serde::Deserialize;
use serde_json::Value;

#[cfg(unix)]
pub use host::{Host, of, start};
#[cfg(not(unix))]
pub use nowhere::start;

use crate::app::Core;

/// What makes thread `id`'s sandboxes; `None` where threads aren't protected.
pub(crate) fn for_thread(core: &Core, id: &str) -> Option<river_pilot_harness::ops::SandboxFor> {
    #[cfg(unix)]
    {
        let (host, id) = (of(&core.state.root)?, id.to_owned());
        Some(std::sync::Arc::new(move |cwd: &Path| host.spec(&id, cwd)))
    }
    #[cfg(not(unix))]
    {
        let _ = id;
        nowhere::on(core).then(|| -> river_pilot_harness::ops::SandboxFor {
            std::sync::Arc::new(|_: &Path| anyhow::bail!("{}", nowhere::WHY))
        })
    }
}

/// What a protected thread's agent is told of its sandbox.
pub(crate) fn note(core: &Core) -> Option<&'static str> {
    #[cfg(unix)]
    let on = of(&core.state.root).is_some();
    #[cfg(not(unix))]
    let on = nowhere::on(core);
    on.then_some(river_pilot_harness::sandbox::GITHUB)
}

/// Why thread `id` may not call host tool `name` with `arguments`; `None`
/// when it may.
pub(crate) async fn refuses(
    core: &Core,
    id: &str,
    name: &str,
    arguments: &Value,
) -> anyhow::Result<Option<&'static str>> {
    #[cfg(unix)]
    if let Some(host) = of(&core.state.root) {
        let cwd = core.state.store.lock().thread(id)?.cwd;
        let (name, arguments) = (name.to_owned(), arguments.clone());
        return Ok(tokio::task::spawn_blocking(move || {
            let cwd = std::path::PathBuf::from(crate::machine::expand_home(&cwd));
            host.refusal(&cwd, &name, &arguments)
        })
        .await?);
    }
    let _ = (core, id, name, arguments);
    Ok(None)
}

/// Removes what a deleted thread `id` kept in its sandbox.
pub(crate) fn forget(core: &Core, id: &str) -> anyhow::Result<()> {
    #[cfg(unix)]
    if let Some(host) = of(&core.state.root) {
        return host.forget(id);
    }
    let _ = (core, id);
    Ok(())
}

/// Whether threads here are protected, how, and what this computer's GitHub
/// token is to them (`settings::Status`).
fn status(core: &Core) -> settings::Status {
    #[cfg(unix)]
    if let Some(host) = of(&core.state.root) {
        return host.status();
    }
    let _ = core;
    settings::Status::default()
}

/// Keeps `token` as the one protected threads use GitHub with, once GitHub
/// took it for every repository they may use.
async fn keep_token(core: &Core, token: &str) -> anyhow::Result<()> {
    #[cfg(unix)]
    if let Some(host) = of(&core.state.root) {
        return host.keep_token(token).await;
    }
    let _ = (core, token);
    anyhow::bail!(
        "Threads on {} aren't protected, so it keeps no GitHub token for them",
        crate::remote_control::computer_name()
    )
}

/// Where no thread can be protected, one asked to be doesn't run.
#[cfg(not(unix))]
mod nowhere {
    use std::sync::atomic::{AtomicBool, Ordering};

    static ON: AtomicBool = AtomicBool::new(false);
    pub(super) const WHY: &str = "Threads can only be protected on Linux; turn sandbox.toml off";

    pub(super) fn on(_: &super::Core) -> bool {
        ON.load(Ordering::Relaxed)
    }

    pub async fn start(_: &super::Core, settings: &std::path::Path) -> anyhow::Result<()> {
        let read = super::Settings::read(&settings.join(super::SETTINGS_FILE));
        ON.store(
            !matches!(&read, Ok(settings) if !settings.as_ref().is_some_and(|s| s.enabled)),
            Ordering::Relaxed,
        );
        Ok(())
    }
}

/// Where threads are protected, by the settings in the folder `settings`,
/// keeps this process's own rights from all it starts
/// (`river_pilot_harness::sandbox::give_up_rights`). Call it before any
/// thread of the process starts.
pub fn give_up_rights(settings: &Path) {
    #[cfg(target_os = "linux")]
    if settings.join(SETTINGS_FILE).exists() {
        // Where Linux won't, no sandbox starts, and that says so.
        let _ = river_pilot_harness::sandbox::give_up_rights();
    }
    #[cfg(not(target_os = "linux"))]
    let _ = settings;
}

/// The file, beside `config.toml`, that turns protected threads on.
pub const SETTINGS_FILE: &str = "sandbox.toml";
/// The file beside it with the GitHub token, on one line.
pub const TOKEN_FILE: &str = "github-token";

/// `sandbox.toml`. One that does not read is one that is on and allows nothing.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(default, deny_unknown_fields, rename_all = "snake_case")]
pub struct Settings {
    pub enabled: bool,
    /// The repositories threads may use this computer's GitHub token for, as
    /// `owner/name`: each thread for the one its folder is a checkout of.
    pub repositories: Vec<String>,
    /// Whether they may push to a repository's main branch too.
    pub push_to_default_branch: bool,
    /// Sites commands may reach beside GitHub and the package registries, as
    /// `example.com` or `*.example.com`.
    pub sites: Vec<String>,
}

impl Settings {
    /// `None` when the file is not there.
    pub fn read(path: &Path) -> anyhow::Result<Option<Self>> {
        match fs_err::read_to_string(path) {
            Ok(text) => Ok(Some(toml::from_str(&text)?)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }
}

/// Why a protected thread may not call host tool `name` with `arguments`:
/// one that reads a file for it, or starts work, outside its sandbox.
/// `same` says whether a folder is in the thread's own repository.
#[cfg(unix)]
fn refusal(name: &str, arguments: &Value, same: impl Fn(&str) -> bool) -> Option<&'static str> {
    let given = |key: &str| {
        arguments[key]
            .as_str()
            .is_some_and(|value| !value.trim().is_empty())
    };
    let elsewhere = |key: &str| {
        arguments[key]
            .as_str()
            .is_some_and(|folder| !folder.trim().is_empty() && !same(folder))
    };
    match name {
        "simulator" => Some("Simulators run outside this thread's protection"),
        "share_artifact" if arguments["op"] == "publish" => {
            Some("Files can't be published from a protected thread")
        }
        // The daemon would read the page and what it links, by names the thread
        // can move while it does.
        "create_brief" | "update_brief" if given("path") => {
            Some("A protected thread can't publish a page from a file. Pass its text instead")
        }
        "set_thread_instructions" if given("file") => {
            Some("A protected thread's instructions can't follow a file. Save them as text")
        }
        "daily" if given("path") => {
            Some("A file can't be attached from a protected thread. Pass its content instead")
        }
        "warp" if arguments["op"] == "spawn" && given("host") => Some(
            "A protected thread can't start threads on another computer. Ask for it with notify_user",
        ),
        "warp" if arguments["op"] == "move" && given("host") => Some(
            "A protected thread can't move threads to another computer. The user can, from the app",
        ),
        "warp" if arguments["op"] == "spawn" && elsewhere("cwd") => Some(
            "A protected thread starts threads in its own repository only. Leave cwd out, or ask with notify_user",
        ),
        "switch_workspace" if elsewhere("cwd") => Some(
            "A protected thread stays in its own repository. The user can move it to another folder from the app",
        ),
        _ => None,
    }
}
