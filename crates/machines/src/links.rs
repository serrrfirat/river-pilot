//! How a machine is linked: the engine's own way, or a test's stand-in.

use anyhow::Result;
use river_pilot_core::{
    app::Core,
    machines::{self, Endpoint},
};
use river_pilot_harness::tools::BoxFuture;

pub trait Links: Send + Sync {
    /// This computer's own endpoint, which a machine lets in.
    fn own_endpoint<'a>(&'a self, core: &'a Core) -> BoxFuture<'a, Result<String>>;
    fn link<'a>(
        &'a self,
        core: &'a Core,
        name: &'a str,
        endpoint: &'a Endpoint,
    ) -> BoxFuture<'a, Result<()>>;
    /// Says where a linked machine is now, and dials it there.
    fn route<'a>(
        &'a self,
        core: &'a Core,
        name: &'a str,
        endpoint: &'a Endpoint,
    ) -> BoxFuture<'a, Result<()>>;
    fn unlink<'a>(&'a self, core: &'a Core, name: &'a str) -> BoxFuture<'a, Result<()>>;
    fn redial(&self, core: &Core, name: &str) -> Result<()>;
    /// The names of every host there is a link to.
    fn names(&self) -> Result<Vec<String>>;
    /// Makes `host` what "Run in cloud" means; an empty one unsets it.
    fn set_cloud<'a>(&'a self, core: &'a Core, host: &'a str) -> BoxFuture<'a, Result<()>>;
    fn connected(&self, core: &Core, host: &str) -> bool;
    /// How many threads run on `host`, and how many work now.
    fn threads(&self, core: &Core, host: &str) -> Result<(usize, usize)>;
}

/// The engine's links.
pub struct Iroh;

impl Links for Iroh {
    fn own_endpoint<'a>(&'a self, core: &'a Core) -> BoxFuture<'a, Result<String>> {
        Box::pin(machines::own_endpoint(core))
    }

    fn link<'a>(
        &'a self,
        core: &'a Core,
        name: &'a str,
        endpoint: &'a Endpoint,
    ) -> BoxFuture<'a, Result<()>> {
        Box::pin(machines::link(core, name, endpoint))
    }

    fn route<'a>(
        &'a self,
        core: &'a Core,
        name: &'a str,
        endpoint: &'a Endpoint,
    ) -> BoxFuture<'a, Result<()>> {
        Box::pin(machines::route(core, name, endpoint))
    }

    fn unlink<'a>(&'a self, core: &'a Core, name: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(machines::unlink(core, name))
    }

    fn redial(&self, core: &Core, name: &str) -> Result<()> {
        machines::redial(core, name)
    }

    fn names(&self) -> Result<Vec<String>> {
        let hosts = river_pilot_core::config::Hosts::load()?;
        Ok(hosts.hosts.into_iter().map(|host| host.name).collect())
    }

    fn set_cloud<'a>(&'a self, core: &'a Core, host: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(machines::set_cloud(core, host))
    }

    fn connected(&self, core: &Core, host: &str) -> bool {
        machines::connected(core, host)
    }

    fn threads(&self, core: &Core, host: &str) -> Result<(usize, usize)> {
        machines::threads_on(core, host)
    }
}
