//! Settings › Computers for protected threads: how a computer protects its
//! threads, and the GitHub token they use, read and saved from this
//! computer's window or from one that links to it, so a server gets its token
//! without a login on it (`link::HOST_PROTECTION`). Who may is
//! `host_providers::may_manage`, as for a provider's key; what it answers
//! never holds the token.

use anyhow::{Context as _, Result, ensure};
use serde::Serialize;
use serde_json::Value;
use tracing::info;

use crate::{action::Actor, app::Core, host_providers, link};

/// The backend methods, each open to a computer that links to this one.
pub const METHODS: &[&str] = &["host_protection", "host_protection_token"];

/// The GitHub token, as windows see it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Token {
    #[default]
    Missing,
    Saved,
    /// GitHub no longer takes it.
    Refused,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// Whether threads here are protected.
    pub on: bool,
    /// No sandbox starts, so no command runs. **Needs you** says why there.
    pub stuck: bool,
    /// The repositories they may push to, as `owner/name`.
    pub repositories: Vec<String>,
    pub push_to_default_branch: bool,
    pub token: Token,
}

pub async fn backend(core: &Core, actor: &Actor, method: &str, params: Value) -> Result<Value> {
    if let Some(host) = host_providers::elsewhere(core, &params) {
        ensure!(
            *actor == Actor::User,
            "Only this computer's user may change another computer's settings"
        );
        return crate::peers::backend(core, &host, link::HOST_PROTECTION, method, params).await;
    }
    host_providers::may_manage(core, actor)?;
    if method == "host_protection_token" {
        save(core, &params)
            .await
            .map_err(|error| host_providers::told(error, &params))?;
        if let Actor::Peer(host) = actor {
            info!(peer = %host, "a linked computer saved this host's GitHub token");
        }
    }
    Ok(serde_json::to_value(super::status(core))?)
}

async fn save(core: &Core, params: &Value) -> Result<()> {
    let token = params["token"]
        .as_str()
        .context("There is no token")?
        .trim();
    ensure!(
        !token.is_empty()
            && token.len() <= 1024
            && token.bytes().all(|letter| letter.is_ascii_graphic()),
        "That isn't a GitHub token"
    );
    super::keep_token(core, token).await
}
