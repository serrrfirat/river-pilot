//! The cloud providers the user connected and the machines River Pilot
//! started there. Kept in `machines.json` beside the store; the keys are in
//! the system's secret store and never reach the window or a machine.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, bail, ensure};
use parking_lot::Mutex;
use river_pilot_core::{
    api_keys::{Secrets, SystemSecrets},
    app::Core,
    machines,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::watch;

use crate::{
    links::{Iroh, Links},
    provider::{self, Account, Bases, CATALOG, Order, Provider, Size, State, Trouble, trouble},
    setup::{self, Engine, Owner},
};

/// The backend methods Settings and the places a thread is put call.
pub const METHODS: &[&str] = &[
    "machines",
    "machine_connect",
    "machine_disconnect",
    "machine_default",
    "machine_start",
    "machine_wake",
    "machine_sleep",
    "machine_delete",
];

/// The event that tells windows to read `machines` again.
pub const EVENT: &str = "river-pilot-machines";

const FILE: &str = "machines.json";

/// The most machines there may be at once.
const MOST: usize = 10;

/// How often a machine is looked at.
const LOOK: Duration = Duration::from_secs(30);

/// How long since a machine last did something it is sure to be awake still:
/// less than any provider waits before it lets one sleep.
const FRESH: Duration = Duration::from_secs(60);

/// How long a machine that runs River Pilot may take to link.
const LINK: Duration = Duration::from_secs(45);

/// How long one that woke may take to link where it was, before it is asked
/// where it is.
const RELINK: Duration = Duration::from_secs(6);

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Connection {
    provider: String,
    account: Account,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Machine {
    /// Its name here, which is also the linked host's.
    name: String,
    provider: String,
    /// Its name at the provider, which no other machine has.
    remote_name: String,
    /// The provider's id for it, once made.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    remote: Option<String>,
    /// Its host id, once River Pilot runs there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    host: Option<String>,
    size: Size,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    limit: Option<u32>,
    created: u64,
    /// The build of River Pilot it runs (`setup::latest`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    build: Option<String>,
    #[serde(default)]
    ready: bool,
    /// Why it cannot be used, for the user.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    problem: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct Stored {
    /// The provider used when none is named, if the user picked one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    default: Option<String>,
    #[serde(default)]
    connections: Vec<Connection>,
    #[serde(default)]
    machines: Vec<Machine>,
}

/// What is under way on a machine.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Doing {
    Starting(&'static str),
    Waking,
    Sleeping,
    Deleting,
}

#[derive(Default)]
struct Live {
    state: Option<State>,
    doing: Option<Doing>,
    /// When something was last asked of it.
    used: Option<Instant>,
    holding: bool,
    /// One wake, sleep or delete at a time.
    gate: Arc<tokio::sync::Mutex<()>>,
}

struct Inner {
    stored: Stored,
    live: HashMap<String, Live>,
}

pub struct Registry {
    core: Core,
    path: PathBuf,
    http: reqwest::Client,
    bases: Bases,
    secrets: Arc<dyn Secrets>,
    engine: Arc<dyn Engine>,
    links: Arc<dyn Links>,
    inner: Mutex<Inner>,
    changed: watch::Sender<u64>,
    looking: Mutex<bool>,
}

/// What a machine is started with.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Wanted {
    pub provider: Option<String>,
    pub size: Size,
    pub limit: Option<u32>,
}

/// What a machine is, for the Chief.
pub struct Seen {
    pub name: String,
    pub provider: String,
    pub state: &'static str,
    pub threads: usize,
    pub working: usize,
    pub problem: Option<String>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs())
}

/// `error` for the user: a provider's trouble in its own words, anything
/// else as `otherwise`, with the details in the log.
fn words(error: &anyhow::Error, otherwise: &str) -> String {
    tracing::warn!(error = %format!("{error:#}"), "{otherwise}");
    trouble(error).map_or_else(|| otherwise.to_owned(), sentence)
}

fn sentence(trouble: &Trouble) -> String {
    let said = trouble.to_string();
    let mut letters = said.chars();
    let mut said = letters
        .next()
        .map(|first| first.to_uppercase().chain(letters).collect::<String>())
        .unwrap_or_default();
    if !said.ends_with(['.', '!', '?']) {
        said.push('.');
    }
    said
}

fn http() -> reqwest::Client {
    rustls_provider::http_client()
        .user_agent("River Pilot")
        .connect_timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap_or_else(|error| {
            tracing::warn!(%error, "building the cloud providers' client");
            reqwest::Client::new()
        })
}

impl Registry {
    pub fn of(core: &Core) -> Result<Arc<Self>> {
        static ALL: Mutex<Vec<(PathBuf, Arc<Registry>)>> = Mutex::new(Vec::new());
        let root = &core.state.root;
        let mut all = ALL.lock();
        if let Some((_, registry)) = all.iter().find(|(path, _)| path == root) {
            return Ok(registry.clone());
        }
        let registry = Arc::new(Self::open(
            core.clone(),
            Bases::default(),
            Arc::new(SystemSecrets::for_config(&river_pilot_core::config::file())),
            crate::engine()?,
            Arc::new(Iroh),
        ));
        all.push((root.clone(), registry.clone()));
        Ok(registry)
    }

    pub(crate) fn open(
        core: Core,
        bases: Bases,
        secrets: Arc<dyn Secrets>,
        engine: Arc<dyn Engine>,
        links: Arc<dyn Links>,
    ) -> Self {
        let path = core.state.root.join(FILE);
        let mut stored = load(&path);
        for machine in &mut stored.machines {
            if !machine.ready && machine.problem.is_none() {
                machine.problem = Some(
                    "River Pilot closed while it was being set up. Delete it and start another."
                        .into(),
                );
            }
        }
        let live = stored
            .machines
            .iter()
            .map(|machine| (machine.name.clone(), Live::default()))
            .collect();
        Self {
            core,
            path,
            http: http(),
            bases,
            secrets,
            engine,
            links,
            inner: Mutex::new(Inner { stored, live }),
            changed: watch::Sender::new(0),
            looking: Mutex::new(false),
        }
    }

    /// Changes what is kept, writes it, and tells the windows.
    fn change<R>(&self, edit: impl FnOnce(&mut Inner) -> R) -> Result<R> {
        let answer = {
            let mut inner = self.inner.lock();
            let answer = edit(&mut inner);
            write_private(&self.path, &serde_json::to_vec_pretty(&inner.stored)?)?;
            answer
        };
        self.tell();
        Ok(answer)
    }

    fn live<R>(&self, name: &str, edit: impl FnOnce(&mut Live) -> R) -> R {
        edit(self.inner.lock().live.entry(name.to_owned()).or_default())
    }

    fn set_doing(&self, name: &str, doing: Option<Doing>) {
        self.live(name, |live| live.doing = doing);
        self.tell();
    }

    fn set_state(&self, name: &str, state: State) {
        if self.live(name, |live| live.state.replace(state)) != Some(state) {
            self.tell();
        }
    }

    fn tell(&self) {
        self.changed.send_modify(|version| *version += 1);
        if let Err(error) = self.core.emit(EVENT, json!({})) {
            tracing::debug!(error = %format!("{error:#}"), "telling windows about cloud machines");
        }
    }

    fn machine(&self, name: &str) -> Result<Machine> {
        self.inner
            .lock()
            .stored
            .machines
            .iter()
            .find(|machine| machine.name == name || machine.host.as_deref() == Some(name))
            .cloned()
            .with_context(|| format!("There is no cloud machine named {name}"))
    }

    fn edit_machine(&self, name: &str, edit: impl FnOnce(&mut Machine)) -> Result<()> {
        self.change(|inner| {
            if let Some(machine) = inner
                .stored
                .machines
                .iter_mut()
                .find(|machine| machine.name == name)
            {
                edit(machine);
            }
        })
    }

    fn open_provider(&self, id: &str) -> Result<Arc<dyn Provider>> {
        let name = provider::entry(id).map_or(id, |entry| entry.name);
        let account = self
            .inner
            .lock()
            .stored
            .connections
            .iter()
            .find(|connection| connection.provider == id)
            .map(|connection| connection.account.clone())
            .with_context(|| format!("{name} is not connected"))?;
        let key = self
            .secrets
            .read(&machines::key_account(id))
            .with_context(|| format!("The key for {name} is missing. Connect it again"))?;
        provider::open(&self.http, &self.bases, id, key, &account)
    }

    /// Saves `key` for `provider` once the provider accepted it. A key that
    /// reaches several workspaces needs `account`, and answers with them
    /// when none is named.
    async fn connect(&self, params: &Value) -> Result<Option<Vec<Account>>> {
        let id = params["provider"].as_str().context("Name a provider")?;
        let entry = provider::entry(id).with_context(|| format!("There is no provider {id}"))?;
        if let Some(why) = entry.unavailable {
            bail!("{why}");
        }
        let key = params["key"].as_str().unwrap_or_default().trim();
        ensure!(!key.is_empty(), "Paste a key first.");
        ensure!(
            key.bytes()
                .all(|byte| byte.is_ascii_graphic() || byte == b' '),
            "That does not look like a key."
        );
        let accounts = provider::accounts(&self.http, &self.bases, id, key)
            .await
            .map_err(|error| {
                anyhow::Error::msg(words(
                    &error,
                    &format!("{} did not answer as expected.", entry.name),
                ))
            })?;
        let account = match params["account"].as_str() {
            Some(wanted) => accounts
                .into_iter()
                .find(|account| account.id == wanted)
                .context("The key does not reach that workspace")?,
            None if accounts.len() > 1 => return Ok(Some(accounts)),
            None => accounts
                .into_iter()
                .next()
                .context("The key reaches no account")?,
        };
        // A new key must reach the machines the old one made.
        let known = self
            .inner
            .lock()
            .stored
            .connections
            .iter()
            .find(|connection| connection.provider == id)
            .map(|connection| connection.account.clone());
        if known.is_some_and(|known| known.id != account.id) && self.count(id) > 0 {
            bail!("This key is for another account. Delete the machines there first.");
        }
        self.secrets.save(&machines::key_account(id), key)?;
        self.change(|inner| {
            let connections = &mut inner.stored.connections;
            connections.retain(|connection| connection.provider != id);
            connections.push(Connection {
                provider: id.to_owned(),
                account,
            });
        })?;
        Ok(None)
    }

    fn count(&self, provider: &str) -> usize {
        self.inner
            .lock()
            .stored
            .machines
            .iter()
            .filter(|machine| machine.provider == provider)
            .count()
    }

    fn disconnect(&self, id: &str) -> Result<()> {
        ensure!(
            self.count(id) == 0,
            "Delete the machines there first. River Pilot could not reach them without the key."
        );
        self.secrets.delete(&machines::key_account(id))?;
        self.change(|inner| {
            inner
                .stored
                .connections
                .retain(|connection| connection.provider != id);
            if inner.stored.default.as_deref() == Some(id) {
                inner.stored.default = None;
            }
        })
    }

    fn set_default(&self, id: Option<&str>) -> Result<()> {
        if let Some(id) = id {
            ensure!(
                self.connected().iter().any(|connected| connected == id),
                "Connect it first."
            );
        }
        self.change(|inner| inner.stored.default = id.map(str::to_owned))
    }

    /// The providers the user connected, by id.
    pub fn connected(&self) -> Vec<String> {
        self.inner
            .lock()
            .stored
            .connections
            .iter()
            .map(|connection| connection.provider.clone())
            .collect()
    }

    /// The provider a machine goes to when none was named: the user's
    /// default, or the only one they connected. `None` leaves it to them.
    pub fn settled(&self) -> Option<String> {
        let inner = self.inner.lock();
        inner
            .stored
            .default
            .clone()
            .or_else(|| match inner.stored.connections.as_slice() {
                [only] => Some(only.provider.clone()),
                _ => None,
            })
    }

    /// Starts a machine and returns its name at once; the rest goes on
    /// behind, step by step in `status`.
    pub fn start(self: &Arc<Self>, wanted: Wanted) -> Result<String> {
        let id = wanted
            .provider
            .or_else(|| self.settled())
            .context("Choose a provider first.")?;
        let entry = provider::entry(&id).with_context(|| format!("There is no provider {id}"))?;
        let provider = self.open_provider(&id)?;
        if let Some(limit) = wanted.limit {
            ensure!(
                entry.limits,
                "{} cannot limit what one machine spends.",
                entry.name
            );
            ensure!(
                (1..=10_000).contains(&limit),
                "Choose a limit from $1 to $10,000."
            );
        }
        let hosts = self.links.names()?;
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let machine = self.change(|inner| {
            let machines = &mut inner.stored.machines;
            if machines.len() >= MOST {
                return None;
            }
            let name = (1..)
                .map(|number| format!("{id}-{number}"))
                .find(|name| {
                    !machines.iter().any(|machine| machine.name == *name) && !hosts.contains(name)
                })
                .unwrap_or_else(|| format!("{id}-{}", &suffix[..6]));
            let machine = Machine {
                remote_name: format!("river-{name}-{}", &suffix[..8]),
                name: name.clone(),
                provider: id.clone(),
                remote: None,
                host: None,
                size: wanted.size,
                limit: wanted.limit,
                created: now(),
                build: None,
                ready: false,
                problem: None,
            };
            machines.push(machine.clone());
            inner.live.insert(
                name,
                Live {
                    doing: Some(Doing::Starting("Asking for a machine")),
                    ..Live::default()
                },
            );
            Some(machine)
        })?;
        let machine = machine.with_context(|| {
            format!("There are {MOST} cloud machines already. Delete one first.")
        })?;
        let name = machine.name.clone();
        let registry = self.clone();
        tokio::spawn(async move {
            let name = machine.name.clone();
            let gate = registry.live(&name, |live| live.gate.clone());
            let _one = gate.lock().await;
            let started = registry.bring_up(provider.as_ref(), &machine).await;
            let ended = match started {
                Ok(()) => registry.edit_machine(&name, |machine| machine.ready = true),
                Err(error) => registry.gave_up(provider.as_ref(), &name, error).await,
            };
            if let Err(error) = ended {
                tracing::warn!(error = %format!("{error:#}"), "saving a cloud machine");
            }
            registry.set_doing(&name, None);
            registry.hold(&name);
            registry.look_after();
        });
        Ok(name)
    }

    async fn bring_up(&self, provider: &dyn Provider, machine: &Machine) -> Result<()> {
        let name = &machine.name;
        // Ready to install and to link before anything is paid for.
        let engine = self.engine.clone();
        let built = tokio::task::spawn_blocking(move || engine.build(setup::USUAL)).await?;
        if let Err(error) = built {
            tracing::warn!(error = %format!("{error:#}"), "no daemon build for a cloud machine");
            return Err(Trouble::Other(
                "this River Pilot was built without the Linux version a cloud machine runs".into(),
            )
            .into());
        }
        let owner = self.owner().await?;
        let remote = provider
            .create(Order {
                name: machine.remote_name.clone(),
                size: machine.size,
                limit: machine.limit,
            })
            .await?;
        self.edit_machine(name, |machine| machine.remote = Some(remote.clone()))?;
        let config = self.core.state.config.lock().clone();
        let ready = setup::install(
            provider,
            &machine.provider,
            &remote,
            &self.engine,
            &config,
            &owner,
            &|step| self.set_doing(name, Some(Doing::Starting(step))),
        )
        .await?;
        self.edit_machine(name, |machine| {
            machine.host = Some(ready.host.clone());
            machine.build = Some(ready.build.clone());
        })?;
        self.links.link(&self.core, name, &ready.endpoint).await?;
        ensure!(
            self.linked(name, &ready.host, LINK).await,
            "{name} did not link in time"
        );
        self.live(name, |live| {
            live.state = Some(State::Awake);
            live.used = Some(Instant::now());
        });
        if config.cloud.host.is_empty() {
            self.links.set_cloud(&self.core, &ready.host).await?;
        }
        Ok(())
    }

    /// This computer's daemon, as a machine lets it in.
    async fn owner(&self) -> Result<Owner> {
        Ok(Owner {
            endpoint: self.links.own_endpoint(&self.core).await?,
            name: river_pilot_core::remote_control::computer_name(),
            host: self.core.state.host.clone(),
        })
    }

    /// Deletes a machine that could not be set up, so nothing is paid for
    /// it, and says why it failed.
    async fn gave_up(
        &self,
        provider: &dyn Provider,
        name: &str,
        error: anyhow::Error,
    ) -> Result<()> {
        let machine = self.machine(name)?;
        let mut problem = words(&error, "River Pilot could not be set up on it.");
        let deleted = self.delete_remote(provider, &machine).await;
        let gone = deleted.is_ok();
        if let Err(error) = deleted {
            tracing::warn!(error = %format!("{error:#}"), "deleting a cloud machine that failed");
            problem
                .push_str(" It may still be running at the provider. Delete it here to try again.");
        }
        if machine.host.is_some() {
            let _ = self.links.unlink(&self.core, name).await;
        }
        self.edit_machine(name, |machine| {
            machine.problem = Some(problem);
            if gone {
                machine.remote = None;
                machine.host = None;
            }
        })
    }

    async fn delete_remote(&self, provider: &dyn Provider, machine: &Machine) -> Result<()> {
        let remote = match &machine.remote {
            Some(remote) => Some(remote.clone()),
            None => provider.find(&machine.remote_name).await?,
        };
        match remote {
            Some(remote) => provider.delete(&remote).await,
            None => Ok(()),
        }
    }

    /// Waits for the link to `host` to answer, dialing it again as it goes.
    async fn linked(&self, name: &str, host: &str, limit: Duration) -> bool {
        let until = Instant::now() + limit;
        let mut dialed = Instant::now();
        while Instant::now() < until {
            if self.links.connected(&self.core, host) {
                return true;
            }
            if dialed.elapsed() > Duration::from_secs(4) {
                dialed = Instant::now();
                if let Err(error) = self.links.redial(&self.core, name) {
                    tracing::debug!(error = %format!("{error:#}"), "dialing a cloud machine");
                }
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        false
    }

    /// Makes sure the machine is awake and linked. Returns at once while it
    /// was used just now.
    pub async fn wake(self: &Arc<Self>, name: &str) -> Result<()> {
        let machine = self.machine(name)?;
        let name = machine.name.as_str();
        let (gate, fresh) = self.live(name, |live| {
            let fresh = live.doing.is_none()
                && live.state == Some(State::Awake)
                && live.used.is_some_and(|used| used.elapsed() < FRESH);
            (live.gate.clone(), fresh)
        });
        if let Some(problem) = &machine.problem {
            bail!("{name} cannot be used. {problem}");
        }
        let host = machine.host.as_deref();
        if fresh && host.is_some_and(|host| self.links.connected(&self.core, host)) {
            self.touch(name);
            return Ok(());
        }
        // A machine still being set up, or put to sleep, first finishes.
        let _one = gate.lock().await;
        let machine = self.machine(name)?;
        if let Some(problem) = &machine.problem {
            bail!("{name} cannot be used. {problem}");
        }
        let (remote, host) = machine
            .remote
            .as_deref()
            .zip(machine.host.as_deref())
            .with_context(|| format!("{name} is not ready"))?;
        let provider = self.open_provider(&machine.provider)?;
        if self.links.connected(&self.core, host) {
            match provider.state(remote).await {
                Ok(State::Awake) => {
                    self.set_state(name, State::Awake);
                    self.touch(name);
                    return Ok(());
                }
                Ok(state) => self.set_state(name, state),
                // It answers its link, which is what matters.
                Err(error) => {
                    tracing::debug!(error = %format!("{error:#}"), "asking about a cloud machine");
                    self.touch(name);
                    return Ok(());
                }
            }
        }
        self.set_doing(name, Some(Doing::Waking));
        let woken = self.bring_back(provider.as_ref(), name, remote, host).await;
        self.set_doing(name, None);
        woken?;
        self.set_state(name, State::Awake);
        self.touch(name);
        self.look_after();
        Ok(())
    }

    async fn bring_back(
        &self,
        provider: &dyn Provider,
        name: &str,
        remote: &str,
        host: &str,
    ) -> Result<()> {
        // It slept, or does not answer: no better time to bring its River Pilot
        // up to this computer's. One that cannot take it goes on as it was.
        if let Err(error) = self.update(provider, name, remote).await {
            if trouble(&error) == Some(&Trouble::Missing) {
                self.lost(name)?;
                bail!("{name} no longer exists at its provider");
            }
            tracing::warn!(error = %format!("{error:#}"), "updating River Pilot on a cloud machine");
        }
        // Where it was before is tried first, as the quickest; then where it
        // says it is; then River Pilot there starts afresh.
        for (script, limit) in [
            (setup::start_script(), RELINK),
            (setup::restart_script(), Duration::ZERO),
        ] {
            let output = match provider.run(remote, &script).await {
                Ok(output) => output,
                Err(error) if trouble(&error) == Some(&Trouble::Missing) => {
                    self.lost(name)?;
                    bail!("{name} no longer exists at its provider");
                }
                Err(error) => return Err(error.context(format!("{name} could not be woken"))),
            };
            if output.code != 0 {
                tracing::warn!(code = output.code, stderr = %output.stderr.trim(), "waking a cloud machine");
                continue;
            }
            self.links.redial(&self.core, name)?;
            if self.linked(name, host, limit).await {
                return Ok(());
            }
            let owner = self.owner().await?;
            let endpoint = setup::allow(provider, remote, &owner).await?;
            self.links.route(&self.core, name, &endpoint).await?;
            if self.linked(name, host, LINK).await {
                return Ok(());
            }
        }
        bail!("{name} woke, but River Pilot there does not answer")
    }

    /// Sends the machine this computer's River Pilot when it runs another.
    async fn update(&self, provider: &dyn Provider, name: &str, remote: &str) -> Result<()> {
        let Some(build) = self.machine(name)?.build else {
            return Ok(());
        };
        if setup::latest(&self.engine, &build).await? == build {
            return Ok(());
        }
        let build = setup::update(provider, remote, &self.engine).await?;
        self.edit_machine(name, |machine| machine.build = Some(build))
    }

    fn lost(&self, name: &str) -> Result<()> {
        self.set_state(name, State::Gone);
        self.edit_machine(name, |machine| {
            let at = provider::entry(&machine.provider).map_or("The provider", |entry| entry.name);
            machine.problem = Some(format!("{at} no longer has this machine."));
        })
    }

    fn touch(self: &Arc<Self>, name: &str) {
        self.live(name, |live| live.used = Some(Instant::now()));
        self.hold(name);
    }

    /// Keeps a machine that cannot say it is busy awake for as long as a
    /// thread works there (`Provider::hold`).
    fn hold(self: &Arc<Self>, name: &str) {
        let Ok(machine) = self.machine(name) else {
            return;
        };
        let (Some(remote), true) = (machine.remote.clone(), machine.ready) else {
            return;
        };
        let Ok(provider) = self.open_provider(&machine.provider) else {
            return;
        };
        if !provider.needs_holding()
            || self.live(name, |live| std::mem::replace(&mut live.holding, true))
        {
            return;
        }
        let registry = self.clone();
        tokio::spawn(async move {
            if let Err(error) = provider.hold(&remote, &setup::hold_script()).await {
                tracing::warn!(error = %format!("{error:#}"), "holding a cloud machine awake");
            }
            registry.live(&machine.name, |live| live.holding = false);
        });
    }

    pub async fn sleep(&self, name: &str) -> Result<()> {
        let machine = self.machine(name)?;
        let name = machine.name.as_str();
        let gate = self.live(name, |live| live.gate.clone());
        let _one = gate.lock().await;
        let remote = self
            .machine(name)?
            .remote
            .with_context(|| format!("{name} is not ready"))?;
        let provider = self.open_provider(&machine.provider)?;
        self.set_doing(name, Some(Doing::Sleeping));
        let slept = provider.sleep(&remote).await;
        self.set_doing(name, None);
        if let Err(error) = slept {
            bail!(
                "{}",
                words(&error, &format!("{name} could not be put to sleep."))
            );
        }
        self.set_state(name, State::Asleep);
        Ok(())
    }

    async fn delete(&self, name: &str) -> Result<()> {
        let machine = self.machine(name)?;
        let name = machine.name.as_str();
        let gate = self.live(name, |live| live.gate.clone());
        let _one = gate.lock().await;
        let machine = self.machine(name)?;
        let provider = self.open_provider(&machine.provider)?;
        self.set_doing(name, Some(Doing::Deleting));
        let deleted = self.delete_remote(provider.as_ref(), &machine).await;
        if let Err(error) = deleted {
            self.set_doing(name, None);
            bail!(
                "{}",
                words(&error, &format!("{name} could not be deleted."))
            );
        }
        if let Some(host) = &machine.host {
            if let Err(error) = self.links.unlink(&self.core, name).await {
                tracing::warn!(error = %format!("{error:#}"), "forgetting a cloud machine's link");
            }
            if self.core.state.config.lock().cloud.host == *host {
                self.links.set_cloud(&self.core, "").await?;
            }
        }
        self.change(|inner| {
            inner.stored.machines.retain(|machine| machine.name != name);
            inner.live.remove(name);
        })
    }

    /// Looks at every machine now and then, for as long as there is one that
    /// is not known to sleep: a sleeping one changes only when it is woken.
    pub fn look_after(self: &Arc<Self>) {
        {
            let mut looking = self.looking.lock();
            if *looking {
                return;
            }
            *looking = true;
        }
        let registry = self.clone();
        tokio::spawn(async move {
            loop {
                let resting = registry.look(false).await;
                {
                    let mut looking = registry.looking.lock();
                    if resting {
                        *looking = false;
                        return;
                    }
                }
                tokio::time::sleep(LOOK).await;
            }
        });
    }

    /// Brings what is known of each machine up to date, and answers whether
    /// all of them rest. One known to sleep is asked about only for `all`.
    async fn look(self: &Arc<Self>, all: bool) -> bool {
        let machines = self.inner.lock().stored.machines.clone();
        let mut resting = true;
        for machine in machines {
            let (Some(remote), Some(host), true, None) = (
                &machine.remote,
                &machine.host,
                machine.ready,
                &machine.problem,
            ) else {
                continue;
            };
            let name = machine.name.as_str();
            let (known, doing) = self.live(name, |live| (live.state, live.doing));
            if doing.is_some() {
                resting = false;
                continue;
            }
            if self.links.connected(&self.core, host) {
                resting = false;
                self.set_state(name, State::Awake);
                if self
                    .links
                    .threads(&self.core, host)
                    .is_ok_and(|(_, working)| working > 0)
                {
                    self.hold(name);
                }
                continue;
            }
            if known == Some(State::Asleep) && !all {
                continue;
            }
            let state = match self.open_provider(&machine.provider) {
                Ok(provider) => provider.state(remote).await,
                Err(error) => Err(error),
            };
            match state {
                Ok(State::Gone) => {
                    if let Err(error) = self.lost(name) {
                        tracing::warn!(error = %format!("{error:#}"), "saving a cloud machine");
                    }
                }
                Ok(state) => {
                    resting &= state == State::Asleep;
                    self.set_state(name, state);
                }
                Err(error) => {
                    resting = false;
                    tracing::debug!(error = %format!("{error:#}"), "asking about a cloud machine");
                }
            }
        }
        resting
    }

    /// The machine with host id `host`, by name, if it is one of these.
    pub fn named(&self, host: &str) -> Option<String> {
        self.inner
            .lock()
            .stored
            .machines
            .iter()
            .find(|machine| machine.host.as_deref() == Some(host))
            .map(|machine| machine.name.clone())
    }

    /// Waits until `name` is set up or failed, for at most `limit`.
    pub async fn settled_machine(&self, name: &str, limit: Duration) -> Result<Option<Seen>> {
        let mut changed = self.changed.subscribe();
        let wait = async {
            loop {
                changed.borrow_and_update();
                let machine = self.machine(name)?;
                let going = self.live(name, |live| live.doing.is_some());
                if !going && (machine.ready || machine.problem.is_some()) {
                    return Ok::<_, anyhow::Error>(());
                }
                changed.changed().await?;
            }
        };
        match tokio::time::timeout(limit, wait).await {
            Ok(done) => {
                done?;
                Ok(self.seen().into_iter().find(|seen| seen.name == name))
            }
            Err(_) => Ok(None),
        }
    }

    /// Every machine, as the Chief is told of them.
    pub fn seen(&self) -> Vec<Seen> {
        let machines = self.inner.lock().stored.machines.clone();
        machines
            .into_iter()
            .map(|machine| {
                let (threads, working) = self.threads(&machine);
                Seen {
                    state: self.state_word(&machine),
                    name: machine.name,
                    provider: machine.provider,
                    threads,
                    working,
                    problem: machine.problem,
                }
            })
            .collect()
    }

    fn threads(&self, machine: &Machine) -> (usize, usize) {
        machine
            .host
            .as_deref()
            .and_then(|host| self.links.threads(&self.core, host).ok())
            .unwrap_or_default()
    }

    fn state_word(&self, machine: &Machine) -> &'static str {
        let (state, doing) = self.live(&machine.name, |live| (live.state, live.doing));
        match doing {
            Some(Doing::Starting(_)) => return "starting",
            Some(Doing::Waking) => return "waking",
            Some(Doing::Sleeping) => return "sleeping",
            Some(Doing::Deleting) => return "deleting",
            None => {}
        }
        if machine.problem.is_some() {
            return "failed";
        }
        match state {
            Some(State::Asleep) => "asleep",
            Some(State::Starting) => "waking",
            Some(State::Awake) => "awake",
            Some(State::Failed | State::Gone) => "failed",
            None => "unknown",
        }
    }

    /// What Settings shows. No key is ever in it.
    pub fn status(&self) -> Value {
        let (machines, connections, default) = {
            let inner = self.inner.lock();
            (
                inner.stored.machines.clone(),
                inner.stored.connections.clone(),
                inner.stored.default.clone(),
            )
        };
        let providers: Vec<Value> = CATALOG
            .iter()
            .map(|entry| {
                let account = connections
                    .iter()
                    .find(|connection| connection.provider == entry.id)
                    .map(|connection| connection.account.name.clone());
                json!({
                    "id": entry.id,
                    "name": entry.name,
                    "blurb": entry.blurb,
                    "cost": entry.cost,
                    "keyUrl": entry.key_url,
                    "keyHelp": entry.key_help,
                    "limits": entry.limits,
                    "unavailable": entry.unavailable,
                    "account": account,
                })
            })
            .collect();
        let machines: Vec<Value> = machines
            .iter()
            .map(|machine| {
                let (threads, working) = self.threads(machine);
                let step = match self.live(&machine.name, |live| live.doing) {
                    Some(Doing::Starting(step)) => Some(step),
                    _ => None,
                };
                json!({
                    "name": machine.name,
                    "provider": machine.provider,
                    "host": machine.host,
                    "size": machine.size.json(),
                    "limit": machine.limit,
                    "created": machine.created,
                    "state": self.state_word(machine),
                    "step": step,
                    "problem": machine.problem,
                    "threads": threads,
                    "working": working,
                })
            })
            .collect();
        json!({
            "providers": providers,
            "default": default,
            "sizes": Size::ALL.map(Size::json),
            "machines": machines,
        })
    }
}

/// Forgets the providers and machines kept under `root`, keys and all, for a
/// full reset. The machines themselves are the user's to delete.
pub fn forget(root: &Path) -> Result<()> {
    let path = root.join(FILE);
    let secrets = SystemSecrets::for_config(&river_pilot_core::config::file());
    for connection in load(&path).connections {
        secrets.delete(&machines::key_account(&connection.provider))?;
    }
    match std::fs::remove_file(&path) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err(error).with_context(|| format!("Could not remove {}", path.display()))
        }
        _ => Ok(()),
    }
}

fn load(path: &Path) -> Stored {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
            tracing::warn!(%error, "machines.json does not read; starting with none");
            Stored::default()
        }),
        Err(error) => {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(%error, "could not read machines.json");
            }
            Stored::default()
        }
    }
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;

    let temp = path.with_extension(format!("json.{}", std::process::id()));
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
    std::fs::rename(&temp, path).with_context(|| format!("Could not save {}", path.display()))
}

pub async fn backend(registry: Arc<Registry>, method: &str, params: Value) -> Result<Value> {
    let name = || params["name"].as_str().context("Name a machine");
    match method {
        "machines" => {
            // The answer never waits for a provider; what they say follows
            // as an event.
            let registry = registry.clone();
            tokio::spawn(async move { registry.look(true).await });
        }
        "machine_connect" => {
            if let Some(accounts) = registry.connect(&params).await? {
                let mut status = registry.status();
                status["choose"] = json!(accounts);
                return Ok(status);
            }
        }
        "machine_disconnect" => {
            registry.disconnect(params["provider"].as_str().context("Name a provider")?)?;
        }
        "machine_default" => registry.set_default(params["provider"].as_str())?,
        "machine_start" => {
            let started = registry.start(serde_json::from_value(params)?)?;
            let mut status = registry.status();
            status["started"] = json!(started);
            return Ok(status);
        }
        "machine_wake" => registry.wake(name()?).await?,
        "machine_sleep" => registry.sleep(name()?).await?,
        "machine_delete" => registry.delete(name()?).await?,
        other => bail!("Unknown backend operation: {other}"),
    }
    Ok(registry.status())
}
