//! A whole sign-in and tool call against a fake MCP server that does what
//! Linear's and Notion's do: refuses with a challenge, publishes its
//! protected-resource and authorization-server metadata, lets River Pilot
//! register, signs in with PKCE, answers in JSON and in event streams, and
//! forgets sessions.

use std::collections::HashMap;
use std::sync::Arc;

use axum::{
    Form, Json, Router,
    extract::{Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
};
use parking_lot::Mutex;
use reqwest::Url;
use serde_json::{Value, json};

use crate::mcp::{self, Connection, Failure};
use crate::oauth::{self, Grant};

#[derive(Default)]
struct Fake {
    base: String,
    challenge: Option<String>,
    codes: HashMap<String, String>,
    tokens: Vec<String>,
    sessions: Vec<String>,
    issued: u32,
    calls: Vec<String>,
}

type Shared = Arc<Mutex<Fake>>;

async fn serve() -> (String, Shared) {
    let shared: Shared = Arc::default();
    let app = Router::new()
        .route("/mcp", post(mcp_endpoint))
        .route("/.well-known/oauth-protected-resource/mcp", get(resource))
        .route("/.well-known/oauth-authorization-server", get(server))
        .route("/register", post(register))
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
    Json(json!({
        "resource": format!("{base}/mcp"),
        "authorization_servers": [format!("{base}/")],
        "scopes_supported": ["read", "write"],
    }))
}

async fn server(State(fake): State<Shared>) -> Json<Value> {
    let base = fake.lock().base.clone();
    Json(json!({
        "issuer": format!("{base}/"),
        "authorization_endpoint": format!("{base}/authorize"),
        "token_endpoint": format!("{base}/token"),
        "registration_endpoint": format!("{base}/register"),
        "code_challenge_methods_supported": ["S256"],
    }))
}

async fn register(Json(body): Json<Value>) -> (StatusCode, Json<Value>) {
    assert_eq!(body["token_endpoint_auth_method"], "none");
    assert!(
        body["redirect_uris"][0]
            .as_str()
            .unwrap()
            .starts_with("http://127.0.0.1:")
    );
    (
        StatusCode::CREATED,
        Json(json!({"client_id": "river-pilot-test"})),
    )
}

async fn authorize(
    State(fake): State<Shared>,
    Query(query): Query<HashMap<String, String>>,
) -> Redirect {
    assert_eq!(query["client_id"], "river-pilot-test");
    assert_eq!(query["code_challenge_method"], "S256");
    assert_eq!(query["scope"], "read write");
    let mut fake = fake.lock();
    assert_eq!(query["resource"], format!("{}/mcp", fake.base));
    fake.challenge = Some(query["code_challenge"].clone());
    fake.codes
        .insert("code-1".into(), query["redirect_uri"].clone());
    Redirect::to(&format!(
        "{}?code=code-1&state={}",
        query["redirect_uri"], query["state"]
    ))
}

async fn token(State(fake): State<Shared>, Form(form): Form<HashMap<String, String>>) -> Response {
    let mut fake = fake.lock();
    assert_eq!(form["client_id"], "river-pilot-test");
    assert_eq!(form["resource"], format!("{}/mcp", fake.base));
    match form["grant_type"].as_str() {
        "authorization_code" => {
            let redirect = fake.codes.remove(&form["code"]);
            assert_eq!(redirect.as_ref(), form.get("redirect_uri"));
            let challenge = river_pilot_core::loopback::challenge(&form["code_verifier"]);
            assert_eq!(Some(challenge), fake.challenge);
        }
        "refresh_token" if form["refresh_token"] == "refresh-1" => {}
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({"error": "invalid_grant"})),
            )
                .into_response();
        }
    }
    fake.issued += 1;
    let access = format!("access-{}", fake.issued);
    fake.tokens.push(access.clone());
    Json(json!({
        "access_token": access,
        "refresh_token": "refresh-1",
        "expires_in": 3600,
        "token_type": "Bearer",
    }))
    .into_response()
}

async fn mcp_endpoint(
    State(fake): State<Shared>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let mut fake = fake.lock();
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    if !token.is_some_and(|token| fake.tokens.iter().any(|t| t == token)) {
        let challenge = format!(
            r#"Bearer resource_metadata="{}/.well-known/oauth-protected-resource/mcp""#,
            fake.base
        );
        return (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, challenge)],
        )
            .into_response();
    }
    let method = body["method"].as_str().unwrap_or_default().to_owned();
    fake.calls.push(method.clone());
    if method == "initialize" {
        let session = format!("session-{}", fake.sessions.len() + 1);
        fake.sessions.push(session.clone());
        return (
            [("mcp-session-id", session)],
            Json(json!({"jsonrpc": "2.0", "id": body["id"], "result": {
                "protocolVersion": "2025-03-26",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "fake", "version": "1"},
            }})),
        )
            .into_response();
    }
    let session = headers.get("mcp-session-id").and_then(|v| v.to_str().ok());
    if !session.is_some_and(|session| fake.sessions.iter().any(|s| s == session)) {
        return StatusCode::NOT_FOUND.into_response();
    }
    assert_eq!(
        headers
            .get("mcp-protocol-version")
            .and_then(|v| v.to_str().ok()),
        Some("2025-03-26")
    );
    match method.as_str() {
        "notifications/initialized" => StatusCode::ACCEPTED.into_response(),
        "tools/list" => {
            let answer = json!({"jsonrpc": "2.0", "id": body["id"], "result": {"tools": [
                {"name": "get_issue", "description": "Read an issue", "inputSchema": {"type": "object"}, "annotations": {"readOnlyHint": true}},
                {"name": "save_issue", "description": "Create or update an issue", "inputSchema": {"type": "object"}},
            ]}});
            let stream = format!(
                ": keep-alive\r\n\r\nevent: message\r\ndata: {}\r\n\r\nevent: message\r\ndata: {answer}\r\n\r\n",
                json!({"jsonrpc": "2.0", "method": "notifications/message", "params": {"level": "info"}})
            );
            ([(header::CONTENT_TYPE, "text/event-stream")], stream).into_response()
        }
        "tools/call" => Json(json!({"jsonrpc": "2.0", "id": body["id"], "result": {
            "content": [{"type": "text", "text": format!("ENG-1 {}", body["params"]["arguments"]["id"])}],
        }}))
        .into_response(),
        _ => Json(json!({"jsonrpc": "2.0", "id": body["id"], "error": {"code": -32601, "message": "Method not found"}}))
            .into_response(),
    }
}

#[tokio::test]
async fn signs_in_lists_and_calls_tools() {
    let (base, fake) = serve().await;
    let http = reqwest::Client::new();
    let url = Url::parse(&format!("{base}/mcp")).unwrap();

    // Unauthenticated, the server challenges.
    let challenge = mcp::probe(&http, &url).await.unwrap().expect("a challenge");
    let discovery = oauth::discover(&http, &url, &challenge).await.unwrap();
    assert_eq!(discovery.scope.as_deref(), Some("read write"));

    // Register, then sign in as a browser would.
    let listener = river_pilot_core::loopback::Listener::bind("Test sign-in").unwrap();
    let redirect = river_pilot_core::loopback::redirect(listener.port().unwrap());
    let endpoint = discovery.metadata.registration_endpoint.clone().unwrap();
    let client = oauth::register(&http, &endpoint, &redirect).await.unwrap();
    let verifier = river_pilot_core::loopback::random_secret();
    let page = oauth::authorize_url(
        &discovery,
        &client,
        &redirect,
        &river_pilot_core::loopback::challenge(&verifier),
        "state-1",
    )
    .unwrap();
    let browser = tokio::spawn(async move { reqwest::get(page).await.unwrap().status() });
    let callback = listener
        .receive(
            river_pilot_core::loopback::CALLBACK,
            "state-1",
            "Test sign-in",
        )
        .await
        .unwrap();
    assert!(browser.await.unwrap().is_success());
    let grant = Grant {
        token_endpoint: discovery.metadata.token_endpoint.clone(),
        client,
        resource: discovery.resource.clone(),
    };
    let form = [
        ("grant_type", "authorization_code"),
        ("code", callback.code.as_str()),
        ("redirect_uri", redirect.as_str()),
        ("code_verifier", verifier.as_str()),
    ];
    let tokens = oauth::token(&http, &grant, &form, 100).await.unwrap();
    assert_eq!(tokens.access_token, "access-1");
    assert_eq!(tokens.expires_at, Some(3700));

    // A connection with the token: tools over an event stream, a call in JSON.
    let connection = Connection::new(url.clone(), http.clone());
    let listed = connection
        .request(Some(&tokens.access_token), "tools/list", json!({}))
        .await
        .unwrap();
    assert_eq!(listed["tools"][0]["name"], "get_issue");
    let called = connection
        .request(
            Some(&tokens.access_token),
            "tools/call",
            json!({"name": "get_issue", "arguments": {"id": "ENG-1"}}),
        )
        .await
        .unwrap();
    assert_eq!(mcp::tool_text(&called), "ENG-1 \"ENG-1\"");

    // The server forgets the session: the connection starts another, once.
    fake.lock().sessions.clear();
    connection
        .request(Some(&tokens.access_token), "tools/list", json!({}))
        .await
        .unwrap();
    assert_eq!(
        fake.lock()
            .calls
            .iter()
            .filter(|m| *m == "initialize")
            .count(),
        2
    );

    // An unknown method is the server's error, not a sign-in.
    let refused = connection
        .request(Some(&tokens.access_token), "nope", json!({}))
        .await
        .unwrap_err();
    assert!(
        refused.to_string().contains("Method not found"),
        "{refused}"
    );

    // Renewal.
    let refresh = tokens.refresh_token.clone().unwrap();
    let renewed = oauth::token(
        &http,
        &grant,
        &[("grant_type", "refresh_token"), ("refresh_token", &refresh)],
        200,
    )
    .await
    .unwrap();
    assert_eq!(renewed.access_token, "access-2");
    let refused = oauth::token(
        &http,
        &grant,
        &[("grant_type", "refresh_token"), ("refresh_token", "stale")],
        200,
    )
    .await
    .unwrap_err();
    assert!(matches!(refused, oauth::TokenError::Refused(_)));

    // A token the server does not know is a sign-in problem.
    let fresh = Connection::new(url, http);
    let failure = fresh
        .request(Some("nope"), "tools/list", json!({}))
        .await
        .unwrap_err();
    assert!(matches!(failure, Failure::Unauthorized(Some(_))));
}

/// A sign-in whose browser runs on a linked computer: this one only hands
/// out the page, and the redirect caught there finishes it here.
#[tokio::test]
async fn a_sign_in_relayed_from_a_linked_computer_connects() {
    let (base, _fake) = serve().await;
    let root = tempfile::tempdir().unwrap();
    let core = crate::bridge_tests::core(root.path());
    let call =
        |method: &'static str, params: Value| crate::registry::backend(&core, method, params);
    let added = call(
        "connector_add",
        json!({"name": "Tracker", "url": format!("{base}/mcp"), "auth": "oauth"}),
    )
    .await
    .unwrap();
    let id = added["connectors"][0]["id"].as_str().unwrap().to_owned();
    let started = call("connector_sign_in", json!({"id": id, "relay": true}))
        .await
        .unwrap();
    assert_eq!(started["relay"]["id"], json!(id));
    assert_eq!(started["relay"]["finish"], "connector_sign_in_callback");
    let page = started["relay"]["url"].as_str().unwrap();

    // The browser's redirect lands on the other computer.
    let browser = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let answer = browser.get(page).send().await.unwrap();
    let back = Url::parse(answer.headers()["location"].to_str().unwrap()).unwrap();
    let query: HashMap<String, String> = back.query_pairs().into_owned().collect();
    call(
        "connector_sign_in_callback",
        json!({"id": id, "code": query["code"], "state": query["state"], "iss": null}),
    )
    .await
    .unwrap();

    let connected = async {
        loop {
            let status = call("connectors", json!({})).await.unwrap();
            if status["connectors"][0]["state"] == "connected" {
                return status;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    };
    let status = tokio::time::timeout(std::time::Duration::from_secs(20), connected)
        .await
        .expect("the connector connects");
    assert_eq!(status["connectors"][0]["tools"][0]["name"], "get_issue");
}
