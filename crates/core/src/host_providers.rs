//! Settings › Providers for another of the user's computers: the providers a
//! linked host keeps in its own `config.toml`, read and saved from this
//! computer's window over the link, so a key reaches a server without an
//! ssh session to edit its config by hand (`link::HOST_PROVIDERS`).
//!
//! The window asks its own daemon with `host` naming the linked host; that
//! daemon passes the call on, and the host answers it as `Actor::Peer`. A
//! host takes it only from a computer that opened the link to it: one that
//! could sign in to it over ssh (or holds the native Iroh grant a verified
//! ssh session gave it), and so could already edit its config as its user.
//! A host never takes it from a computer it dialed itself, and a shared
//! daemon takes it from nobody linked to it. What it answers is the list as
//! windows see it, a stored key only as `token`, never the key.

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use tracing::{info, warn};

use crate::{action::Actor, app::Core, link};

/// The backend methods: reading and saving a host's providers.
pub const METHODS: &[&str] = &["host_providers", "host_providers_save"];

/// The methods a linked computer may call here, past the general gate,
/// each then held to `may_manage`.
pub const PEER_METHODS: &[&str] = &["host_providers", "host_providers_save", "check_provider"];

/// The linked host a call names in `host`, unless that is none or this
/// daemon, whose own providers it means then.
pub(crate) fn elsewhere(core: &Core, params: &Value) -> Option<String> {
    params["host"]
        .as_str()
        .filter(|host| !host.is_empty() && *host != core.state.host)
        .map(str::to_owned)
}

/// Whether `actor` may read, check and change this daemon's providers: its
/// own user, or a personal computer that opened its link to this one.
pub(crate) fn may_manage(core: &Core, actor: &Actor) -> Result<()> {
    let own = crate::remote_control::computer_name();
    match actor {
        Actor::User => Ok(()),
        Actor::Peer(host) => {
            ensure!(
                !core.state.config.lock().shared_daemon.enabled,
                "{own} is a shared computer: its providers are set on it, not from a linked one"
            );
            let peer = core
                .state
                .peers
                .get(host)
                .with_context(|| {
                    format!(
                        "Only this computer's user, or a computer that links to it, may change its providers; {host} is not linked to {own}"
                    )
                })?;
            ensure!(
                !peer.is_shared(),
                "{own} takes no provider settings from a shared computer"
            );
            ensure!(
                peer.session.opened_by_peer(),
                "{own} takes provider settings only from a computer that links to it; {own} links to {} itself",
                peer.name
            );
            Ok(())
        }
        _ => bail!("Only this computer's user may change its providers"),
    }
}

/// Answers `host_providers` and `host_providers_save`, here or, for a call
/// whose `host` names another, on that host.
pub async fn backend(core: &Core, actor: &Actor, method: &str, params: Value) -> Result<Value> {
    if let Some(host) = elsewhere(core, &params) {
        ensure!(
            *actor == Actor::User,
            "Only this computer's user may change another computer's providers"
        );
        return crate::peers::backend(core, &host, link::HOST_PROVIDERS, method, params).await;
    }
    may_manage(core, actor)?;
    answer(core, actor, method, &params)
        .await
        .map_err(|error| told(error, &params))
}

/// `backend` on the computer the call is for, once `may_manage` allows it.
async fn answer(core: &Core, actor: &Actor, method: &str, params: &Value) -> Result<Value> {
    if method == "host_providers_save" {
        let providers = params
            .get("providers")
            .filter(|providers| providers.is_array())
            .context("host_providers_save names its providers")?
            .clone();
        let count = providers.as_array().map_or(0, Vec::len);
        crate::config::patch(core, json!({ "providers": providers })).await?;
        if let Actor::Peer(host) = actor {
            info!(peer = %host, providers = count, "a linked computer saved this host's providers");
        }
    }
    listing(core)
}

/// `error` as the form that sent `params` shows it. `errors::refusal` masks
/// a file error, with words that send the user to a log on a computer they
/// are not at: here it keeps the path and the system's own reason (a
/// settings folder this daemon may not write, a full disk). Any other error
/// is told as it was. No key sent in `params` is in what it answers,
/// whatever the error quoted.
pub(crate) fn told(error: anyhow::Error, params: &Value) -> anyhow::Error {
    let text = format!("{error:#}");
    let masked = error.chain().any(|cause| cause.is::<std::io::Error>())
        && !error
            .chain()
            .any(|cause| cause.is::<rusqlite::Error>() || cause.is::<serde_json::Error>());
    let keys = secrets(params);
    if !masked && !keys.iter().any(|key| text.contains(key)) {
        return error;
    }
    let text = keys
        .iter()
        .fold(crate::credentials::scrub(&text), |text, key| {
            text.replace(key, "[key]")
        });
    warn!(error = %text, "a linked computer's settings call failed");
    anyhow::anyhow!(text)
}

/// Every key and secret among `params`' fields, longest first, so one that
/// holds another goes whole.
fn secrets(params: &Value) -> Vec<String> {
    fn walk(value: &Value, found: &mut Vec<String>) {
        match value {
            Value::Object(fields) => {
                for (name, value) in fields {
                    let key = match (name.as_str(), value.as_str()) {
                        // `env:NAME` and the other handles hold no secret.
                        ("credential", Some(text)) => text.strip_prefix("token:"),
                        ("token" | "clientSecret", Some(text)) => Some(text),
                        _ => {
                            walk(value, found);
                            None
                        }
                    };
                    if let Some(key) = key.map(str::trim).filter(|key| !key.is_empty()) {
                        found.push(key.to_owned());
                    }
                }
            }
            Value::Array(items) => items.iter().for_each(|item| walk(item, found)),
            _ => {}
        }
    }
    let mut found = Vec::new();
    walk(params, &mut found);
    found.sort_by_key(|key| std::cmp::Reverse(key.len()));
    found
}

/// This daemon's providers as windows see them, and the name it goes by.
fn listing(core: &Core) -> Result<Value> {
    let config = core.state.config.lock().for_clients()?;
    Ok(json!({
        "providers": config["providers"],
        "computer": crate::remote_control::computer_name(),
    }))
}

/// Sends module backend call `method` (`ExtensionModule::peer_backend_methods`)
/// on to linked host `host`. A sign-in in the browser comes back with
/// `relay`: the browser opens here, and its redirect to the host's loopback
/// port is caught here and passed on (`relay`).
pub async fn forward_module(
    core: &Core,
    host: &str,
    method: &str,
    mut params: Value,
) -> Result<Value> {
    // Whatever is asked of one thing next ends the sign-in waiting for it here.
    if let Some(id) = params["id"].as_str() {
        relay::end(host, id);
    }
    if let Some(params) = params.as_object_mut() {
        params.insert("relay".to_owned(), json!(true));
    }
    let mut answer =
        crate::peers::backend(core, host, link::HOST_CONNECTORS, method, params).await?;
    let Some(relay) = answer
        .as_object_mut()
        .and_then(|answer| answer.remove("relay"))
    else {
        return Ok(answer);
    };
    let page = relay["url"].as_str().context("The sign-in names no page")?;
    let finish = relay["finish"]
        .as_str()
        .context("The sign-in names no way back")?;
    let id = relay["id"]
        .as_str()
        .context("The sign-in names nothing to sign in")?;
    if let Err(error) = relay::start(core, host, page, finish, id) {
        // The host waits for a redirect that cannot come: end it there.
        let _ = crate::peers::backend(
            core,
            host,
            link::HOST_CONNECTORS,
            finish,
            json!({ "id": id, "error": "relay_unavailable" }),
        )
        .await;
        return Err(error);
    }
    if core.platform.open_url(page).is_err() {
        tracing::debug!("could not open the browser for a linked host's sign-in");
    }
    Ok(answer)
}

/// A browser sign-in for a linked host: the authorization server sends the
/// browser back to `http://127.0.0.1:<port>/auth/callback` on the computer
/// the browser runs on, this one, while the host listens on that port on its
/// own loopback. This listens on the same port here, takes the redirect
/// once its `state` matches, and passes its code to the host, which hands
/// it to its own listener (`crate::loopback::deliver`). Only the code, the
/// state and the issuer cross the link; the token exchange, with the PKCE
/// verifier only the host holds, happens there.
mod relay {
    use std::{collections::HashMap, sync::LazyLock};

    use anyhow::{Context, Result};
    use parking_lot::Mutex;
    use reqwest::Url;
    use serde_json::json;
    use tokio::task::AbortHandle;

    use crate::{app::Core, link, loopback};

    /// How long a relayed sign-in waits for the browser.
    const WAIT: std::time::Duration = std::time::Duration::from_secs(10 * 60);

    /// The relay running for each host and connector; a new sign-in ends
    /// the one before it.
    static RUNNING: LazyLock<Mutex<HashMap<(String, String), AbortHandle>>> =
        LazyLock::new(Default::default);

    /// Stops waiting for `id`'s redirect for `host`, if anything does.
    pub(super) fn end(host: &str, id: &str) {
        if let Some(before) = RUNNING.lock().remove(&(host.to_owned(), id.to_owned())) {
            before.abort();
        }
    }

    pub(super) fn start(core: &Core, host: &str, page: &str, finish: &str, id: &str) -> Result<()> {
        let url = Url::parse(page).context("The sign-in page is not an address")?;
        let value = |name: &str| {
            url.query_pairs()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.into_owned())
        };
        let state = value("state").context("The sign-in page names no state")?;
        let redirect = value("redirect_uri").context("The sign-in page names no redirect")?;
        let redirect = Url::parse(&redirect).context("The sign-in's redirect is not an address")?;
        anyhow::ensure!(
            redirect.host_str() == Some("127.0.0.1") && redirect.path() == loopback::CALLBACK,
            "The sign-in does not come back to a loopback port"
        );
        // The page is the host's to name: only a web page opens from it.
        anyhow::ensure!(
            matches!(url.scheme(), "https" | "http"),
            "The sign-in page is not a web address"
        );
        let port = redirect
            .port()
            .context("The sign-in's redirect names no port")?;
        let what = "sign-in for another computer";
        let key = (host.to_owned(), id.to_owned());
        end(host, id);
        let listener = loopback::listener(port, what)?;
        let core = core.clone();
        let (host, finish, id) = (host.to_owned(), finish.to_owned(), id.to_owned());
        let task_key = key.clone();
        let task = tokio::spawn(async move {
            let caught =
                tokio::time::timeout(WAIT, loopback::receive_callback(listener, &state, what))
                    .await;
            let params = match caught {
                Err(_) => None,
                Ok(Ok(callback)) => Some(json!({
                    "id": id,
                    "state": state,
                    "code": callback.code,
                    "iss": callback.iss,
                })),
                Ok(Err(_)) => Some(json!({ "id": id, "state": state, "error": "access_denied" })),
            };
            if let Some(params) = params
                && let Err(error) =
                    crate::peers::backend(&core, &host, link::HOST_CONNECTORS, &finish, params)
                        .await
            {
                tracing::debug!(error = %format!("{error:#}"), "passing a sign-in on to a linked host failed");
            }
            let mut running = RUNNING.lock();
            if running
                .get(&task_key)
                .is_some_and(|handle| handle.id() == tokio::task::id())
            {
                running.remove(&task_key);
            }
        });
        RUNNING.lock().insert(key, task.abort_handle());
        Ok(())
    }
}
