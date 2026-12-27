//! The other end: River Pilot on a cloud machine keeps the machine awake
//! while a thread works there, whether or not the user's computer is on.
//! With no thread at work it does nothing, and the provider's own idle timer
//! puts the machine to sleep.

use std::{path::Path, sync::OnceLock, time::Duration};

use anyhow::Result;
use parking_lot::Mutex;
use river_pilot_core::app::Core;
use serde_json::Value;

use crate::setup::{AWAKE, MARK};

/// How often it says so again, and how long Fly believes it each time.
const EVERY: Duration = Duration::from_secs(90);
const LEASE: &str = "4m";

/// How long that may take to say.
const CALL: Duration = Duration::from_secs(20);

/// The provider of the machine this process runs on, if it is one.
fn provider(root: &Path) -> Option<&'static str> {
    static MACHINE: OnceLock<Option<String>> = OnceLock::new();
    MACHINE
        .get_or_init(|| {
            let mark = std::fs::read(root.join(MARK)).ok()?;
            let mark: Value = serde_json::from_slice(&mark).ok()?;
            mark["provider"].as_str().map(str::to_owned)
        })
        .as_deref()
}

/// Keeps this machine awake from now until no thread works on it.
pub fn activity(core: &Core) {
    static KEEPING: Mutex<bool> = Mutex::new(false);
    let Some(provider) = provider(&core.state.root) else {
        return;
    };
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let mut keeping = KEEPING.lock();
    if *keeping || !working(core) {
        return;
    }
    *keeping = true;
    drop(keeping);
    let core = core.clone();
    runtime.spawn(async move {
        loop {
            if let Err(error) = stay(&core.state.root, provider).await {
                tracing::warn!(error = %format!("{error:#}"), "keeping this machine awake");
            }
            tokio::time::sleep(EVERY).await;
            let mut keeping = KEEPING.lock();
            if !working(&core) {
                *keeping = false;
                return;
            }
        }
    });
}

fn working(core: &Core) -> bool {
    core.state
        .reader
        .lock()
        .own_agent_working()
        .unwrap_or_else(|error| {
            tracing::warn!(error = %format!("{error:#}"), "reading whether a thread works");
            false
        })
}

/// Says once that a thread works: a file for whoever holds the machine open
/// from outside, and on Fly the machine's own word to its host.
async fn stay(root: &Path, provider: &str) -> Result<()> {
    std::fs::write(root.join(AWAKE), b"")?;
    if provider == "fly" {
        let mut lease = river_pilot_harness::environment::grouped("sprite-env").await?;
        lease.args(["keep-awake", "--for", LEASE]);
        let output = lease
            .output(Some(CALL), river_pilot_process::Leftovers::Kill)
            .await?;
        anyhow::ensure!(
            output.status.success(),
            "sprite-env keep-awake: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(())
}
