//! The agent's side: three tools that reach every connector, so a thread's
//! tool list stays the same however many connectors there are and whatever
//! they offer.
//!
//! - `connectors` lists the connectors and, for one, its tools and their
//!   parameters.
//! - `connector_read` runs a tool its server marks read-only; it never
//!   waits for approval.
//! - `connector_call` runs any tool; it reaches outside this computer, so it
//!   waits for approval as other outside actions do.

use std::time::Duration;

use anyhow::{Context, Result, bail};
use river_pilot_core::modules::{ToolContext, ToolPlugin};
use river_pilot_harness::{Class, Spec, tools::BoxFuture};
use serde_json::{Value, json};

use crate::mcp;
use crate::registry::{Phase, Registry};

pub const LIST: &str = "connectors";
pub const READ: &str = "connector_read";
pub const CALL: &str = "connector_call";

/// How long listing connectors waits for ones still connecting.
const LIST_WAIT: Duration = Duration::from_secs(20);

/// Longest tool result handed to a model, in characters.
const MAX_RESULT: usize = 60_000;

pub struct List;
pub struct Read;
pub struct Call;

fn call_parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "connector": {"type": "string", "description": "The connector's id, from connectors."},
            "tool": {"type": "string", "description": "The tool's name, from connectors(connector=…)."},
            "arguments": {"type": "object", "description": "The tool's arguments, as its input schema describes."},
        },
        "required": ["connector", "tool"],
        "additionalProperties": false,
    })
}

impl ToolPlugin for List {
    fn spec(&self) -> Spec {
        Spec {
            name: LIST.to_owned(),
            description: "List the work tools the user connected River Pilot to (such as Linear, GitHub, Notion, Basecamp or Jira) and what each offers. Without connector: every connector and its tool names. With connector: that connector's tools with their input schemas; query narrows them by name or description.".to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "connector": {"type": "string", "description": "A connector's id or name, to see its tools in full."},
                    "query": {"type": "string", "description": "Only tools whose name or description contains this."},
                },
                "additionalProperties": false,
            }),
            class: Class::Read,
        }
    }

    fn execute<'a>(
        &'a self,
        ctx: ToolContext<'a>,
        arguments: Value,
    ) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move {
            let registry = Registry::of(ctx.core);
            let query = arguments["query"]
                .as_str()
                .map(str::trim)
                .filter(|query| !query.is_empty())
                .map(str::to_lowercase);
            let matches = |name: &str, description: &str| {
                query.as_ref().is_none_or(|query| {
                    name.to_lowercase().contains(query)
                        || description.to_lowercase().contains(query)
                })
            };
            if let Some(name) = arguments["connector"]
                .as_str()
                .filter(|n| !n.trim().is_empty())
            {
                let id = registry.find(name)?;
                let all = registry.usable(LIST_WAIT).await;
                let (_, label, phase, tools) = all
                    .into_iter()
                    .find(|(found, ..)| *found == id)
                    .context("The connector went away")?;
                ensure_usable(&label, phase)?;
                let tools: Vec<Value> = tools
                    .iter()
                    .filter(|tool| matches(&tool.name, &tool.description))
                    .map(|tool| {
                        json!({
                            "name": tool.name,
                            "description": tool.description,
                            "readOnly": tool.read_only,
                            "inputSchema": tool.schema,
                        })
                    })
                    .collect();
                return Ok(json!({"connector": id, "name": label, "tools": tools}));
            }
            let connectors: Vec<Value> = registry
                .usable(LIST_WAIT)
                .await
                .into_iter()
                .map(|(id, name, phase, tools)| {
                    let names: Vec<&str> = tools
                        .iter()
                        .filter(|tool| matches(&tool.name, &tool.description))
                        .map(|tool| tool.name.as_str())
                        .collect();
                    json!({
                        "connector": id,
                        "name": name,
                        "state": phase_text(phase),
                        "tools": names,
                    })
                })
                .collect();
            if connectors.is_empty() {
                return Ok(json!({
                    "connectors": [],
                    "note": "No connectors are set up. The user adds them in Settings → Connectors.",
                }));
            }
            Ok(json!({"connectors": connectors}))
        })
    }
}

fn phase_text(phase: Phase) -> &'static str {
    match phase {
        Phase::Connected => "connected",
        Phase::SignedOut => "needs the user to sign in",
        Phase::SigningIn => "the user is signing in",
        Phase::Connecting => "still connecting",
        Phase::Failed => "not reachable",
        Phase::Off => "turned off",
    }
}

fn ensure_usable(name: &str, phase: Phase) -> Result<()> {
    match phase {
        Phase::Connected => Ok(()),
        Phase::SignedOut | Phase::SigningIn => bail!(crate::registry::NeedsSignIn(name.to_owned())),
        Phase::Connecting => bail!("{name} is still connecting. Try again shortly."),
        Phase::Failed => bail!("{name} is not reachable right now."),
        Phase::Off => bail!("{name} is turned off in Settings → Connectors."),
    }
}

async fn run(ctx: &ToolContext<'_>, arguments: &Value, read_only: bool) -> Result<Value> {
    let registry = Registry::of(ctx.core);
    let connector = arguments["connector"]
        .as_str()
        .context("Name a connector")?;
    let tool = arguments["tool"].as_str().context("Name a tool")?;
    let id = registry.find(connector)?;
    let info = registry.tool(&id, tool).await?;
    if read_only && !info.read_only {
        bail!(
            "{tool} is not marked read-only by its server. Use connector_call for it, which asks the user first when they want to approve actions."
        );
    }
    let arguments = match &arguments["arguments"] {
        Value::Null => json!({}),
        Value::Object(_) => arguments["arguments"].clone(),
        _ => bail!("arguments must be an object"),
    };
    let result = registry
        .rpc(
            &id,
            "tools/call",
            json!({"name": tool, "arguments": arguments}),
        )
        .await?;
    let mut text = mcp::tool_text(&result);
    if text.chars().count() > MAX_RESULT {
        text = text.chars().take(MAX_RESULT).collect();
        text.push_str("\n\n[cut: the result was longer; ask for less, such as a smaller page]");
    }
    if result["isError"].as_bool() == Some(true) {
        bail!("{text}");
    }
    Ok(Value::String(text))
}

impl ToolPlugin for Read {
    fn spec(&self) -> Spec {
        Spec {
            name: READ.to_owned(),
            description: "Run a connector tool its server marks read-only (readOnly in connectors), such as reading an issue or searching docs. It changes nothing, so it never waits for approval.".to_owned(),
            parameters: call_parameters(),
            class: Class::Read,
        }
    }

    fn execute<'a>(
        &'a self,
        ctx: ToolContext<'a>,
        arguments: Value,
    ) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move { run(&ctx, &arguments, true).await })
    }
}

impl ToolPlugin for Call {
    fn spec(&self) -> Spec {
        Spec {
            name: CALL.to_owned(),
            description: "Run any connector tool, such as creating an issue or posting a comment. It acts in the user's account outside this computer, so it waits for approval when the user approves actions; prefer connector_read for reads.".to_owned(),
            parameters: call_parameters(),
            class: Class::External,
        }
    }

    fn execute<'a>(
        &'a self,
        ctx: ToolContext<'a>,
        arguments: Value,
    ) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move { run(&ctx, &arguments, false).await })
    }
}
