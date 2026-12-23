#![allow(
    clippy::disallowed_methods,
    reason = "tests start the programs they test directly"
)]
use std::{future::Future, pin::Pin, sync::Arc};

use anyhow::Result;
use axum::{Json, Router, http::HeaderMap, routing::get};
use river_pilot_harness::{
    AuthScheme, Credential, Dialect, Endpoint, MessagesClient, RetryPolicy, SessionAuth,
    SessionCredentials,
};
use serde_json::json;

struct SyntheticAccount;

impl SessionAuth for SyntheticAccount {
    fn credentials<'a>(
        &'a self,
        _rejected: Option<&'a str>,
    ) -> Pin<Box<dyn Future<Output = Result<SessionCredentials>> + Send + 'a>> {
        Box::pin(async {
            Ok(SessionCredentials {
                access_token: "synthetic-access-token".into(),
                headers: vec![("x-synthetic-account".into(), "one".into())],
            })
        })
    }
}

#[tokio::test]
async fn subscription_models_use_the_session_and_the_preset_beta_flags() {
    let seen = Arc::new(parking_lot::Mutex::new(None));
    let capture = Arc::clone(&seen);
    let server = Router::new()
        .route(
            "/v1/models",
            get(move |headers: HeaderMap| {
                let capture = Arc::clone(&capture);
                async move {
                    *capture.lock() = Some(headers);
                    Json(json!({"data": [{"id": "synthetic-claude-model"}]}))
                }
            }),
        )
        .with_state(());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, server).await.unwrap() });

    let client = MessagesClient::new(
        Endpoint {
            base_url: format!("http://{address}/v1"),
            auth: AuthScheme::Bearer,
            credential: Credential::Session("claude-fixture".into()),
        },
        RetryPolicy::default(),
    )
    .unwrap()
    .with_dialect(Dialect {
        betas: vec!["claude-code-20250219".into(), "oauth-2025-04-20".into()],
        ..Dialect::default()
    })
    .unwrap()
    .with_session(Some(Arc::new(SyntheticAccount)));
    let models = client.models().await.unwrap();
    assert_eq!(models[0].id, "synthetic-claude-model");

    let headers = seen.lock().take().unwrap();
    assert_eq!(headers["authorization"], "Bearer synthetic-access-token");
    assert_eq!(headers["x-synthetic-account"], "one");
    assert_eq!(headers["anthropic-version"], "2023-06-01");
    assert_eq!(
        headers["anthropic-beta"],
        "claude-code-20250219,oauth-2025-04-20"
    );
}
