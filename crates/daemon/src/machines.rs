//! What cloud machines (`river_pilot_machines`) take from the daemon: the
//! builds it installs on hosts and the settings a new one starts with.

use anyhow::Result;
use river_pilot_core::config::Config;
use river_pilot_machines::{Build, Engine};

pub struct Builds;

impl Engine for Builds {
    fn build(&self, platform: &str) -> Result<Build> {
        let daemon = river_pilot_core::flavor::current().installer.daemon_name;
        let builds = crate::ssh::Builds::scan(&crate::install::binaries()?, daemon)?;
        let build = builds.get(platform)?;
        Ok(Build {
            path: build.path.clone(),
            hash: build.hash.clone(),
        })
    }

    fn seed(&self, config: &Config) -> Result<String> {
        crate::install::seed(config)
    }
}
