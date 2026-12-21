use std::{future::Future, pin::Pin, sync::Arc};

use anyhow::Result;
use serde_json::{Value, json};

use crate::{
    action::Actor,
    app::Core,
    peers::{Peer, Session},
    session::{Request, handle},
    session_tests::core,
};

/// The far end of a link, as the daemon `core` answers what `hub` sends it.
struct Far {
    core: Core,
    hub: String,
}

impl Session for Far {
    fn request(
        &self,
        request: Request,
    ) -> Pin<Box<dyn Future<Output = Result<Value>> + Send + '_>> {
        Box::pin(handle(&self.core, Actor::Peer(self.hub.clone()), request))
    }

    fn connected(&self) -> bool {
        true
    }

    fn state(&self) -> Value {
        json!({
            "state": "connected",
            "daemon": {"capabilities": [crate::link::HOST_PROVIDERS, crate::link::CHECK_PROVIDER]},
        })
    }
}

/// The hub, as the host it links to sees it: a link the hub opened, or
/// one the host dialed.
struct Near {
    opened_by_peer: bool,
}

impl Session for Near {
    fn request(
        &self,
        _request: Request,
    ) -> Pin<Box<dyn Future<Output = Result<Value>> + Send + '_>> {
        Box::pin(async { Ok(Value::Null) })
    }

    fn connected(&self) -> bool {
        true
    }

    fn state(&self) -> Value {
        json!({"state": "connected"})
    }

    fn opened_by_peer(&self) -> bool {
        self.opened_by_peer
    }
}

/// A hub and a host linked to it, the host knowing the hub by a link
/// `opened_by_peer` says who opened.
fn linked(opened_by_peer: bool) -> Result<(Vec<tempfile::TempDir>, Core, Core, String)> {
    let (hub_root, hub) = core()?;
    let (host_root, host) = core()?;
    let hub_id = hub.state.store.lock().host.clone();
    let host_id = host.state.store.lock().host.clone();
    hub.state.peers.register(Arc::new(Peer::new(
        host_id.clone(),
        "server".into(),
        Arc::new(Far {
            core: host.clone(),
            hub: hub_id.clone(),
        }),
    )))?;
    host.state.peers.register(Arc::new(Peer::new(
        hub_id,
        "laptop".into(),
        Arc::new(Near { opened_by_peer }),
    )))?;
    Ok((vec![hub_root, host_root], hub, host, host_id))
}

fn backend(method: &str, params: Value) -> Request {
    Request::Backend {
        method: method.into(),
        params,
    }
}

#[tokio::test]
async fn a_computer_that_links_to_a_host_reads_its_providers_there() -> Result<()> {
    let (_roots, hub, host, host_id) = linked(true)?;
    host.state.config.lock().providers = vec![];
    let answer = handle(
        &hub,
        Actor::User,
        backend("host_providers", json!({"host": host_id})),
    )
    .await?;
    assert_eq!(answer["providers"], json!([]), "{answer}");
    assert_eq!(
        answer["computer"],
        json!(crate::remote_control::computer_name())
    );
    Ok(())
}

#[tokio::test]
async fn a_host_takes_no_provider_settings_from_a_computer_it_dialed() -> Result<()> {
    let (_roots, hub, _host, host_id) = linked(false)?;
    for (method, params) in [
        ("host_providers", json!({"host": host_id})),
        (
            "host_providers_save",
            json!({"host": host_id, "providers": []}),
        ),
    ] {
        let refused = handle(&hub, Actor::User, backend(method, params))
            .await
            .expect_err("a host the hub never opened a link to refuses");
        assert!(
            format!("{refused:#}").contains("only from a computer that links to it"),
            "{refused:#}"
        );
    }
    let refused = handle(
        &hub,
        Actor::User,
        backend(
            "check_provider",
            json!({"host": host_id, "provider": {"id": "x", "api": "chat", "baseUrl": "http://127.0.0.1:9/v1", "credential": "none"}}),
        ),
    )
    .await
    .expect_err("nor checks a key for it");
    assert!(
        format!("{refused:#}").contains("only from a computer that links to it"),
        "{refused:#}"
    );
    Ok(())
}

#[tokio::test]
async fn a_shared_host_takes_no_provider_settings_from_anyone_linked() -> Result<()> {
    let (_roots, hub, host, host_id) = linked(true)?;
    host.state.config.lock().shared_daemon.enabled = true;
    let refused = handle(
        &hub,
        Actor::User,
        backend("host_providers", json!({"host": host_id})),
    )
    .await
    .expect_err("a shared host refuses");
    assert!(
        format!("{refused:#}").contains("shared computer"),
        "{refused:#}"
    );
    Ok(())
}

#[tokio::test]
async fn only_the_user_sends_provider_settings_on_to_another_host() -> Result<()> {
    let (_roots, hub, _host, host_id) = linked(true)?;
    let refused = handle(
        &hub,
        Actor::Peer("someone".into()),
        backend("host_providers", json!({"host": host_id})),
    )
    .await
    .expect_err("a peer cannot relay through the hub");
    assert!(
        format!("{refused:#}").contains("Only this computer's user"),
        "{refused:#}"
    );
    Ok(())
}

#[tokio::test]
async fn a_relayed_sign_in_reaches_the_listener_waiting_here() -> Result<()> {
    let listener = crate::loopback::Listener::bind("test sign-in")?;
    let port = listener.port()?;
    let waiting = tokio::spawn(async move {
        listener
            .receive(crate::loopback::CALLBACK, "the-state", "test sign-in")
            .await
    });
    crate::loopback::deliver(
        port,
        &[
            ("state", "the-state"),
            ("code", "the code"),
            ("iss", "https://issuer"),
        ],
    )
    .await?;
    let callback = waiting.await??;
    assert_eq!(callback.code, "the code");
    assert_eq!(callback.iss.as_deref(), Some("https://issuer"));
    let wrong = crate::loopback::Listener::bind("test sign-in")?;
    let port = wrong.port()?;
    let waiting = tokio::spawn(async move {
        wrong
            .receive(crate::loopback::CALLBACK, "the-state", "test sign-in")
            .await
    });
    assert!(
        crate::loopback::deliver(port, &[("state", "another"), ("code", "c")])
            .await
            .is_err(),
        "a state the listener does not wait for is refused"
    );
    waiting.abort();
    Ok(())
}

#[tokio::test]
async fn a_key_saved_for_a_host_is_kept_there_and_never_sent_back() -> Result<()> {
    let _guard = crate::phones::lock_for_test().await;
    let (_roots, hub, host, host_id) = linked(true)?;
    crate::phones::own_core_for_test(&host);
    let provider = json!({
        "id": "nearai",
        "name": "NEAR AI",
        "api": "chat",
        "baseUrl": "https://cloud-api.near.ai/v1",
        "credential": "token:a-key-for-the-host",
    });
    let before = hub.state.config.lock().providers.clone();
    let answer = handle(
        &hub,
        Actor::User,
        backend(
            "host_providers_save",
            json!({"host": host_id, "providers": [provider]}),
        ),
    )
    .await?;
    assert_eq!(answer["providers"][0]["id"], "nearai", "{answer}");
    assert!(!answer.to_string().contains("a-key-for-the-host"));
    let saved = host.state.config.lock().providers.clone();
    assert_eq!(saved.len(), 1);
    assert_eq!(hub.state.config.lock().providers.len(), before.len());
    let file = crate::config::file_for(&host);
    assert!(!std::fs::read_to_string(&file)?.contains("a-key-for-the-host"));

    // Sending the list back as it was shown keeps the provider and its key.
    let again = handle(
        &hub,
        Actor::User,
        backend(
            "host_providers_save",
            json!({"host": host_id, "providers": answer["providers"]}),
        ),
    )
    .await?;
    assert_eq!(again["providers"], answer["providers"]);
    Ok(())
}

/// A host whose sign-in waits for a redirect to `port`, noting what comes back.
struct SignsIn {
    page: String,
    finished: tokio::sync::mpsc::UnboundedSender<Value>,
}

impl Session for SignsIn {
    fn request(
        &self,
        request: Request,
    ) -> Pin<Box<dyn Future<Output = Result<Value>> + Send + '_>> {
        Box::pin(async move {
            let Request::Backend { method, params } = request else {
                anyhow::bail!("unexpected request");
            };
            if method == "finish" {
                let _ = self.finished.send(params);
                return Ok(json!({}));
            }
            assert_eq!(params["relay"], true);
            Ok(json!({
                "connectors": [],
                "relay": {"url": self.page, "finish": "finish", "id": "linear"},
            }))
        })
    }

    fn connected(&self) -> bool {
        true
    }

    fn state(&self) -> Value {
        json!({
            "state": "connected",
            "daemon": {"capabilities": [crate::link::HOST_CONNECTORS]},
        })
    }
}

#[tokio::test]
async fn a_hosts_browser_sign_in_is_caught_here_and_passed_on() -> Result<()> {
    let (_root, hub) = core()?;
    // A port free a moment ago, as the host's own listener would have picked.
    let port = std::net::TcpListener::bind("127.0.0.1:0")?
        .local_addr()?
        .port();
    let redirect = crate::loopback::redirect(port);
    let mut page = reqwest::Url::parse("https://auth.example/authorize")?;
    page.query_pairs_mut()
        .append_pair("state", "the-state")
        .append_pair("redirect_uri", &redirect);
    let (finished, mut passed) = tokio::sync::mpsc::unbounded_channel();
    hub.state.peers.register(Arc::new(Peer::new(
        "server-id".into(),
        "server".into(),
        Arc::new(SignsIn {
            page: page.into(),
            finished,
        }),
    )))?;
    let answer = crate::host_providers::forward_module(
        &hub,
        "server-id",
        "connector_sign_in",
        json!({"host": "server-id", "id": "linear"}),
    )
    .await?;
    assert_eq!(answer, json!({"connectors": []}));
    crate::loopback::deliver(port, &[("state", "the-state"), ("code", "the-code")]).await?;
    let params = passed.recv().await.expect("the redirect is passed on");
    assert_eq!(params["id"], "linear");
    assert_eq!(params["code"], "the-code");
    assert_eq!(params["state"], "the-state");
    Ok(())
}

/// The window is told which path the host could not write and why, the way
/// `errors::refusal` passes it on, and never the key it sent.
#[test]
fn a_host_that_cannot_write_its_settings_says_why_without_the_key() {
    use anyhow::Context as _;
    let params = json!({"providers": [
        {"id": "nearai", "credential": "token:a-secret-key"},
        {"id": "other", "credential": "env:NEARAI_API_KEY"},
    ]});
    let failed = |quoted: &str| {
        Err::<(), _>(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
            .with_context(|| {
                format!("Create private API keys directory /srv/pilot/api-keys{quoted}")
            })
            .expect_err("it failed")
    };
    let told = |error| crate::errors::refusal(&crate::host_providers::told(error, &params));
    assert_eq!(
        crate::errors::refusal(&failed("")),
        crate::errors::INTERNAL_FAILURE
    );
    assert_eq!(
        told(failed("")),
        "Create private API keys directory /srv/pilot/api-keys: permission denied"
    );
    assert!(!told(failed(" a-secret-key")).contains("a-secret-key"));
    let quoted = told(anyhow::anyhow!("bad provider token:a-secret-key"));
    assert_eq!(quoted, "bad provider token:[key]");
    // A setting's own name stays, and other errors are told as they were.
    assert_eq!(
        told(anyhow::anyhow!("env:NEARAI_API_KEY is not set")),
        "env:NEARAI_API_KEY is not set"
    );
}
