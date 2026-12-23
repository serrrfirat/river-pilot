//! The connectors one River Pilot store has: what each is, how it signs in,
//! its tokens, and what is known of it now. Kept in `connectors.json` beside
//! the store, readable only by this user; the window never sees a token.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, anyhow, bail, ensure};
use parking_lot::Mutex;
use reqwest::Url;
use river_pilot_core::app::Core;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::oneshot;

use crate::catalog::{self, Auth};
use crate::mcp::{self, Failure};
use crate::oauth::{self, Client, Grant, TokenError, Tokens};

/// The backend methods Settings → Connectors and links' cards call.
pub const METHODS: &[&str] = &[
    "connectors",
    "connector_add",
    "connector_update",
    "connector_remove",
    "connector_sign_in",
    "connector_cancel",
    "connector_sign_out",
    "connector_reconnect",
    // A sign-in's redirect, caught on the computer whose browser it ran in.
    "connector_sign_in_callback",
    // What a link in a chat leads to, for its card.
    "link_preview",
];

/// The methods a computer that links to this one may call to set its
/// connectors up from its own Settings: all of them.
pub const PEER_METHODS: &[&str] = METHODS;

/// The event that tells windows to read `connectors` again.
pub const EVENT: &str = "river-pilot-connectors";

/// How long a browser sign-in may take.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// How long before its expiry a token is renewed.
const RENEW_EARLY: u64 = 60;

const FILE: &str = "connectors.json";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Saved {
    id: String,
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    preset: Option<String>,
    url: String,
    auth: Auth,
    #[serde(default = "yes")]
    enabled: bool,
    /// A client the user registered with the server themselves, for a
    /// server that does not let apps register.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client: Option<Client>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    grant: Option<Grant>,
    /// The OAuth tokens, or the pasted token (`Auth::Token`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tokens: Option<Tokens>,
}

fn yes() -> bool {
    true
}

#[derive(Default, Serialize, Deserialize)]
struct Stored {
    #[serde(default)]
    connectors: Vec<Saved>,
}

/// Where a connector is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    /// Turned off in Settings.
    Off,
    /// Needs a browser sign-in (again).
    SignedOut,
    SigningIn,
    Connecting,
    Connected,
    Failed,
}

/// One tool a connector offers.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolInfo {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub description: String,
    /// The server says it changes nothing (`readOnlyHint`).
    pub read_only: bool,
    #[serde(skip)]
    pub schema: Value,
}

struct Live {
    /// `None` until first checked.
    phase: Option<Phase>,
    error: Option<String>,
    tools: Vec<ToolInfo>,
    connection: Arc<mcp::Connection>,
    cancel: Option<oneshot::Sender<()>>,
    sign_in_url: Option<String>,
    /// Bumped by every connect, sign-in or change, so a stale result is
    /// dropped.
    generation: u64,
    renewing: Arc<tokio::sync::Mutex<()>>,
}

struct Inner {
    stored: Stored,
    live: HashMap<String, Live>,
}

pub struct Registry {
    core: Core,
    path: PathBuf,
    http: reqwest::Client,
    inner: Mutex<Inner>,
    saving: Mutex<()>,
    /// The server that brings connectors to Claude Code threads, once one
    /// asked for it.
    bridge: tokio::sync::OnceCell<Arc<crate::bridge::Bridge>>,
}

/// The connector that reads a link.
#[derive(Clone, Debug)]
pub struct Linked {
    pub id: String,
    pub name: String,
    pub preset: Option<String>,
}

/// A connector's call failed because it needs the user to sign in.
#[derive(Debug)]
pub struct NeedsSignIn(pub String);

impl std::fmt::Display for NeedsSignIn {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{} needs the user to sign in again in Settings → Connectors. Ask them to, or carry on without it.",
            self.0
        )
    }
}

impl std::error::Error for NeedsSignIn {}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

fn http() -> reqwest::Client {
    rustls_provider::http_client()
        .connect_timeout(Duration::from_secs(15))
        .build()
        .unwrap_or_default()
}

fn sign_in_title(name: &str) -> String {
    format!("Sign in to {name} again")
}

impl Registry {
    /// The registry of `core`'s store.
    pub fn of(core: &Core) -> Arc<Registry> {
        static ALL: Mutex<Vec<(PathBuf, Arc<Registry>)>> = Mutex::new(Vec::new());
        let root = core.state.root.clone();
        let mut all = ALL.lock();
        if let Some((_, registry)) = all.iter().find(|(path, _)| *path == root) {
            return registry.clone();
        }
        let registry = Arc::new(Registry::open(core.clone(), &root));
        all.push((root, registry.clone()));
        registry
    }

    fn open(core: Core, root: &Path) -> Registry {
        let path = root.join(FILE);
        let stored = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
                tracing::warn!(error = %error, "connectors.json does not read; starting with none");
                Stored::default()
            }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Stored::default(),
            Err(error) => {
                tracing::warn!(error = %error, "could not read connectors.json");
                Stored::default()
            }
        };
        let http = http();
        let live = stored
            .connectors
            .iter()
            .filter_map(|saved| Some((saved.id.clone(), live(&saved.url, &http)?)))
            .collect();
        Registry {
            core,
            path,
            http,
            inner: Mutex::new(Inner { stored, live }),
            saving: Mutex::new(()),
            bridge: tokio::sync::OnceCell::new(),
        }
    }

    /// Whether any connector is turned on.
    pub fn any_enabled(&self) -> bool {
        self.inner
            .lock()
            .stored
            .connectors
            .iter()
            .any(|saved| saved.enabled)
    }

    /// The server that brings connectors to Claude Code threads, started
    /// the first time one asks.
    pub async fn bridge(&self) -> Result<Arc<crate::bridge::Bridge>> {
        self.bridge
            .get_or_try_init(|| crate::bridge::start(self.core.clone()))
            .await
            .cloned()
    }

    fn save(&self) -> Result<()> {
        let _saving = self.saving.lock();
        let bytes = serde_json::to_vec_pretty(&self.inner.lock().stored)?;
        write_private(&self.path, &bytes)
    }

    fn changed(&self) {
        let _ = self.core.emit(EVENT, Value::Null);
    }

    fn saved(&self, id: &str) -> Result<Saved> {
        self.inner
            .lock()
            .stored
            .connectors
            .iter()
            .find(|saved| saved.id == id)
            .cloned()
            .with_context(|| format!("There is no connector {id}"))
    }

    /// Every connector as Settings shows it.
    pub fn status(self: &Arc<Self>) -> Value {
        self.check_unchecked();
        let inner = self.inner.lock();
        let connectors: Vec<Value> = inner
            .stored
            .connectors
            .iter()
            .map(|saved| status_of(saved, inner.live.get(&saved.id)))
            .collect();
        json!({"connectors": connectors, "presets": catalog::PRESETS})
    }

    /// Starts checking each enabled connector not yet checked.
    fn check_unchecked(self: &Arc<Self>) {
        let unchecked: Vec<String> = {
            let inner = self.inner.lock();
            inner
                .stored
                .connectors
                .iter()
                .filter(|saved| saved.enabled)
                .filter(|saved| {
                    inner
                        .live
                        .get(&saved.id)
                        .is_some_and(|live| live.phase.is_none())
                })
                .map(|saved| saved.id.clone())
                .collect()
        };
        for id in unchecked {
            self.spawn_connect(&id);
        }
    }

    fn spawn_connect(self: &Arc<Self>, id: &str) {
        let generation = {
            let mut inner = self.inner.lock();
            let Some(live) = inner.live.get_mut(id) else {
                return;
            };
            live.generation += 1;
            live.phase = Some(Phase::Connecting);
            live.error = None;
            live.generation
        };
        let registry = self.clone();
        let id = id.to_owned();
        tokio::spawn(async move {
            registry.connect(&id, generation).await;
        });
    }

    /// Lists the connector's tools, and records where it is.
    async fn connect(self: &Arc<Self>, id: &str, generation: u64) {
        let Ok(saved) = self.saved(id) else {
            return;
        };
        if saved.auth == Auth::Oauth && saved.tokens.is_none() {
            self.settle(id, generation, Phase::SignedOut, None, None);
            return;
        }
        match self.list_tools(id).await {
            Ok(tools) => {
                river_pilot_core::errors::withdraw(&self.core, &sign_in_title(&saved.name));
                self.settle(id, generation, Phase::Connected, None, Some(tools));
            }
            Err(error) if error.downcast_ref::<NeedsSignIn>().is_some() => {
                let phase = if saved.auth == Auth::Oauth {
                    Phase::SignedOut
                } else {
                    Phase::Failed
                };
                let message = (saved.auth != Auth::Oauth)
                    .then(|| format!("{} did not accept the token", saved.name));
                self.settle(id, generation, phase, message, None);
            }
            Err(error) => {
                tracing::debug!(connector = id, error = %format!("{error:#}"), "connector did not connect");
                self.settle(
                    id,
                    generation,
                    Phase::Failed,
                    Some(format!("{error:#}")),
                    None,
                );
            }
        }
    }

    fn settle(
        &self,
        id: &str,
        generation: u64,
        phase: Phase,
        error: Option<String>,
        tools: Option<Vec<ToolInfo>>,
    ) {
        {
            let mut inner = self.inner.lock();
            let Some(live) = inner.live.get_mut(id) else {
                return;
            };
            if live.generation != generation {
                return;
            }
            live.phase = Some(phase);
            live.error = error;
            if let Some(tools) = tools {
                live.tools = tools;
            } else if phase != Phase::Connected {
                live.tools.clear();
            }
            if phase != Phase::SigningIn {
                live.sign_in_url = None;
                live.cancel = None;
            }
        }
        self.changed();
    }

    async fn list_tools(self: &Arc<Self>, id: &str) -> Result<Vec<ToolInfo>> {
        let mut tools = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..20 {
            let params = match &cursor {
                Some(cursor) => json!({"cursor": cursor}),
                None => json!({}),
            };
            let page = self.rpc(id, "tools/list", params).await?;
            for tool in page["tools"].as_array().into_iter().flatten() {
                let Some(name) = tool["name"].as_str() else {
                    continue;
                };
                tools.push(ToolInfo {
                    name: name.to_owned(),
                    title: tool["title"]
                        .as_str()
                        .or(tool["annotations"]["title"].as_str())
                        .map(str::to_owned),
                    description: tool["description"].as_str().unwrap_or_default().to_owned(),
                    read_only: tool["annotations"]["readOnlyHint"].as_bool() == Some(true),
                    schema: tool
                        .get("inputSchema")
                        .cloned()
                        .unwrap_or_else(|| json!({"type": "object"})),
                });
            }
            cursor = page["nextCursor"]
                .as_str()
                .filter(|next| !next.is_empty())
                .map(str::to_owned);
            if cursor.is_none() {
                break;
            }
        }
        Ok(tools)
    }

    /// Sends one request to a connector, renewing its token once when the
    /// server refuses the one it has.
    pub async fn rpc(self: &Arc<Self>, id: &str, method: &str, params: Value) -> Result<Value> {
        let mut renewed = false;
        loop {
            let (connection, token) = self.bearer(id, renewed).await?;
            match connection
                .request(token.as_deref(), method, params.clone())
                .await
            {
                Ok(value) => return Ok(value),
                Err(Failure::Unauthorized(_)) if !renewed && self.can_renew(id) => {
                    renewed = true;
                }
                Err(Failure::Unauthorized(_)) => {
                    let saved = self.saved(id)?;
                    if saved.auth == Auth::Oauth {
                        self.signed_out(id, true)?;
                    }
                    return Err(NeedsSignIn(saved.name).into());
                }
                Err(Failure::Other(error)) => return Err(error),
            }
        }
    }

    fn can_renew(&self, id: &str) -> bool {
        self.saved(id).is_ok_and(|saved| {
            saved.auth == Auth::Oauth
                && saved.grant.is_some()
                && saved
                    .tokens
                    .as_ref()
                    .is_some_and(|tokens| tokens.refresh_token.is_some())
        })
    }

    /// The connection and the token to send on it, renewed first when it is
    /// about to expire or `renew` asks.
    async fn bearer(
        self: &Arc<Self>,
        id: &str,
        renew: bool,
    ) -> Result<(Arc<mcp::Connection>, Option<String>)> {
        let (saved, connection, renewing) = {
            let inner = self.inner.lock();
            let saved = inner
                .stored
                .connectors
                .iter()
                .find(|saved| saved.id == id)
                .cloned()
                .with_context(|| format!("There is no connector {id}"))?;
            let live = inner
                .live
                .get(id)
                .context("The connector has no connection")?;
            (saved, live.connection.clone(), live.renewing.clone())
        };
        match saved.auth {
            Auth::None => return Ok((connection, None)),
            Auth::Token => {
                let token = saved.tokens.map(|tokens| tokens.access_token);
                ensure!(token.is_some(), NeedsSignIn(saved.name));
                return Ok((connection, token));
            }
            Auth::Oauth => {}
        }
        let tokens = saved
            .tokens
            .clone()
            .ok_or(NeedsSignIn(saved.name.clone()))?;
        let expiring = |tokens: &Tokens| {
            tokens
                .expires_at
                .is_some_and(|at| at <= now() + RENEW_EARLY)
        };
        if !renew && !expiring(&tokens) {
            return Ok((connection, Some(tokens.access_token)));
        }
        let _renewing = renewing.lock().await;
        // Another call may have renewed it meanwhile.
        let current = self.saved(id)?.tokens;
        if let Some(current) = &current
            && current.access_token != tokens.access_token
            && !expiring(current)
        {
            return Ok((connection, Some(current.access_token.clone())));
        }
        let (Some(grant), Some(refresh)) = (saved.grant.clone(), tokens.refresh_token.clone())
        else {
            if expiring(&tokens) && tokens.expires_at.is_some_and(|at| at <= now()) {
                self.signed_out(id, true)?;
                bail!(NeedsSignIn(saved.name));
            }
            return Ok((connection, Some(tokens.access_token)));
        };
        let form = [
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh.as_str()),
        ];
        match oauth::token(&self.http, &grant, &form, now()).await {
            Ok(mut fresh) => {
                if fresh.refresh_token.is_none() {
                    fresh.refresh_token = Some(refresh);
                }
                let access = fresh.access_token.clone();
                self.update(id, |saved| saved.tokens = Some(fresh))?;
                Ok((connection, Some(access)))
            }
            Err(TokenError::Refused(why)) => {
                tracing::debug!(connector = id, why, "connector refused a token renewal");
                self.signed_out(id, true)?;
                bail!(NeedsSignIn(saved.name))
            }
            Err(TokenError::Transient(error)) => {
                if tokens.expires_at.is_some_and(|at| at <= now()) {
                    return Err(
                        error.context(format!("Could not renew the {} sign-in", saved.name))
                    );
                }
                Ok((connection, Some(tokens.access_token)))
            }
        }
    }

    fn update(&self, id: &str, change: impl FnOnce(&mut Saved)) -> Result<()> {
        {
            let mut inner = self.inner.lock();
            let saved = inner
                .stored
                .connectors
                .iter_mut()
                .find(|saved| saved.id == id)
                .with_context(|| format!("There is no connector {id}"))?;
            change(saved);
        }
        self.save()
    }

    /// Drops a connector's tokens. `lost` when the server ended the sign-in
    /// rather than the user: then Needs you asks them to sign in again.
    fn signed_out(&self, id: &str, lost: bool) -> Result<()> {
        let name = self.saved(id)?.name;
        self.update(id, |saved| {
            saved.tokens = None;
            saved.grant = None;
        })?;
        let title = sign_in_title(&name);
        if lost {
            river_pilot_core::errors::needs_you(
                &self.core,
                &title,
                &format!(
                    "{name} ended River Pilot's sign-in. Open Settings → Connectors and sign in to {name} so agents can use it again."
                ),
            );
        } else {
            river_pilot_core::errors::withdraw(&self.core, &title);
        }
        {
            let mut inner = self.inner.lock();
            if let Some(live) = inner.live.get_mut(id) {
                live.generation += 1;
                live.phase = Some(Phase::SignedOut);
                live.tools.clear();
                live.error = None;
            }
        }
        self.changed();
        Ok(())
    }

    /// Enabled connectors, connecting any not yet connected (for at most
    /// `wait`), with their tools.
    pub async fn usable(
        self: &Arc<Self>,
        wait: Duration,
    ) -> Vec<(String, String, Phase, Vec<ToolInfo>)> {
        let pending: Vec<String> = {
            let inner = self.inner.lock();
            inner
                .stored
                .connectors
                .iter()
                .filter(|saved| saved.enabled)
                .filter(|saved| {
                    inner
                        .live
                        .get(&saved.id)
                        .is_some_and(|live| matches!(live.phase, None | Some(Phase::Failed)))
                })
                .map(|saved| saved.id.clone())
                .collect()
        };
        for id in &pending {
            self.spawn_connect(id);
        }
        if !pending.is_empty() {
            let deadline = tokio::time::Instant::now() + wait;
            while tokio::time::Instant::now() < deadline {
                let settled = {
                    let inner = self.inner.lock();
                    pending.iter().all(|id| {
                        inner
                            .live
                            .get(id)
                            .is_none_or(|live| live.phase != Some(Phase::Connecting))
                    })
                };
                if settled {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
        let inner = self.inner.lock();
        inner
            .stored
            .connectors
            .iter()
            .filter(|saved| saved.enabled)
            .map(|saved| {
                let live = inner.live.get(&saved.id);
                (
                    saved.id.clone(),
                    saved.name.clone(),
                    live.and_then(|live| live.phase)
                        .unwrap_or(Phase::Connecting),
                    live.map(|live| live.tools.clone()).unwrap_or_default(),
                )
            })
            .collect()
    }

    /// The enabled connector whose pages are on `host`: the preset known for
    /// it, or a server under the same domain, as `mcp.acme.com` is for
    /// `app.acme.com`.
    pub fn linked(&self, host: &str) -> Option<Linked> {
        let inner = self.inner.lock();
        let enabled = || inner.stored.connectors.iter().filter(|saved| saved.enabled);
        enabled()
            .find(|saved| {
                saved
                    .preset
                    .as_deref()
                    .is_some_and(|preset| crate::preview::serves(preset, host))
            })
            .or_else(|| enabled().find(|saved| same_domain(&saved.url, host)))
            .map(|saved| Linked {
                id: saved.id.clone(),
                name: saved.name.clone(),
                preset: saved.preset.clone(),
            })
    }

    /// The tools of connector `id`, connecting it first when it is not. A
    /// browser sign-in under way is left to finish.
    pub async fn tools_of(self: &Arc<Self>, id: &str) -> Result<Vec<ToolInfo>> {
        let generation = {
            let mut inner = self.inner.lock();
            let live = inner
                .live
                .get_mut(id)
                .context("The connector has no connection")?;
            match live.phase {
                Some(Phase::Connected) => return Ok(live.tools.clone()),
                Some(Phase::SigningIn | Phase::SignedOut) => {
                    drop(inner);
                    bail!(NeedsSignIn(self.saved(id)?.name));
                }
                _ => {}
            }
            live.generation += 1;
            live.generation
        };
        self.connect(id, generation).await;
        let (phase, error, tools) = {
            let inner = self.inner.lock();
            let live = inner
                .live
                .get(id)
                .context("The connector has no connection")?;
            (live.phase, live.error.clone(), live.tools.clone())
        };
        match phase {
            Some(Phase::Connected) => Ok(tools),
            Some(Phase::SignedOut) => bail!(NeedsSignIn(self.saved(id)?.name)),
            _ => bail!(
                "{}",
                error.unwrap_or_else(|| "It is not connected".to_owned())
            ),
        }
    }

    /// The id of the enabled connector `name` names, by id or name.
    pub fn find(&self, name: &str) -> Result<String> {
        let wanted = name.trim().to_lowercase();
        let inner = self.inner.lock();
        let found = inner
            .stored
            .connectors
            .iter()
            .find(|saved| saved.id == wanted || saved.name.to_lowercase() == wanted);
        match found {
            Some(saved) if saved.enabled => Ok(saved.id.clone()),
            Some(saved) => bail!("{} is turned off in Settings → Connectors", saved.name),
            None => {
                let names: Vec<&str> = inner
                    .stored
                    .connectors
                    .iter()
                    .filter(|saved| saved.enabled)
                    .map(|saved| saved.id.as_str())
                    .collect();
                if names.is_empty() {
                    bail!("No connectors are set up. The user adds them in Settings → Connectors.")
                }
                bail!(
                    "No connector is called {name}. Connectors: {}",
                    names.join(", ")
                )
            }
        }
    }

    /// The tool `tool` of connector `id`, listing its tools first when they
    /// are not known yet.
    pub async fn tool(self: &Arc<Self>, id: &str, tool: &str) -> Result<ToolInfo> {
        let known = {
            let inner = self.inner.lock();
            inner.live.get(id).and_then(|live| {
                (live.phase == Some(Phase::Connected))
                    .then(|| live.tools.iter().find(|t| t.name == tool).cloned())
            })
        };
        let found = match known {
            Some(found) => found,
            None => {
                let generation = {
                    let mut inner = self.inner.lock();
                    let live = inner
                        .live
                        .get_mut(id)
                        .context("The connector has no connection")?;
                    live.generation += 1;
                    live.generation
                };
                self.connect(id, generation).await;
                let inner = self.inner.lock();
                let live = inner
                    .live
                    .get(id)
                    .context("The connector has no connection")?;
                if live.phase == Some(Phase::SignedOut) {
                    bail!(NeedsSignIn(self.saved(id)?.name));
                }
                if let Some(error) = &live.error {
                    bail!("{error}");
                }
                live.tools.iter().find(|t| t.name == tool).cloned()
            }
        };
        found.with_context(|| {
            format!("{id} has no tool {tool}. List its tools with connectors(connector=\"{id}\").")
        })
    }

    // Settings.

    fn add(self: &Arc<Self>, params: &Value) -> Result<()> {
        let text = |key: &str| {
            params[key]
                .as_str()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
        };
        let preset = text("preset").map(|id| {
            catalog::preset(&id).with_context(|| format!("There is no connector preset {id}"))
        });
        let preset = preset.transpose()?;
        let url = text("url")
            .or_else(|| preset.map(|preset| preset.url.to_owned()))
            .context("Enter the server's URL")?;
        let parsed = oauth::check_endpoint(&url)
            .map_err(|_| anyhow!("Use an https:// address for the server"))?;
        let auth = match text("auth").as_deref() {
            Some("oauth") => Auth::Oauth,
            Some("token") => Auth::Token,
            Some("none") => Auth::None,
            Some(other) => bail!("Unknown sign-in {other}"),
            None => preset.map_or(Auth::Oauth, |preset| preset.auth),
        };
        let name = text("name")
            .or_else(|| preset.map(|preset| preset.name.to_owned()))
            .or_else(|| parsed.host_str().map(str::to_owned))
            .context("Name the connector")?;
        ensure!(
            name.chars().count() <= 60,
            "Keep the name under 60 characters"
        );
        let token = text("token");
        if auth == Auth::Token {
            ensure!(token.is_some(), "Paste a token for {name}");
        }
        let client = text("clientId").map(|client_id| Client {
            client_id,
            client_secret: text("clientSecret"),
        });
        let http = self.http.clone();
        let id = {
            let mut inner = self.inner.lock();
            let base = slug(preset.map_or(name.as_str(), |preset| preset.id));
            let mut id = base.clone();
            let mut n = 2;
            while inner.stored.connectors.iter().any(|saved| saved.id == id) {
                id = format!("{base}-{n}");
                n += 1;
            }
            inner.stored.connectors.push(Saved {
                id: id.clone(),
                name,
                preset: preset.map(|preset| preset.id.to_owned()),
                url: url.clone(),
                auth,
                enabled: true,
                client,
                grant: None,
                tokens: token.map(|access_token| Tokens {
                    access_token,
                    ..Tokens::default()
                }),
            });
            let mut entry = live(&url, &http).context("Use an https:// address for the server")?;
            if auth == Auth::Oauth {
                entry.phase = Some(Phase::SignedOut);
            }
            inner.live.insert(id.clone(), entry);
            id
        };
        self.save()?;
        if auth != Auth::Oauth {
            self.spawn_connect(&id);
        }
        self.changed();
        Ok(())
    }

    fn edit(self: &Arc<Self>, params: &Value) -> Result<()> {
        let id = params["id"].as_str().context("Name a connector")?;
        let before = self.saved(id)?;
        let token = params["token"]
            .as_str()
            .map(str::trim)
            .filter(|token| !token.is_empty());
        let name = params["name"]
            .as_str()
            .map(str::trim)
            .filter(|name| !name.is_empty());
        if let Some(name) = name {
            ensure!(
                name.chars().count() <= 60,
                "Keep the name under 60 characters"
            );
        }
        let client_id = params["clientId"].as_str().map(str::trim);
        self.update(id, |saved| {
            if let Some(enabled) = params["enabled"].as_bool() {
                saved.enabled = enabled;
            }
            if let Some(name) = name {
                saved.name = name.to_owned();
            }
            if let Some(token) = token
                && saved.auth == Auth::Token
            {
                saved.tokens = Some(Tokens {
                    access_token: token.to_owned(),
                    ..Tokens::default()
                });
            }
            if let Some(client_id) = client_id {
                saved.client = (!client_id.is_empty()).then(|| Client {
                    client_id: client_id.to_owned(),
                    client_secret: params["clientSecret"]
                        .as_str()
                        .map(str::trim)
                        .filter(|secret| !secret.is_empty())
                        .map(str::to_owned),
                });
            }
        })?;
        let after = self.saved(id)?;
        if !after.enabled {
            self.cancel(id);
            let mut inner = self.inner.lock();
            if let Some(live) = inner.live.get_mut(id) {
                live.generation += 1;
                live.phase = None;
                live.tools.clear();
                live.error = None;
            }
        } else if !before.enabled || token.is_some() {
            if let Some(live) = self.inner.lock().live.get(id) {
                let connection = live.connection.clone();
                tokio::spawn(async move { connection.reset().await });
            }
            self.spawn_connect(id);
        }
        self.changed();
        Ok(())
    }

    fn remove(&self, id: &str) -> Result<()> {
        let saved = self.saved(id)?;
        self.cancel(id);
        {
            let mut inner = self.inner.lock();
            inner.stored.connectors.retain(|saved| saved.id != id);
            inner.live.remove(id);
        }
        self.save()?;
        river_pilot_core::errors::withdraw(&self.core, &sign_in_title(&saved.name));
        self.changed();
        Ok(())
    }

    fn cancel(&self, id: &str) {
        let cancel = self
            .inner
            .lock()
            .live
            .get_mut(id)
            .and_then(|live| live.cancel.take());
        if let Some(cancel) = cancel {
            let _ = cancel.send(());
        }
    }

    /// Hands a sign-in's redirect, caught on the computer whose browser it
    /// ran in, to the listener waiting for it here, which checks its state.
    async fn relayed(&self, id: &str, params: &Value) -> Result<()> {
        let page = self
            .inner
            .lock()
            .live
            .get(id)
            .and_then(|live| live.sign_in_url.clone())
            .context("No sign-in is waiting here")?;
        let page = Url::parse(&page)?;
        let redirect = page
            .query_pairs()
            .find(|(key, _)| key == "redirect_uri")
            .map(|(_, value)| value.into_owned())
            .context("The sign-in names no redirect")?;
        let port = Url::parse(&redirect)?
            .port()
            .context("The sign-in's redirect names no port")?;
        let text = |name: &str| params[name].as_str().filter(|text| !text.is_empty());
        if text("error") == Some("relay_unavailable") {
            self.cancel(id);
            return Ok(());
        }
        let state = text("state").context("The redirect names no state")?;
        let mut query = vec![("state", state)];
        for name in ["code", "iss", "error"] {
            if let Some(value) = text(name) {
                query.push((name, value));
            }
        }
        river_pilot_core::loopback::deliver(port, &query).await
    }

    /// Starts a browser sign-in and returns the page it opens.
    /// `relay`: the browser runs on a computer that links to this one, which
    /// catches its redirect and passes it on (`connector_sign_in_callback`).
    async fn sign_in(self: &Arc<Self>, id: &str, relay: bool) -> Result<String> {
        ensure!(
            !river_pilot_core::agent::hands_off(),
            "Browser sign-in is unavailable in background mode."
        );
        let saved = self.saved(id)?;
        ensure!(
            saved.auth == Auth::Oauth,
            "{} signs in with a token",
            saved.name
        );
        // The browser comes back to a loopback port on this computer.
        ensure!(
            relay || self.core.platform.browser_is_local(),
            "Sign in to {} on the computer this host runs on",
            saved.name
        );
        ensure!(saved.enabled, "Turn {} on first", saved.name);
        self.cancel(id);
        let (cancel, cancelled) = oneshot::channel();
        let generation = {
            let mut inner = self.inner.lock();
            let live = inner
                .live
                .get_mut(id)
                .context("The connector has no connection")?;
            live.generation += 1;
            live.phase = Some(Phase::SigningIn);
            live.error = None;
            live.cancel = Some(cancel);
            live.sign_in_url = None;
            live.generation
        };
        self.changed();
        let what = format!("{} sign-in", saved.name);
        let prepared = async {
            let url = Url::parse(&saved.url)?;
            let challenge = mcp::probe(&self.http, &url).await?;
            let Some(challenge) = challenge else {
                return Ok(None);
            };
            let discovery = oauth::discover(&self.http, &url, &challenge).await?;
            let listener = river_pilot_core::loopback::Listener::bind(&what)?;
            let redirect = river_pilot_core::loopback::redirect(listener.port()?);
            let client = match (&saved.client, &discovery.metadata.registration_endpoint) {
                (Some(client), _) => client.clone(),
                (None, Some(endpoint)) => oauth::register(&self.http, endpoint, &redirect).await?,
                (None, None) => bail!(
                    "{} does not let apps register themselves. Add a client ID from its developer settings, then sign in.",
                    saved.name
                ),
            };
            let verifier = river_pilot_core::loopback::random_secret();
            let state = river_pilot_core::loopback::random_secret();
            let page = oauth::authorize_url(
                &discovery,
                &client,
                &redirect,
                &river_pilot_core::loopback::challenge(&verifier),
                &state,
            )?;
            Ok(Some((listener, redirect, client, discovery, verifier, state, page)))
        }
        .await;
        let prepared = match prepared {
            Ok(Some(prepared)) => prepared,
            Ok(None) => {
                // The server lets anyone in: no sign-in to keep.
                self.update(id, |saved| saved.auth = Auth::None)?;
                self.spawn_connect(id);
                return Ok(String::new());
            }
            Err(error) => {
                let message = format!("{error:#}");
                self.settle(id, generation, Phase::Failed, Some(message.clone()), None);
                bail!(message);
            }
        };
        let (listener, redirect, client, discovery, verifier, state, page) = prepared;
        {
            let mut inner = self.inner.lock();
            if let Some(live) = inner.live.get_mut(id)
                && live.generation == generation
            {
                live.sign_in_url = Some(page.clone());
            }
        }
        let registry = self.clone();
        let id = id.to_owned();
        tokio::spawn(async move {
            let login = async {
                let callback = listener
                    .receive(river_pilot_core::loopback::CALLBACK, &state, &what)
                    .await?;
                if let (Some(sent), Some(expected)) = (&callback.iss, &discovery.metadata.issuer) {
                    ensure!(
                        sent == expected,
                        "The sign-in came back from the wrong server"
                    );
                }
                let grant = Grant {
                    token_endpoint: discovery.metadata.token_endpoint.clone(),
                    client,
                    resource: discovery.resource.clone(),
                };
                let form = [
                    ("grant_type", "authorization_code"),
                    ("code", callback.code.as_str()),
                    ("redirect_uri", redirect.as_str()),
                    ("code_verifier", verifier.as_str()),
                ];
                let tokens = oauth::token(&registry.http, &grant, &form, now())
                    .await
                    .map_err(|error| anyhow!("{error}"))?;
                anyhow::Ok((grant, tokens))
            };
            let result = tokio::select! {
                _ = cancelled => {
                    registry.settle(&id, generation, Phase::SignedOut, None, None);
                    return;
                }
                result = tokio::time::timeout(SIGN_IN_TIMEOUT, login) => {
                    result.unwrap_or_else(|_| Err(anyhow!("The sign-in timed out. Try again.")))
                }
            };
            match result {
                Ok((grant, tokens)) => {
                    if registry
                        .inner
                        .lock()
                        .live
                        .get(&id)
                        .is_none_or(|live| live.generation != generation)
                    {
                        return;
                    }
                    if let Err(error) = registry.update(&id, |saved| {
                        saved.grant = Some(grant);
                        saved.tokens = Some(tokens);
                    }) {
                        registry.settle(
                            &id,
                            generation,
                            Phase::Failed,
                            Some(format!("{error:#}")),
                            None,
                        );
                        return;
                    }
                    let connection = registry
                        .inner
                        .lock()
                        .live
                        .get(&id)
                        .map(|live| live.connection.clone());
                    if let Some(connection) = connection {
                        connection.reset().await;
                    }
                    let generation = {
                        let mut inner = registry.inner.lock();
                        let Some(live) = inner.live.get_mut(&id) else {
                            return;
                        };
                        live.generation += 1;
                        live.phase = Some(Phase::Connecting);
                        live.cancel = None;
                        live.sign_in_url = None;
                        live.generation
                    };
                    registry.changed();
                    registry.connect(&id, generation).await;
                }
                Err(error) => {
                    tracing::debug!(connector = id, error = %format!("{error:#}"), "connector sign-in failed");
                    registry.settle(
                        &id,
                        generation,
                        Phase::Failed,
                        Some(format!("{error:#}")),
                        None,
                    );
                }
            }
        });
        if !relay && self.core.platform.open_url(&page).is_err() {
            tracing::debug!("could not open the browser for a connector sign-in");
        }
        Ok(page)
    }
}

fn live(url: &str, http: &reqwest::Client) -> Option<Live> {
    let url = Url::parse(url).ok()?;
    Some(Live {
        phase: None,
        error: None,
        tools: Vec::new(),
        connection: Arc::new(mcp::Connection::new(url, http.clone())),
        cancel: None,
        sign_in_url: None,
        generation: 0,
        renewing: Arc::new(tokio::sync::Mutex::new(())),
    })
}

fn status_of(saved: &Saved, live: Option<&Live>) -> Value {
    let phase = if !saved.enabled {
        Phase::Off
    } else {
        match live.and_then(|live| live.phase) {
            Some(phase) => phase,
            None if saved.auth == Auth::Oauth && saved.tokens.is_none() => Phase::SignedOut,
            None => Phase::Connecting,
        }
    };
    json!({
        "id": saved.id,
        "name": saved.name,
        "preset": saved.preset,
        "url": saved.url,
        "auth": saved.auth,
        "enabled": saved.enabled,
        "state": phase,
        "error": live.and_then(|live| live.error.clone()),
        "tools": live.map(|live| live.tools.clone()).unwrap_or_default(),
        "signInUrl": live.and_then(|live| live.sign_in_url.clone()),
        "hasClientId": saved.client.is_some(),
    })
}

/// `name` as an id: lowercase letters, digits and dashes.
/// Whether the server at `url` and `host` share their last two labels. A
/// bare address or a one-label name shares nothing.
fn same_domain(url: &str, host: &str) -> bool {
    let domain = |host: &str| -> Option<String> {
        if host.parse::<std::net::IpAddr>().is_ok() || host.starts_with('[') {
            return None;
        }
        let mut labels = host.rsplitn(3, '.');
        let (last, second) = (labels.next()?, labels.next()?);
        Some(format!("{second}.{last}").to_ascii_lowercase())
    };
    let server = Url::parse(url)
        .ok()
        .and_then(|url| url.host_str().and_then(domain));
    server.is_some() && server == domain(host)
}

fn slug(name: &str) -> String {
    let mut slug = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c.to_ascii_lowercase());
        } else if !slug.ends_with('-') && !slug.is_empty() {
            slug.push('-');
        }
    }
    let slug = slug.trim_end_matches('-').to_owned();
    if slug.is_empty() {
        "connector".to_owned()
    } else {
        slug
    }
}

/// Writes `bytes` to `path` through a temporary file only this user may
/// read, so a crash never leaves half a file.
fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let dir = path.parent().context("connectors.json has no folder")?;
    std::fs::create_dir_all(dir)?;
    let temp = dir.join(format!(".{FILE}.{}", std::process::id()));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&temp)
        .with_context(|| format!("Could not write {}", temp.display()))?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&temp, path).with_context(|| format!("Could not save {}", path.display()))?;
    Ok(())
}

/// Answers Settings → Connectors.
pub async fn backend(core: &Core, method: &str, params: Value) -> Result<Value> {
    if method == "link_preview" {
        return crate::preview::link_preview(core, &params).await;
    }
    let registry = Registry::of(core);
    let id = || params["id"].as_str().context("Name a connector");
    match method {
        "connectors" => {}
        "connector_add" => registry.add(&params)?,
        "connector_update" => registry.edit(&params)?,
        "connector_remove" => registry.remove(id()?)?,
        "connector_sign_in" => {
            let relay = params["relay"] == true;
            let id = id()?;
            let page = registry.sign_in(id, relay).await?;
            let mut status = registry.status();
            status["signInUrl"] = json!(page);
            if relay && !page.is_empty() {
                status["relay"] = json!({
                    "url": page,
                    "finish": "connector_sign_in_callback",
                    "id": id,
                });
            }
            return Ok(status);
        }
        "connector_sign_in_callback" => registry.relayed(id()?, &params).await?,
        "connector_cancel" => registry.cancel(id()?),
        "connector_sign_out" => registry.signed_out(id()?, false)?,
        "connector_reconnect" => {
            let id = id()?;
            ensure!(registry.saved(id)?.enabled, "Turn the connector on first");
            if let Some(live) = registry.inner.lock().live.get(id) {
                let connection = live.connection.clone();
                tokio::spawn(async move { connection.reset().await });
            }
            registry.spawn_connect(id);
        }
        other => bail!("Unknown backend operation: {other}"),
    }
    Ok(registry.status())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs() {
        assert_eq!(slug("Jira and Confluence"), "jira-and-confluence");
        assert_eq!(slug("  My  MCP!! "), "my-mcp");
        assert_eq!(slug("✨"), "connector");
    }

    #[test]
    fn saved_connectors_keep_their_tokens_out_of_status() {
        let saved = Saved {
            id: "linear".into(),
            name: "Linear".into(),
            preset: Some("linear".into()),
            url: "https://mcp.linear.app/mcp".into(),
            auth: Auth::Oauth,
            enabled: true,
            client: None,
            grant: None,
            tokens: Some(Tokens {
                access_token: "secret-token".into(),
                refresh_token: Some("secret-refresh".into()),
                expires_at: None,
            }),
        };
        let status = status_of(&saved, None).to_string();
        assert!(!status.contains("secret"), "{status}");
        assert!(status.contains("\"state\":\"connecting\""), "{status}");
    }
}
