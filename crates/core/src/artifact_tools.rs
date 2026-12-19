//! An artifact's page reading through the user's connectors: the work tools
//! (Linear, GitHub, Notion, …) the user connected in Settings › Connectors.
//! A page lists them (`connectors`) and runs the tools their servers mark
//! read-only (`connector_read`), the same tools a thread's agent reads
//! with, so a page can show live issues or docs and change nothing.
//!
//! The window asks the user before a page's first read (`HtmlPreview`);
//! here each artifact is held to a rate, agents are refused (they have the
//! tools themselves), and a thread whose agent may not use them cannot
//! lend them to its pages. Nothing is stored.

use std::{
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail, ensure};
use parking_lot::Mutex;
use river_pilot_harness::Class;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{app::Core, artifact_model::Rate, modules::ToolPlugin};

/// The tools a page may run: they read and change nothing.
pub const PAGE_TOOLS: [&str; 2] = ["connectors", "connector_read"];
/// Most reads one artifact makes in a minute.
pub const PER_MINUTE: usize = 30;
/// Longest a read waits for its connector.
pub const TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
struct Use {
    id: String,
    tool: String,
    #[serde(default)]
    arguments: Value,
}

static RATE: LazyLock<Mutex<Rate>> = LazyLock::new(Mutex::default);

/// Runs `input.tool` for the page of artifact `input.id` in thread `owner`.
pub(crate) async fn artifact_tool(core: &Core, owner: &str, input: &Value) -> Result<Value> {
    run(core, owner, input, crate::modules::tool).await
}

/// `artifact_tool`, with the tools found by `lookup`.
pub(crate) async fn run(
    core: &Core,
    owner: &str,
    input: &Value,
    lookup: impl Fn(&str) -> Option<Arc<dyn ToolPlugin>>,
) -> Result<Value> {
    let call: Use = serde_json::from_value(input.clone())
        .context("A read is {id, tool, arguments}")?;
    ensure!(
        PAGE_TOOLS.contains(&call.tool.as_str()),
        "A page reads with {}, not {}",
        PAGE_TOOLS.join(" or "),
        call.tool
    );
    let arguments = match call.arguments {
        Value::Null => json!({}),
        Value::Object(_) => call.arguments,
        _ => bail!("arguments must be an object"),
    };
    let thread = {
        let store = core.state.store.lock();
        store
            .owned("artifacts", owner, &json!({"id": call.id}))?
            .context("Artifact not found in this thread")?;
        store.thread(owner)?
    };
    // A page reads no more than its thread's agent may.
    let restricted = crate::memory_agent::is_agent(&thread)
        || thread.published.is_some()
        || crate::modules::session_profile(core, &thread)
            .is_some_and(|profile| profile.isolated || profile.allowed_builtin_tools.is_some());
    ensure!(
        !restricted,
        "This thread's agent cannot read connectors, so neither can its pages"
    );
    let plugin = lookup(&call.tool)
        .filter(|plugin| plugin.spec().class == Class::Read)
        .context("Connectors are not set up on this computer: the user adds them in Settings → Connectors")?;
    ensure!(
        RATE.lock().admit(&call.id, Instant::now(), PER_MINUTE),
        "This page read {PER_MINUTE} times in the last minute; wait a moment and read again"
    );
    let context = crate::modules::ToolContext {
        core,
        thread_id: owner,
        input_id: None,
    };
    tokio::time::timeout(TIMEOUT, plugin.execute(context, arguments))
        .await
        .map_err(|_| anyhow::anyhow!("The connector took more than {}s", TIMEOUT.as_secs()))?
}
