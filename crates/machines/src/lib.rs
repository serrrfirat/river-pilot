//! Cloud machines: computers River Pilot starts for the user, at a provider
//! they chose and with their own account, to run threads on. Each becomes an
//! ordinary linked host, sleeps when nothing runs there, and wakes when a
//! message goes to one of its threads.
//!
//! It sits beside the engine as an extension module (`river_pilot_core::modules`).
//! Nothing here is needed for River Pilot to work: with no provider
//! connected, nothing is sent anywhere.

use std::{
    path::Path,
    sync::{Arc, OnceLock},
};

use anyhow::{Context, Result};
use river_pilot_core::{
    app::Core,
    modules::{ExtensionModule, ToolPlugin},
};
use river_pilot_harness::tools::BoxFuture;
use serde_json::Value;

mod awake;
mod fly;
mod http;
mod links;
mod provider;
mod registry;
mod render;
mod setup;
mod tools;

#[cfg(test)]
mod flow_tests;

pub use registry::Registry;
pub use setup::{Build, Engine};

static ENGINE: OnceLock<Arc<dyn Engine>> = OnceLock::new();

/// Registers cloud machines with this process, once, before it opens a
/// store. `engine` is the daemon's own part.
pub fn install(engine: Arc<dyn Engine>) -> Result<()> {
    static INSTALLED: OnceLock<Result<(), String>> = OnceLock::new();
    INSTALLED
        .get_or_init(|| {
            let _ = ENGINE.set(engine);
            river_pilot_core::modules::register(Arc::new(Machines))
                .map_err(|error| format!("{error:#}"))
        })
        .clone()
        .map_err(anyhow::Error::msg)
}

pub(crate) fn engine() -> Result<Arc<dyn Engine>> {
    ENGINE
        .get()
        .cloned()
        .context("Cloud machines are not set up in this process")
}

struct Machines;

impl ExtensionModule for Machines {
    fn id(&self) -> &'static str {
        "machines"
    }

    fn label(&self) -> &'static str {
        "Cloud machines"
    }

    fn tools(&self) -> Vec<Arc<dyn ToolPlugin>> {
        vec![Arc::new(tools::Machines)]
    }

    fn backend_methods(&self) -> &'static [&'static str] {
        registry::METHODS
    }

    fn backend<'a>(
        &'a self,
        core: &'a Core,
        method: &'a str,
        params: Value,
    ) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move { registry::backend(Registry::of(core)?, method, params).await })
    }

    fn on_core_start(&self, core: &Core) {
        // On the user's computer: what became of the machines meanwhile.
        if tokio::runtime::Handle::try_current().is_ok()
            && let Ok(registry) = Registry::of(core)
        {
            registry.look_after();
        }
    }

    fn on_agent_activity(&self, core: &Core) {
        awake::activity(core);
    }

    fn before_host_call<'a>(&'a self, core: &'a Core, host: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            let registry = Registry::of(core)?;
            match registry.named(host) {
                Some(name) => registry.wake(&name).await,
                None => Ok(()),
            }
        })
    }

    fn on_clear_local_history(&self, root: &Path, keep_host_identity: bool) -> Result<()> {
        if keep_host_identity {
            return Ok(());
        }
        registry::forget(root)
    }
}
