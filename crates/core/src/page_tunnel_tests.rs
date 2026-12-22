use std::{future::Future, pin::Pin, sync::Arc};

use anyhow::{Context, Result};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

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
            "daemon": {"capabilities": [crate::link::PAGE_TUNNEL]},
        })
    }
}

/// The hub, as the host it links to sees it.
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

struct Linked {
    _roots: Vec<tempfile::TempDir>,
    hub: Core,
    host: Core,
    hub_id: String,
    host_id: String,
}

fn linked(opened_by_peer: bool) -> Result<Linked> {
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
        hub_id.clone(),
        "laptop".into(),
        Arc::new(Near { opened_by_peer }),
    )))?;
    Ok(Linked {
        _roots: vec![hub_root, host_root],
        hub,
        host,
        hub_id,
        host_id,
    })
}

impl Linked {
    async fn ask(&self, method: &str, port: u16) -> Result<Value> {
        let params = json!({"host": self.host_id, "port": port});
        handle(&self.hub, Actor::User, backend(method, params)).await
    }

    /// The port on the hub that leads to `port` on the host.
    async fn page(&self, port: u16) -> Result<u16> {
        let page = self.ask("host_page", port).await?;
        page["port"]
            .as_u64()
            .and_then(|port| u16::try_from(port).ok())
            .with_context(|| format!("no port in {page}"))
    }
}

fn backend(method: &str, params: Value) -> Request {
    Request::Backend {
        method: method.into(),
        params,
    }
}

/// A server that says everything back, and hangs up once told there is no
/// more.
async fn echo() -> Result<u16> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let (mut read, mut write) = stream.split();
                let _ = tokio::io::copy(&mut read, &mut write).await;
            });
        }
    });
    Ok(port)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_linked_computers_page_opens_here_byte_for_byte() -> Result<()> {
    let linked = linked(true)?;
    let port = echo().await?;
    let here = linked.page(port).await?;
    // The two run on one machine here, so the page's own port is taken.
    assert_ne!(here, port);
    // More than one call carries, and not text.
    let sent: Vec<u8> = (0..700_000_u32).map(|at| (at * 7 % 251) as u8).collect();
    let (mut read, mut write) = TcpStream::connect(("127.0.0.1", here)).await?.into_split();
    let sending = sent.clone();
    let writing = tokio::spawn(async move {
        write.write_all(&sending).await?;
        write.shutdown().await
    });
    let mut heard = Vec::new();
    read.read_to_end(&mut heard).await?;
    writing.await??;
    assert!(heard == sent, "{} of {} bytes", heard.len(), sent.len());
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_connection_left_open_hears_what_comes_later() -> Result<()> {
    let linked = linked(true)?;
    let here = linked.page(echo().await?).await?;
    // Live reload's socket, beside another connection to the same page.
    let mut reload = TcpStream::connect(("127.0.0.1", here)).await?;
    let mut other = TcpStream::connect(("127.0.0.1", here)).await?;
    for word in [*b"one", *b"two"] {
        for stream in [&mut reload, &mut other] {
            stream.write_all(&word).await?;
            let mut heard = [0; 3];
            stream.read_exact(&mut heard).await?;
            assert_eq!(heard, word);
        }
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_page_keeps_its_port_until_it_closes() -> Result<()> {
    let linked = linked(true)?;
    let port = echo().await?;
    let here = linked.page(port).await?;
    assert_eq!(linked.page(port).await?, here);
    linked.ask("host_page_close", port).await?;
    // The task ends at its next await; its port is refused from then on.
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while TcpStream::connect(("127.0.0.1", here)).await.is_ok() {
            tokio::task::yield_now().await;
        }
    })
    .await?;
    Ok(())
}

#[tokio::test]
async fn a_stopped_server_says_so_and_opens_nothing() -> Result<()> {
    let linked = linked(true)?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    assert_eq!(
        linked.ask("host_page_answers", port).await?,
        json!({"answers": true})
    );
    drop(listener);
    assert_eq!(
        linked.ask("host_page", port).await?,
        json!({"answers": false})
    );
    Ok(())
}

#[tokio::test]
async fn only_the_user_of_a_computer_that_links_to_a_host_opens_its_pages() -> Result<()> {
    let port = echo().await?;
    let dialed = linked(false)?;
    let refused = dialed
        .ask("host_page", port)
        .await
        .expect_err("a host serves nothing to a computer it dialed itself");
    assert!(
        format!("{refused:#}").contains("only for a personal computer that links to it"),
        "{refused:#}"
    );
    let linked = linked(true)?;
    linked.host.state.config.lock().shared_daemon.enabled = true;
    assert!(linked.ask("host_page", port).await.is_err());
    linked.host.state.config.lock().shared_daemon.enabled = false;
    // Nor does a linked computer reach a third one through this one.
    let peer = Actor::Peer(linked.hub_id.clone());
    let params = json!({"host": "elsewhere", "port": port});
    assert!(
        handle(&linked.host, peer.clone(), backend("host_page", params))
            .await
            .is_err()
    );
    // A connection is its own computer's only.
    let opened = handle(
        &linked.host,
        peer,
        backend("page_tunnel_open", json!({"port": port})),
    )
    .await?;
    assert!(
        handle(
            &linked.host,
            Actor::Peer("another".into()),
            backend("page_tunnel_read", json!({"id": opened["id"]})),
        )
        .await
        .is_err()
    );
    Ok(())
}
