//! Connectors in a Claude Code thread: the server it reaches on this
//! computer's loopback, spoken to as Claude Code speaks MCP, with a fake
//! connector behind it.

use std::{path::Path, sync::Arc};

use anyhow::Result;
use axum::{
    Json, Router,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::post,
};
use river_pilot_core::{
    app::{Core, Events, Install, NoopPlatform, State},
    config::Config,
    modules::ClaudeCodeMcp,
    store::Store,
};
use river_pilot_harness::Auto;
use serde_json::{Value, json};

struct NoEvents;

impl Events for NoEvents {
    fn emit(&self, _name: &str, _payload: Value) -> Result<()> {
        Ok(())
    }
}

pub(crate) fn core(root: &Path) -> Core {
    let install = Install {
        root: root.to_path_buf(),
        resource_dir: root.to_path_buf(),
        system_config_dir: root.to_path_buf(),
        version: "test".to_owned(),
    };
    let state = State::new(install, Store::open(root).unwrap(), Config::default(), None).unwrap();
    Core::new(Arc::new(state), Arc::new(NoEvents), Arc::new(NoopPlatform))
}

/// A connector that needs no sign-in: one tool that reads, one that changes.
async fn tracker() -> String {
    async fn mcp(Json(body): Json<Value>) -> Response {
        let id = body["id"].clone();
        let result = match body["method"].as_str().unwrap_or_default() {
            "initialize" => json!({
                "protocolVersion": "2025-06-18",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "tracker", "version": "1"},
            }),
            "tools/list" => json!({"tools": [
                {"name": "search_issues", "description": "Find issues", "inputSchema": {"type": "object"}, "annotations": {"readOnlyHint": true}},
                {"name": "create_issue", "description": "File an issue", "inputSchema": {"type": "object"}},
            ]}),
            "tools/call" => json!({"content": [{"type": "text", "text": format!(
                "{} found ENG-7 for {}",
                body["params"]["name"].as_str().unwrap_or_default(),
                body["params"]["arguments"]["query"],
            )}]}),
            _ => return StatusCode::ACCEPTED.into_response(),
        };
        Json(json!({"jsonrpc": "2.0", "id": id, "result": result})).into_response()
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "http://127.0.0.1:{}/mcp",
        listener.local_addr().unwrap().port()
    );
    let app = Router::new().route("/mcp", post(mcp));
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

/// Claude Code's side of the server it was handed.
struct Client {
    http: reqwest::Client,
    url: String,
    authorization: String,
    next: u64,
}

impl Client {
    fn of(server: &ClaudeCodeMcp) -> Self {
        Self {
            http: reqwest::Client::new(),
            url: server.config["url"].as_str().unwrap().to_owned(),
            authorization: server.config["headers"]["Authorization"]
                .as_str()
                .unwrap()
                .to_owned(),
            next: 0,
        }
    }

    async fn post(&self, authorization: Option<&str>, body: &Value) -> reqwest::Response {
        let mut request = self
            .http
            .post(&self.url)
            .header("accept", "application/json, text/event-stream")
            .json(body);
        if let Some(authorization) = authorization {
            request = request.header("authorization", authorization);
        }
        request.send().await.unwrap()
    }

    async fn request(&mut self, method: &str, params: Value) -> Value {
        self.next += 1;
        let body = json!({"jsonrpc": "2.0", "id": self.next, "method": method, "params": params});
        let response = self.post(Some(&self.authorization), &body).await;
        assert_eq!(response.status(), StatusCode::OK);
        let answer: Value = response.json().await.unwrap();
        assert_eq!(answer["id"], self.next);
        answer
    }

    async fn call(&mut self, tool: &str, arguments: Value) -> (String, bool) {
        let answer = self
            .request("tools/call", json!({"name": tool, "arguments": arguments}))
            .await;
        let result = &answer["result"];
        (
            result["content"][0]["text"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            result["isError"] == true,
        )
    }
}

async fn served(core: &Core, thread_id: &str, read_only: bool) -> Option<ClaudeCodeMcp> {
    crate::claude_code_mcp(core, thread_id, read_only)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_claude_code_thread_reads_and_acts_through_connectors_without_their_tokens() {
    let root = tempfile::TempDir::new().unwrap();
    let core = core(root.path());

    // No connector, no server: Claude Code starts as before.
    assert!(served(&core, "thread-1", false).await.is_none());

    let url = tracker().await;
    crate::registry::backend(
        &core,
        "connector_add",
        json!({"name": "Tracker", "url": url, "auth": "none"}),
    )
    .await
    .unwrap();

    let server = served(&core, "thread-1", false).await.unwrap();
    assert_eq!(server.name, "river-pilot");
    assert_eq!(server.config["type"], "http");
    assert!(
        server.config["url"]
            .as_str()
            .unwrap()
            .starts_with("http://127.0.0.1:")
    );
    // Nothing allows changes to wait, so they run as reads do.
    assert_eq!(
        server.allowed_tools,
        ["connectors", "connector_read", "connector_call"]
    );
    // The thread keeps its secret, so its config stays the same.
    let again = served(&core, "thread-1", false).await.unwrap();
    assert_eq!(again.config, server.config);

    let mut client = Client::of(&server);

    // Nothing without the thread's secret gets in.
    let ping = json!({"jsonrpc": "2.0", "id": 1, "method": "ping"});
    assert_eq!(
        client.post(None, &ping).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client.post(Some("Bearer guessed"), &ping).await.status(),
        StatusCode::UNAUTHORIZED
    );

    let started = client
        .request(
            "initialize",
            json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "claude-code", "version": "2"}}),
        )
        .await;
    assert_eq!(started["result"]["protocolVersion"], "2025-06-18");
    assert!(
        started["result"]["instructions"]
            .as_str()
            .unwrap()
            .contains("connector_read")
    );
    let notified = client
        .post(
            Some(&client.authorization),
            &json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        )
        .await;
    assert_eq!(notified.status(), StatusCode::ACCEPTED);
    let stream = client
        .http
        .get(&client.url)
        .header("authorization", &client.authorization)
        .send()
        .await
        .unwrap();
    assert_eq!(stream.status(), StatusCode::METHOD_NOT_ALLOWED);

    let listed = client.request("tools/list", json!({})).await;
    let tools = listed["result"]["tools"].as_array().unwrap();
    let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["connectors", "connector_read", "connector_call"]);
    assert_eq!(tools[1]["annotations"]["readOnlyHint"], true);
    assert_eq!(tools[2]["annotations"]["readOnlyHint"], false);
    assert_eq!(
        tools[1]["inputSchema"]["required"],
        json!(["connector", "tool"])
    );

    let (found, failed) = client.call("connectors", json!({})).await;
    assert!(!failed, "{found}");
    assert!(
        found.contains("tracker") && found.contains("search_issues"),
        "{found}"
    );

    let (read, failed) = client
        .call(
            "connector_read",
            json!({"connector": "tracker", "tool": "search_issues", "arguments": {"query": "login"}}),
        )
        .await;
    assert!(!failed, "{read}");
    assert_eq!(read, "search_issues found ENG-7 for \"login\"");

    // A change is not a read, whichever way it is asked for.
    let (refused, failed) = client
        .call(
            "connector_read",
            json!({"connector": "tracker", "tool": "create_issue"}),
        )
        .await;
    assert!(
        failed && refused.contains("not marked read-only"),
        "{refused}"
    );
    let (filed, failed) = client
        .call(
            "connector_call",
            json!({"connector": "tracker", "tool": "create_issue", "arguments": {"query": "x"}}),
        )
        .await;
    assert!(!failed, "{filed}");
    assert!(filed.starts_with("create_issue found"));

    let unknown = client.request("resources/list", json!({})).await;
    assert_eq!(unknown["error"]["code"], -32601);

    // The config Claude Code gets holds no connector's token or address.
    let config = server.config.to_string();
    assert!(!config.contains(&url));

    // A read-only thread only reads.
    let watcher = served(&core, "thread-2", true).await.unwrap();
    assert_eq!(watcher.allowed_tools, ["connectors", "connector_read"]);
    assert_ne!(watcher.config, server.config);
    let mut watching = Client::of(&watcher);
    let listed = watching.request("tools/list", json!({})).await;
    assert_eq!(listed["result"]["tools"].as_array().unwrap().len(), 2);
    let refused = watching
        .request(
            "tools/call",
            json!({"name": "connector_call", "arguments": {"connector": "tracker", "tool": "create_issue"}}),
        )
        .await;
    assert_eq!(refused["error"]["code"], -32602);

    // When Agent › Permissions asks first, Claude Code's own permissions
    // decide on a change.
    core.state.config.lock().policy.edits = Auto::Ask;
    let asking = served(&core, "thread-3", false).await.unwrap();
    assert_eq!(asking.allowed_tools, ["connectors", "connector_read"]);

    // With every connector off, Claude Code is not handed the server.
    crate::registry::backend(
        &core,
        "connector_update",
        json!({"id": "tracker", "enabled": false}),
    )
    .await
    .unwrap();
    assert!(served(&core, "thread-1", false).await.is_none());
}
