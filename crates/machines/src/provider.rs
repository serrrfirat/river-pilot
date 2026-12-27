//! What a cloud provider does for River Pilot: makes a machine, runs a
//! command on it, puts a file there, and wakes, sleeps and deletes it.
//! Every provider is the user's own choice and their own account; each
//! speaks its public REST API with the key they pasted.

use std::sync::Arc;

use anyhow::Result;
use river_pilot_harness::tools::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// A provider as Settings shows it.
pub struct Entry {
    pub id: &'static str,
    pub name: &'static str,
    /// What it is, in one line.
    pub blurb: &'static str,
    /// What a machine costs and where it runs, in one line.
    pub cost: &'static str,
    /// Where the user makes a key, and how to say so.
    pub key_url: &'static str,
    pub key_help: &'static str,
    /// Whether the provider itself stops a machine at a monthly amount.
    pub limits: bool,
    /// Why River Pilot cannot start machines there yet.
    pub unavailable: Option<&'static str>,
}

pub const CATALOG: &[Entry] = &[
    Entry {
        id: "fly",
        name: "Fly Sprites",
        blurb: "Machines that sleep when nothing runs and keep their files.",
        cost: "About $0.06 an hour while a thread works. Runs in Virginia, US.",
        key_url: "https://sprites.dev/account",
        key_help: "Make a token for your organization at sprites.dev.",
        limits: true,
        unavailable: None,
    },
    Entry {
        id: "render",
        name: "Render",
        blurb: "Render Sandboxes, in public beta. They sleep when nothing runs.",
        cost: "About $0.15 an hour while a thread works. Runs in Oregon, US.",
        key_url: "https://dashboard.render.com/settings#api-keys",
        key_help: "Make an API key in your Render account settings.",
        limits: false,
        unavailable: None,
    },
    Entry {
        id: "terminum",
        name: "Terminum",
        blurb: "Virtual machines on Terminum Cloud.",
        cost: "",
        key_url: "",
        key_help: "",
        limits: false,
        unavailable: Some("Terminum has no way for an app to start a machine yet."),
    },
];

pub fn entry(id: &str) -> Option<&'static Entry> {
    CATALOG.iter().find(|entry| entry.id == id)
}

/// How big a machine is. The same three everywhere, so a choice of provider
/// is not also a table of plans.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Size {
    #[default]
    Small,
    Medium,
    Large,
}

impl Size {
    pub const ALL: [Size; 3] = [Size::Small, Size::Medium, Size::Large];

    pub fn cpus(self) -> u32 {
        match self {
            Size::Small => 2,
            Size::Medium => 4,
            Size::Large => 8,
        }
    }

    pub fn memory_gb(self) -> u32 {
        self.cpus() * 2
    }

    pub fn json(self) -> Value {
        json!({"id": self, "cpus": self.cpus(), "memoryGb": self.memory_gb()})
    }
}

/// What to make.
#[derive(Clone, Debug)]
pub struct Order {
    /// The machine's name at the provider.
    pub name: String,
    pub size: Size,
    /// Dollars a month after which the provider stops it, where it can.
    pub limit: Option<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Starting,
    Awake,
    Asleep,
    /// The provider no longer has it.
    Gone,
    Failed,
}

/// An organization or workspace the key reaches.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Account {
    pub id: String,
    pub name: String,
}

/// What a command on a machine did.
#[derive(Clone, Debug, Default)]
pub struct Output {
    pub code: i64,
    pub stdout: String,
    pub stderr: String,
}

/// A refusal or failure at a provider, worded for the user.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Trouble {
    /// The key is wrong, expired, or may not do this.
    Key(String),
    /// The account needs the user: a card, a plan, a limit reached.
    Account {
        said: String,
        url: Option<String>,
    },
    /// The machine or the page it asked for is not there.
    Missing,
    /// A name already in use.
    Taken,
    /// No answer, or one that makes no sense; worth another try.
    Unreachable(String),
    Other(String),
}

impl std::fmt::Display for Trouble {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Trouble::Key(name) => write!(f, "{name} did not accept the key"),
            Trouble::Account { said, .. } | Trouble::Other(said) => f.write_str(said),
            Trouble::Missing => f.write_str("the machine is no longer there"),
            Trouble::Taken => f.write_str("that name is taken"),
            Trouble::Unreachable(name) => write!(f, "{name} did not answer"),
        }
    }
}

impl std::error::Error for Trouble {}

/// The trouble behind `error`, when a provider named one.
pub fn trouble(error: &anyhow::Error) -> Option<&Trouble> {
    error.downcast_ref::<Trouble>()
}

/// One provider with one key and account.
pub trait Provider: Send + Sync {
    /// Makes a machine and returns the provider's id for it once it can run
    /// commands. A machine this fails to finish is deleted again.
    fn create(&self, order: Order) -> BoxFuture<'_, Result<String>>;

    /// The id of the machine named `name`, if the provider has one.
    fn find<'a>(&'a self, name: &'a str) -> BoxFuture<'a, Result<Option<String>>>;

    fn state<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Result<State>>;

    /// Runs shell `script` there, waking the machine when it sleeps.
    fn run<'a>(&'a self, id: &'a str, script: &'a str) -> BoxFuture<'a, Result<Output>>;

    /// Writes a file at absolute `path`, whose folder exists.
    fn put<'a>(&'a self, id: &'a str, path: &'a str, bytes: Vec<u8>) -> BoxFuture<'a, Result<()>>;

    /// Puts it to sleep, keeping its files.
    fn sleep<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Result<()>>;

    /// Deletes it and its files. One that is already gone is deleted.
    fn delete<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Result<()>>;

    /// Whether a machine sleeps under work that nothing outside it watches,
    /// with no way for the machine itself to say it is busy. Such a machine
    /// needs [`Provider::hold`].
    fn needs_holding(&self) -> bool {
        false
    }

    /// Runs shell `script` there, which the provider counts as work for as
    /// long as it runs, even after this computer goes away. Returns when it
    /// ended.
    fn hold<'a>(&'a self, id: &'a str, script: &'a str) -> BoxFuture<'a, Result<()>> {
        let _ = (id, script);
        Box::pin(async { Ok(()) })
    }
}

/// Where each provider's API is, so a test can stand in for it.
#[derive(Clone, Debug)]
pub struct Bases {
    pub fly: String,
    pub render: String,
}

impl Default for Bases {
    fn default() -> Self {
        Self {
            fly: "https://api.sprites.dev/v1".to_owned(),
            render: "https://api.render.com/v1".to_owned(),
        }
    }
}

/// The accounts `key` reaches at `provider`; an error when it reaches none.
pub async fn accounts(
    http: &reqwest::Client,
    bases: &Bases,
    provider: &str,
    key: &str,
) -> Result<Vec<Account>> {
    match provider {
        "fly" => crate::fly::accounts(http, &bases.fly, key).await,
        "render" => crate::render::accounts(http, &bases.render, key).await,
        other => anyhow::bail!("River Pilot cannot start machines at {other}"),
    }
}

pub fn open(
    http: &reqwest::Client,
    bases: &Bases,
    provider: &str,
    key: String,
    account: &Account,
) -> Result<Arc<dyn Provider>> {
    Ok(match provider {
        "fly" => Arc::new(crate::fly::Fly::new(http.clone(), bases.fly.clone(), key)),
        "render" => Arc::new(crate::render::Render::new(
            http.clone(),
            bases.render.clone(),
            key,
            account.id.clone(),
        )),
        other => anyhow::bail!("River Pilot cannot start machines at {other}"),
    })
}

/// Percent-encodes `text` for a query value or a path segment.
pub(crate) fn encode(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                char::from(byte).to_string()
            }
            other => format!("%{other:02X}"),
        })
        .collect()
}
