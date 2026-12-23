//! Connectors: the MCP servers of the work tools a user's company uses
//! (Linear, GitHub, Notion, Basecamp, Jira, …), whose tools River Pilot's
//! agents can read and act through. Each signs in with the server's own
//! OAuth, with a token the user pastes, or not at all.
//!
//! It sits beside the engine as an extension module (`river_pilot_core::modules`):
//! three agent tools, a line of host guidance, and the backend methods its
//! Settings page calls. Nothing here is needed for River Pilot to work: with no
//! connector set up, the tools say so and nothing is sent anywhere.

use std::sync::{Arc, OnceLock};

use anyhow::Result;
use river_pilot_core::{
    app::Core,
    modules::{ClaudeCodeMcp, ExtensionModule, ToolPlugin},
};
use river_pilot_harness::{Class, tools::BoxFuture};
use serde_json::{Value, json};

mod bridge;
mod catalog;
mod mcp;
mod oauth;
mod page;
mod preview;
mod registry;
mod tools;

#[cfg(test)]
mod bridge_tests;
#[cfg(test)]
mod flow_tests;
#[cfg(test)]
mod preview_tests;

pub use registry::Registry;

/// Registers connectors with this process, once, before it opens a store.
pub fn install() -> Result<()> {
    static INSTALLED: OnceLock<Result<(), String>> = OnceLock::new();
    INSTALLED
        .get_or_init(|| {
            river_pilot_core::modules::register(Arc::new(Connectors))
                .map_err(|error| format!("{error:#}"))
        })
        .clone()
        .map_err(anyhow::Error::msg)
}

struct Connectors;

const INSTRUCTIONS: &str = "Connectors: when work involves the user's issue tracker, docs, project management or other work tools (such as Linear, GitHub, Notion, Basecamp or Jira), call connectors to see which the user connected and what each offers; read with connector_read, and act with connector_call only when the task asks for it. A connector that needs signing in is the user's to fix in Settings → Connectors: say so once and carry on.";

impl ExtensionModule for Connectors {
    fn id(&self) -> &'static str {
        "connectors"
    }

    fn label(&self) -> &'static str {
        "Connectors"
    }

    fn tools(&self) -> Vec<Arc<dyn ToolPlugin>> {
        vec![
            Arc::new(tools::List),
            Arc::new(tools::Read),
            Arc::new(tools::Call),
        ]
    }

    fn host_instructions(&self) -> Option<&'static str> {
        Some(INSTRUCTIONS)
    }

    fn backend_methods(&self) -> &'static [&'static str] {
        registry::METHODS
    }

    fn peer_backend_methods(&self) -> &'static [&'static str] {
        registry::PEER_METHODS
    }

    fn backend<'a>(
        &'a self,
        core: &'a Core,
        method: &'a str,
        params: Value,
    ) -> BoxFuture<'a, Result<Value>> {
        Box::pin(registry::backend(core, method, params))
    }

    fn claude_code_mcp<'a>(
        &'a self,
        core: &'a Core,
        thread_id: &'a str,
        read_only: bool,
    ) -> BoxFuture<'a, Result<Option<ClaudeCodeMcp>>> {
        Box::pin(claude_code_mcp(core, thread_id, read_only))
    }
}

/// The connectors server for a Claude Code thread, while any connector is
/// on. Reads run without asking, as in other threads; a change does too
/// when Agent › Permissions asks for nothing, and otherwise Claude Code's
/// own permissions decide.
async fn claude_code_mcp(
    core: &Core,
    thread_id: &str,
    read_only: bool,
) -> Result<Option<ClaudeCodeMcp>> {
    let registry = Registry::of(core);
    if !registry.any_enabled() {
        return Ok(None);
    }
    let bridge = registry.bridge().await?;
    let secret = bridge.grant(thread_id, read_only);
    let mut allowed_tools = vec![tools::LIST.to_owned(), tools::READ.to_owned()];
    if !read_only
        && !core
            .state
            .config
            .lock()
            .policy
            .needs_approval(Class::External)
    {
        allowed_tools.push(tools::CALL.to_owned());
    }
    Ok(Some(ClaudeCodeMcp {
        name: bridge::NAME.to_owned(),
        config: json!({
            "type": "http",
            "url": bridge.url,
            "headers": { "Authorization": format!("Bearer {secret}") },
        }),
        allowed_tools,
    }))
}
