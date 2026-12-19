#![cfg(unix)]
#![allow(
    clippy::disallowed_methods,
    reason = "integration tests run a real daemon and local sockets directly"
)]

//! Settings → Connectors over a real daemon's control socket: a connector
//! that needs no sign-in connects on its own, one with OAuth signs in
//! through the browser's redirect, and neither ever shows a token.

use std::{collections::HashMap, sync::Arc, time::Duration};

use anyhow::{Context, Result, bail, ensure};
use axum::{
    Form, Json, Router,
    extract::{Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
};
use common::run;
use parking_lot::Mutex;
use river_pilot_core::session::{Call, Request};
use river_pilot_daemon::Dirs;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    time::timeout,
};

mod common;

const WAIT: Duration = Duration::from_secs(20);

#[derive(Default)]
struct Fake {
    base: String,
    /// The bearer token the MCP endpoint wants; none, it lets anyone in.
    wants: Option<String>,
}

type Shared = Arc<Mutex<Fake>>;

async fn fake_server(wants: Option<&str>) -> (String, Shared) {
    let shared: Shared = Arc::new(Mutex::new(Fake {
        base: String::new(),
        wants: wants.map(str::to_owned),
    }));
    let app = Router::new()
        .route("/mcp", post(mcp))
        .route("/.well-known/oauth-protected-resource/mcp", get(resource))
        .route("/.well-known/oauth-authorization-server", get(server))
        .route(
            "/register",
            post(|| async { (StatusCode::CREATED, Json(json!({"client_id": "rp"}))) }),
        )
        .route("/authorize", get(authorize))
        .route("/token", post(token))
        .with_state(shared.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    shared.lock().base = base.clone();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, shared)
}

async fn resource(State(fake): State<Shared>) -> Json<Value> {
    let base = fake.lock().base.clone();
    Json(json!({"resource": format!("{base}/mcp"), "authorization_servers": [base]}))
}

async fn server(State(fake): State<Shared>) -> Json<Value> {
    let base = fake.lock().base.clone();
    Json(json!({
        "issuer": base,
        "authorization_endpoint": format!("{base}/authorize"),
        "token_endpoint": format!("{base}/token"),
        "registration_endpoint": format!("{base}/register"),
        "code_challenge_methods_supported": ["S256"],
    }))
}

async fn authorize(Query(query): Query<HashMap<String, String>>) -> Redirect {
    Redirect::to(&format!(
        "{}?code=the-code&state={}",
        query["redirect_uri"], query["state"]
    ))
}

async fn token(Form(form): Form<HashMap<String, String>>) -> Response {
    if form.get("code").map(String::as_str) != Some("the-code") {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "invalid_grant"})),
        )
            .into_response();
    }
    Json(json!({"access_token": "secret-access", "refresh_token": "secret-refresh", "expires_in": 3600}))
        .into_response()
}

async fn mcp(State(fake): State<Shared>, headers: HeaderMap, Json(body): Json<Value>) -> Response {
    let (base, wants) = {
        let fake = fake.lock();
        (fake.base.clone(), fake.wants.clone())
    };
    if let Some(wants) = wants {
        let sent = headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok());
        if sent != Some(format!("Bearer {wants}").as_str()) {
            let challenge = format!(
                r#"Bearer resource_metadata="{base}/.well-known/oauth-protected-resource/mcp""#
            );
            return (
                StatusCode::UNAUTHORIZED,
                [(header::WWW_AUTHENTICATE, challenge)],
            )
                .into_response();
        }
    }
    match body["method"].as_str() {
        Some("initialize") => Json(json!({"jsonrpc": "2.0", "id": body["id"], "result": {
            "protocolVersion": "2025-06-18", "capabilities": {"tools": {}},
            "serverInfo": {"name": "fake", "version": "1"},
        }}))
        .into_response(),
        Some("notifications/initialized") => StatusCode::ACCEPTED.into_response(),
        Some("tools/list") => Json(json!({"jsonrpc": "2.0", "id": body["id"], "result": {"tools": [
            {"name": "search_issues", "description": "Find issues", "inputSchema": {"type": "object"}, "annotations": {"readOnlyHint": true}},
        ]}}))
        .into_response(),
        _ => StatusCode::BAD_REQUEST.into_response(),
    }
}

async fn connect_socket(dirs: &Dirs) -> Result<UnixStream> {
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        match UnixStream::connect(&dirs.socket).await {
            Ok(stream) => return Ok(stream),
            Err(_) if tokio::time::Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            Err(error) => return Err(error).context("daemon control socket never accepted"),
        }
    }
}

async fn backend(dirs: &Dirs, method: &str, params: Value) -> Result<Value> {
    let stream = connect_socket(dirs).await?;
    let (reader, mut writer) = stream.into_split();
    let mut lines = BufReader::new(reader).lines();
    let call = Call {
        id: 1,
        request: Request::Backend {
            method: method.to_owned(),
            params,
        },
    };
    writer
        .write_all(format!("{}\n", serde_json::to_string(&call)?).as_bytes())
        .await?;
    let line = timeout(WAIT, lines.next_line())
        .await
        .context("timed out waiting for control-socket reply")??
        .context("control socket closed before reply")?;
    let reply: Value = serde_json::from_str(&line)?;
    if let Some(error) = reply["error"].as_str() {
        bail!("{error}");
    }
    Ok(reply["ok"].clone())
}

fn connector<'a>(list: &'a Value, id: &str) -> Option<&'a Value> {
    list["connectors"]
        .as_array()?
        .iter()
        .find(|connector| connector["id"] == id)
}

async fn until_state(dirs: &Dirs, id: &str, state: &str) -> Result<Value> {
    let deadline = tokio::time::Instant::now() + WAIT;
    loop {
        let list = backend(dirs, "connectors", json!({})).await?;
        if let Some(found) = connector(&list, id)
            && found["state"] == state
        {
            return Ok(found.clone());
        }
        ensure!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {id} to be {state}: {list}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn connectors_add_sign_in_and_list_tools_over_the_socket() -> Result<()> {
    let home = tempfile::Builder::new().tempdir_in("/tmp")?;
    let root = home.path();
    let runtime = root.join("run");
    let workspace = root.join("workspace");
    for dir in [&runtime, &root.join("config"), &workspace] {
        fs_err::create_dir_all(dir)?;
    }
    // SAFETY: single test in this isolated integration test binary before
    // any daemon code reads environment variables.
    unsafe {
        common::seal(root);
        std::env::set_var("HOME", root);
        std::env::set_var("RIVER_PILOT_CONFIG_DIR", root.join("config"));
        std::env::set_var("RIVER_PILOT_DATA_DIR", root.join("data"));
        std::env::set_var("XDG_STATE_HOME", root.join("state"));
        std::env::set_var("XDG_RUNTIME_DIR", &runtime);
    }
    let dirs = Dirs::from_env()?;
    common::assert_isolated(&dirs, root);
    fs_err::write(
        &dirs.config,
        format!(
            "keepAwake = false\ndefaultWorkspace = {:?}\n[remoteControl]\nenabled = false\n",
            workspace.display()
        ),
    )?;
    let daemon_dirs = dirs.clone();
    let daemon = tokio::spawn(async move { run(&daemon_dirs).await });

    // None yet, and the presets to choose from.
    let empty = backend(&dirs, "connectors", json!({})).await?;
    ensure!(empty["connectors"] == json!([]), "{empty}");
    ensure!(
        empty["presets"]
            .as_array()
            .is_some_and(|presets| presets.iter().any(|preset| preset["id"] == "linear")),
        "{empty}"
    );

    // A server that needs no sign-in connects on its own.
    let (open, _) = fake_server(None).await;
    backend(
        &dirs,
        "connector_add",
        json!({"name": "Open tracker", "url": format!("{open}/mcp"), "auth": "none"}),
    )
    .await?;
    let connected = until_state(&dirs, "open-tracker", "connected").await?;
    ensure!(
        connected["tools"][0]["name"] == "search_issues",
        "{connected}"
    );
    ensure!(connected["tools"][0]["readOnly"] == true, "{connected}");

    // An OAuth server: signed out until the browser comes back.
    let (guarded, _) = fake_server(Some("secret-access")).await;
    backend(
        &dirs,
        "connector_add",
        json!({"name": "Tracker", "url": format!("{guarded}/mcp")}),
    )
    .await?;
    until_state(&dirs, "tracker", "signed_out").await?;
    let started = backend(&dirs, "connector_sign_in", json!({"id": "tracker"})).await?;
    let page = started["signInUrl"]
        .as_str()
        .filter(|page| !page.is_empty())
        .with_context(|| format!("no sign-in page: {started}"))?
        .to_owned();
    // The browser: the authorization page redirects to the daemon's loopback.
    let answered = reqwest::get(&page).await?;
    ensure!(answered.status().is_success(), "{}", answered.status());
    let connected = until_state(&dirs, "tracker", "connected").await?;
    ensure!(
        connected["tools"][0]["name"] == "search_issues",
        "{connected}"
    );
    let everything = backend(&dirs, "connectors", json!({})).await?.to_string();
    ensure!(
        !everything.contains("secret"),
        "a token reached the window: {everything}"
    );

    // Signing out drops the tokens; turning one off and removing it.
    backend(&dirs, "connector_sign_out", json!({"id": "tracker"})).await?;
    until_state(&dirs, "tracker", "signed_out").await?;
    backend(
        &dirs,
        "connector_update",
        json!({"id": "open-tracker", "enabled": false}),
    )
    .await?;
    until_state(&dirs, "open-tracker", "off").await?;
    let left = backend(&dirs, "connector_remove", json!({"id": "open-tracker"})).await?;
    ensure!(connector(&left, "open-tracker").is_none(), "{left}");
    let saved = fs_err::read_to_string(dirs.root.join("connectors.json"))?;
    ensure!(
        !saved.contains("secret-access"),
        "signed out but kept: {saved}"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs_err::metadata(dirs.root.join("connectors.json"))?
            .permissions()
            .mode();
        ensure!(
            mode & 0o077 == 0,
            "connectors.json is readable by others: {mode:o}"
        );
    }

    daemon.abort();
    Ok(())
}
