//! What a cloud machine needs from the engine: a computer River Pilot started
//! at a provider the user chose (`crates/machines`), linked as any other host
//! is, but over Iroh alone. The machine lets this computer's daemon in by its
//! endpoint, so it needs no SSH server, no open port and no key of the user's.

use std::time::Duration;

use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

use crate::{
    app::Core,
    session::{Replay, Request},
};

/// How long this computer's own endpoint may take to come up.
const ENDPOINT_WAIT: Duration = Duration::from_secs(20);

/// A machine's endpoint, as `river-pilot-daemon hosts allow --json` reports it
/// there.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Endpoint {
    pub id: String,
    pub relays: Vec<String>,
    pub addrs: Vec<String>,
}

impl Endpoint {
    /// Reads the answer of `hosts allow --json`.
    pub fn parse(answer: &Value) -> Result<Self> {
        let endpoint = &answer["endpoint"];
        let id = endpoint["id"]
            .as_str()
            .context("River Pilot on the machine has no network address yet")?;
        ensure!(
            answer["linked"] == true,
            "River Pilot on the machine did not let this computer in"
        );
        let list = |key: &str| endpoint[key].as_array().into_iter().flatten();
        let mut relays: Vec<String> = endpoint["homeRelay"]
            .as_str()
            .into_iter()
            .chain(list("relays").filter_map(|relay| relay["url"].as_str()))
            .map(str::to_owned)
            .collect();
        let mut seen = std::collections::HashSet::new();
        relays.retain(|relay| seen.insert(relay.clone()));
        Ok(Self {
            id: crate::iroh_hosts::parse_endpoint_id(id)?.to_string(),
            relays,
            addrs: list("addrs")
                .filter_map(|addr| addr.as_str().map(str::to_owned))
                .collect(),
        })
    }
}

/// The endpoint this computer's daemon links from, brought up if it is not.
pub async fn own_endpoint(core: &Core) -> Result<String> {
    ensure!(
        !core.state.config.lock().shared_daemon.enabled,
        "This daemon is in shared mode; outbound host links are disabled."
    );
    let _lease = crate::phone_endpoint::acquire_probe_lease(core);
    crate::phone_endpoint::wait_for_ready(ENDPOINT_WAIT)
        .await?
        .id
        .context("This computer has no network address yet")
}

/// Links `name` at `endpoint`, over Iroh only.
pub async fn link(core: &Core, name: &str, endpoint: &Endpoint) -> Result<()> {
    route(core, name, endpoint).await?;
    let user = crate::action::Actor::User;
    crate::session::backend(core, &user, "add_host", json!({"name": name})).await?;
    Ok(())
}

/// Says where `name` is now, and dials it there when it is linked: a machine
/// that slept may come back at another address.
pub async fn route(core: &Core, name: &str, endpoint: &Endpoint) -> Result<()> {
    let user = crate::action::Actor::User;
    let route = json!({
        "host": name,
        "endpoint": endpoint.id,
        "relays": endpoint.relays,
        "addrs": endpoint.addrs,
        "fallbackSsh": false,
    });
    crate::session::backend(core, &user, "host_iroh_enable", route).await?;
    Ok(())
}

/// Forgets the link to `name`. The threads it had stay in this computer's list
/// as any removed host's do.
pub async fn unlink(core: &Core, name: &str) -> Result<()> {
    let user = crate::action::Actor::User;
    crate::session::backend(core, &user, "remove_host", json!({"host": name})).await?;
    Ok(())
}

/// Dials `name` again now rather than when its next attempt is due.
pub fn redial(core: &Core, name: &str) -> Result<()> {
    crate::peers::reconnect_host(core, name).map(|_| ())
}

/// Whether the daemon with host id `host` answers over its link now.
pub fn connected(core: &Core, host: &str) -> bool {
    core.state
        .peers
        .get(host)
        .is_some_and(|peer| peer.session.connected())
}

/// Makes `host` what "Run in cloud" means; an empty one unsets it.
pub async fn set_cloud(core: &Core, host: &str) -> Result<()> {
    crate::config::patch(core, json!({"cloud": {"host": host}})).await?;
    Ok(())
}

/// The secret store's account for the key of cloud provider `provider`.
pub fn key_account(provider: &str) -> String {
    crate::api_keys::cloud_account_for(&crate::config::file(), provider)
}

/// How many threads run on `host`, as this computer last saw them, and how
/// many of those are at work. Threads the user retired are not counted.
pub fn threads_on(core: &Core, host: &str) -> Result<(usize, usize)> {
    let store = core.state.reader.lock();
    let ids: Vec<String> = store
        .replicas
        .lock()
        .iter()
        .filter(|(_, owner)| owner.as_str() == host)
        .map(|(id, _)| id.clone())
        .collect();
    let (mut open, mut working) = (0, 0);
    for id in ids {
        let thread = store.thread(&id)?;
        if thread.placement == crate::model::Placement::Retired {
            continue;
        }
        open += 1;
        working += usize::from(thread.status.busy());
    }
    Ok((open, working))
}

/// Operations that only look, though they are not declared safe to repeat: a
/// window asks for them by itself, and none is worth waking a machine for.
const READS: &[&str] = &[
    "board",
    "discover_prs",
    "import_candidates",
    "pr_check_log",
    "pr_status",
    "project_root",
    "refresh_prs",
    "revisions",
    "sent_artifact_comments",
    "worktree_defaults",
    "worktrees",
];

/// Whether `request` starts or changes something on the computer it goes to,
/// so a sleeping machine has to wake for it. Reads, and marks the window makes
/// on its own as the user looks around, never wake one: each wake is paid for.
pub(crate) fn acts(request: &Request) -> bool {
    use crate::action::Action;
    match request {
        Request::Command { run, .. } => acts(run),
        Request::Act { action } => !matches!(
            action,
            // Nothing works on a machine that sleeps, so there is nothing to
            // stop there either.
            Action::StopAll { .. }
                | Action::ResumeAll
                | Action::SetConfig { .. }
                | Action::SetUsage { .. }
                | Action::SelectThread { .. }
                | Action::SetUnread { .. }
                | Action::SaveDraft { .. }
                | Action::SetView { .. }
                | Action::DismissAlert { .. }
                | Action::DismissError { .. }
                | Action::ReportError { .. }
                | Action::DismissNotice { .. }
        ),
        Request::Workflow { operation, .. } => {
            operation == "answer_question"
                || !(READS.contains(&operation.as_str())
                    || crate::workflow::builtin_replay(operation) == Some(Replay::Safe))
        }
        Request::Warp { .. }
        | Request::PeerAnswer { .. }
        | Request::ImportThread { .. }
        | Request::HandoffOffer { .. } => true,
        _ => false,
    }
}
