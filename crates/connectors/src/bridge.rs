//! Connectors for threads that run on the user's own Claude Code, which
//! takes MCP servers rather than River Pilot's tools: a small MCP server on
//! this computer's loopback that serves the same three tools (`tools`).
//!
//! Each thread gets a secret of its own, which its Claude Code sends as a
//! bearer token, so the server knows which thread calls and nothing else on
//! this computer can call it. Sign-ins and tokens stay in River Pilot: the
//! server runs the tools here, as a thread's own tool calls would.

use std::{collections::HashMap, net::Ipv4Addr, sync::Arc};

use anyhow::{Context, Result};
use axum::{
    Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use parking_lot::Mutex;
use river_pilot_core::{
    app::Core,
    modules::{ToolContext, ToolPlugin},
};
use river_pilot_harness::Class;
use serde_json::{Value, json};

use crate::tools;

/// The server's name in Claude Code, whose tools are then
/// `mcp__river-pilot__connector_read` and so on.
pub const NAME: &str = "river-pilot";

/// Protocol versions this server speaks; a client asking for another gets
/// the first.
const PROTOCOLS: [&str; 4] = ["2025-06-18", "2025-11-25", "2025-03-26", "2024-11-05"];

struct Grant {
    thread_id: String,
    read_only: bool,
}

/// The running server.
pub struct Bridge {
    /// Where Claude Code reaches it.
    pub url: String,
    core: Core,
    /// The thread each secret speaks for.
    grants: Mutex<HashMap<String, Grant>>,
}

/// Starts the server on a free loopback port.
pub async fn start(core: Core) -> Result<Arc<Bridge>> {
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .context("Could not listen on this computer's loopback for Claude Code")?;
    let port = listener.local_addr()?.port();
    let bridge = Arc::new(Bridge {
        url: format!("http://127.0.0.1:{port}/mcp"),
        core,
        grants: Mutex::new(HashMap::new()),
    });
    let app = Router::new()
        .route("/mcp", post(answer).get(not_allowed).delete(not_allowed))
        .with_state(bridge.clone());
    tokio::spawn(async move {
        if let Err(error) = axum::serve(listener, app).await {
            tracing::warn!(error = %error, "the connectors server for Claude Code stopped");
        }
    });
    Ok(bridge)
}

impl Bridge {
    /// The secret `thread_id`'s Claude Code sends: the same for the thread
    /// as long as River Pilot runs, so its config file stays put.
    pub fn grant(&self, thread_id: &str, read_only: bool) -> String {
        let mut grants = self.grants.lock();
        if let Some((secret, grant)) = grants
            .iter_mut()
            .find(|(_, grant)| grant.thread_id == thread_id)
        {
            grant.read_only = read_only;
            return secret.clone();
        }
        let secret = river_pilot_core::loopback::random_secret();
        grants.insert(
            secret.clone(),
            Grant {
                thread_id: thread_id.to_owned(),
                read_only,
            },
        );
        secret
    }

    /// The thread a request speaks for, from its bearer secret.
    fn caller(&self, headers: &HeaderMap) -> Option<(String, bool)> {
        let secret = headers
            .get(header::AUTHORIZATION)?
            .to_str()
            .ok()?
            .strip_prefix("Bearer ")?
            .trim();
        self.grants
            .lock()
            .get(secret)
            .map(|grant| (grant.thread_id.clone(), grant.read_only))
    }
}

/// The tools a thread's Claude Code sees: a read-only thread only reads.
fn offered(read_only: bool) -> Vec<&'static dyn ToolPlugin> {
    let mut offered: Vec<&'static dyn ToolPlugin> = vec![&tools::List, &tools::Read];
    if !read_only {
        offered.push(&tools::Call);
    }
    offered
}

fn listed(read_only: bool) -> Value {
    let tools: Vec<Value> = offered(read_only)
        .into_iter()
        .map(|tool| {
            let spec = tool.spec();
            json!({
                "name": spec.name,
                "description": spec.description,
                "inputSchema": spec.parameters,
                "annotations": {
                    "readOnlyHint": spec.class == Class::Read,
                    "openWorldHint": true,
                },
            })
        })
        .collect();
    json!({ "tools": tools })
}

fn initialized(params: &Value) -> Value {
    let asked = params["protocolVersion"].as_str().unwrap_or_default();
    let version = PROTOCOLS
        .iter()
        .find(|known| **known == asked)
        .unwrap_or(&PROTOCOLS[0]);
    json!({
        "protocolVersion": version,
        "capabilities": { "tools": {} },
        "serverInfo": { "name": NAME, "title": "River Pilot connectors", "version": env!("CARGO_PKG_VERSION") },
        "instructions": crate::INSTRUCTIONS,
    })
}

async fn called(
    bridge: &Bridge,
    thread_id: &str,
    read_only: bool,
    params: &Value,
) -> Result<Value, (i64, String)> {
    let name = params["name"].as_str().unwrap_or_default();
    let Some(tool) = offered(read_only)
        .into_iter()
        .find(|tool| tool.spec().name == name)
    else {
        return Err((-32602, format!("Unknown tool: {name}")));
    };
    let arguments = match &params["arguments"] {
        Value::Null => json!({}),
        arguments => arguments.clone(),
    };
    let context = ToolContext {
        core: &bridge.core,
        thread_id,
        input_id: None,
    };
    let (text, failed) = match tool.execute(context, arguments).await {
        Ok(Value::String(text)) => (text, false),
        Ok(value) => (
            serde_json::to_string_pretty(&value).unwrap_or_default(),
            false,
        ),
        Err(error) => (format!("{error:#}"), true),
    };
    Ok(json!({
        "content": [{ "type": "text", "text": text }],
        "isError": failed,
    }))
}

async fn answer(State(bridge): State<Arc<Bridge>>, headers: HeaderMap, body: Bytes) -> Response {
    let Some((thread_id, read_only)) = bridge.caller(&headers) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let Ok(message) = serde_json::from_slice::<Value>(&body) else {
        return reply(&Value::Null, Err((-32700, "Parse error".to_owned())));
    };
    // A notification, or the client's answer to a request: nothing to say.
    let (Some(method), Some(id)) = (message["method"].as_str(), message.get("id")) else {
        return if message.is_object() {
            StatusCode::ACCEPTED.into_response()
        } else {
            reply(&Value::Null, Err((-32600, "Invalid Request".to_owned())))
        };
    };
    let result = match method {
        "initialize" => Ok(initialized(&message["params"])),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(listed(read_only)),
        "tools/call" => called(&bridge, &thread_id, read_only, &message["params"]).await,
        _ => Err((-32601, format!("Method not found: {method}"))),
    };
    reply(id, result)
}

fn reply(id: &Value, result: Result<Value, (i64, String)>) -> Response {
    let body = match result {
        Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        Err((code, message)) => {
            json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
        }
    };
    (
        [(header::CONTENT_TYPE, "application/json")],
        body.to_string(),
    )
        .into_response()
}

/// This server sends nothing unasked, so it opens no event stream, and it
/// keeps no sessions to end.
async fn not_allowed() -> StatusCode {
    StatusCode::METHOD_NOT_ALLOWED
}
