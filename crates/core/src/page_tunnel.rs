//! A web page a thread serves on another of the user's computers, opened on
//! this one: `localhost:5173` there, reached through a port on this
//! computer's own loopback (`link::PAGE_TUNNEL`).
//!
//! The window asks its daemon for a page on a linked host (`host_page`). That
//! daemon listens on loopback here, on the same port when it is free, and
//! carries each connection over the link the two computers already have, in
//! calls: `page_tunnel_open` connects to the port on the far computer's
//! loopback, `page_tunnel_read` waits for what its server says,
//! `page_tunnel_write` says what the browser does. They are plain bytes, so
//! live reload and every other socket the page opens work as they do there,
//! and any kind of link carries them.
//!
//! Only the user opens one, never an agent. A host serves its loopback only
//! to a computer that opened the link to it, the rule for its providers
//! (`host_providers::may_manage`): one that can already run commands there as
//! its user. Nothing listens beyond loopback on either computer.

use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{
        TcpListener, TcpStream,
        tcp::{OwnedReadHalf, OwnedWriteHalf},
    },
    task::AbortHandle,
};

use crate::{action::Actor, app::Core, link};

/// The backend methods the window calls.
pub const METHODS: &[&str] = &["host_page", "host_page_answers", "host_page_close"];

/// The backend methods a linked computer calls here, each held to
/// `may_open`.
pub const PEER_METHODS: &[&str] = &[
    "page_tunnel_answers",
    "page_tunnel_open",
    "page_tunnel_read",
    "page_tunnel_write",
    "page_tunnel_close",
];

/// How long connecting to a port on this computer may take.
const CONNECT: Duration = Duration::from_secs(3);
/// Longest `page_tunnel_read` waits for the server before it answers with
/// nothing: well under the link's deadline for a call.
const READ_WAIT: Duration = Duration::from_secs(10);
/// A connection nobody read for this long belongs to a computer that went
/// away: it reads again as soon as each read answers.
const ABANDONED: Duration = Duration::from_secs(60);
/// Most bytes one call carries.
const CHUNK: usize = 192 * 1024;
/// Most connections one computer holds open here.
const MAX_CONNECTIONS: usize = 256;
/// A page's port on this computer closes once nothing used it this long.
const IDLE: Duration = Duration::from_secs(30 * 60);

/// One connection to a server on this computer, for a linked one.
struct Tunnel {
    /// The host it is for, the only one that may use it.
    peer: String,
    reader: tokio::sync::Mutex<OwnedReadHalf>,
    writer: tokio::sync::Mutex<OwnedWriteHalf>,
    /// When it was last read, or a read of it last answered.
    read: Mutex<Instant>,
}

static TUNNELS: LazyLock<Mutex<HashMap<String, Arc<Tunnel>>>> = LazyLock::new(Default::default);

/// A page on a linked host: this daemon's own host id, the linked host, and
/// the port there. One process holds more than one daemon only in tests.
type PageKey = (String, String, u16);

/// A port on this computer's loopback that leads to a page.
struct Page {
    port: u16,
    task: AbortHandle,
}

static PAGES: LazyLock<Mutex<HashMap<PageKey, Page>>> = LazyLock::new(Default::default);

/// Whether `actor` may reach the web servers on this computer's loopback,
/// and the host it asks from.
fn may_open<'a>(core: &Core, actor: &'a Actor) -> Result<&'a str> {
    let Actor::Peer(host) = actor else {
        bail!("Only a linked computer opens this computer's pages this way");
    };
    let own = crate::remote_control::computer_name();
    if let Err(error) = crate::host_providers::may_manage(core, actor) {
        tracing::debug!(peer = %host, error = %format!("{error:#}"), "refused a page to a linked computer");
        bail!("{own} opens its pages only for a personal computer that links to it");
    }
    Ok(host)
}

fn port_of(params: &Value) -> Result<u16> {
    params["port"]
        .as_u64()
        .and_then(|port| u16::try_from(port).ok())
        .filter(|port| *port != 0)
        .context("A page needs a port from 1 to 65535")
}

/// Answers the window's calls. The page is always another computer's.
pub async fn backend(core: &Core, method: &str, params: &Value) -> Result<Value> {
    let host = crate::host_providers::elsewhere(core, params)
        .context("A page on this computer needs no way to it")?;
    let port = port_of(params)?;
    match method {
        "host_page" => {
            let answered = answers_there(core, &host, port).await?;
            if !answered {
                return Ok(json!({ "answers": false }));
            }
            Ok(json!({ "answers": true, "port": open_page(core, &host, port).await? }))
        }
        "host_page_answers" => Ok(json!({ "answers": answers_there(core, &host, port).await? })),
        "host_page_close" => {
            if let Some(page) = PAGES.lock().remove(&(core.state.host.clone(), host, port)) {
                page.task.abort();
            }
            Ok(json!({}))
        }
        _ => bail!("Unknown backend operation: {method}"),
    }
}

async fn answers_there(core: &Core, host: &str, port: u16) -> Result<bool> {
    let answer = there(core, host, "page_tunnel_answers", json!({ "port": port })).await?;
    Ok(answer["answers"] == json!(true))
}

/// Calls `method` on linked host `host`.
async fn there(core: &Core, host: &str, method: &str, params: Value) -> Result<Value> {
    crate::peers::backend(core, host, link::PAGE_TUNNEL, method, params).await
}

/// The port on this computer that leads to `port` on `host`, opened unless
/// it already is.
async fn open_page(core: &Core, host: &str, port: u16) -> Result<u16> {
    let key = (core.state.host.clone(), host.to_owned(), port);
    let open = |pages: &HashMap<PageKey, Page>| {
        pages
            .get(&key)
            .filter(|page| !page.task.is_finished())
            .map(|page| page.port)
    };
    if let Some(open) = open(&PAGES.lock()) {
        return Ok(open);
    }
    let (listener, second) = listen(port).await?;
    let own = listener.local_addr()?.port();
    let mut pages = PAGES.lock();
    // Asked for twice at once, the first to listen has it.
    if let Some(open) = open(&pages) {
        return Ok(open);
    }
    let serving = serve(core.clone(), host.to_owned(), port, listener, second);
    let task = core.runtime().spawn(serving).abort_handle();
    pages.insert(key, Page { port: own, task });
    Ok(own)
}

/// Loopback listeners on `port`, so an address a page names in full still
/// leads to it, or on any free port when something here has that one. The
/// second is IPv6's, where this computer has it: `localhost` may be either.
async fn listen(port: u16) -> Result<(TcpListener, Option<TcpListener>)> {
    // A server on just one of the two loopback addresses has the port too.
    let free = if connect(port).await.is_ok() {
        None
    } else {
        TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await.ok()
    };
    let first = match free {
        Some(listener) => listener,
        None => TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .context("Opening a port on this computer for the page")?,
    };
    let own = first.local_addr()?.port();
    let second = TcpListener::bind((Ipv6Addr::LOCALHOST, own)).await.ok();
    Ok((first, second))
}

/// Accepts the browser's connections to a page until none came or stayed
/// for `IDLE`. Aborting it ends the connections it carries too.
async fn serve(
    core: Core,
    host: String,
    port: u16,
    first: TcpListener,
    second: Option<TcpListener>,
) {
    let mut carried = tokio::task::JoinSet::new();
    loop {
        let second = async {
            match &second {
                Some(listener) => listener.accept().await,
                None => std::future::pending().await,
            }
        };
        let accepted = tokio::select! {
            accepted = first.accept() => accepted,
            accepted = second => accepted,
            Some(_) = carried.join_next() => continue,
            () = tokio::time::sleep(IDLE), if carried.is_empty() => return,
        };
        match accepted {
            Ok((stream, _)) => {
                let (core, host) = (core.clone(), host.clone());
                carried.spawn(async move {
                    if let Err(error) = carry(&core, &host, port, stream).await {
                        tracing::debug!(%host, port, error = %format!("{error:#}"), "a connection to a linked computer's page ended");
                    }
                });
            }
            Err(error) => {
                // Out of files, most likely: the ones that end free some.
                tracing::debug!(%error, "accepting a connection to a linked computer's page");
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
    }
}

/// Carries one of the browser's connections to `port` on `host`, until
/// either end closes it.
async fn carry(core: &Core, host: &str, port: u16, stream: TcpStream) -> Result<()> {
    let _ = stream.set_nodelay(true);
    let opened = there(core, host, "page_tunnel_open", json!({ "port": port })).await?;
    let id = opened["id"]
        .as_str()
        .context("The page's computer named no connection")?;
    let (mut from_browser, mut to_browser) = stream.into_split();
    let up = async {
        let mut buffer = vec![0; CHUNK];
        loop {
            let read = from_browser.read(&mut buffer).await?;
            let params = json!({
                "id": id,
                "data": STANDARD.encode(&buffer[..read]),
                "end": read == 0,
            });
            there(core, host, "page_tunnel_write", params).await?;
            if read == 0 {
                return anyhow::Ok(());
            }
        }
    };
    let down = async {
        loop {
            let said = there(core, host, "page_tunnel_read", json!({ "id": id })).await?;
            let data = STANDARD.decode(said["data"].as_str().unwrap_or_default())?;
            to_browser.write_all(&data).await?;
            if said["end"] == json!(true) {
                to_browser.shutdown().await?;
                return anyhow::Ok(());
            }
        }
    };
    tokio::pin!(up, down);
    // The browser saying it is done sends no more, and still hears the rest.
    // The server saying so ends the connection: nothing reads what is sent.
    let ended = tokio::select! {
        ended = &mut down => ended,
        ended = &mut up => match ended {
            Ok(()) => down.await,
            Err(error) => Err(error),
        },
    };
    // Unless the link itself is what ended it, the far end hears at once.
    let _ = there(core, host, "page_tunnel_close", json!({ "id": id })).await;
    ended
}

/// Connects to `port` on this computer's loopback, whichever of its two
/// addresses the server listens on.
async fn connect(port: u16) -> Result<TcpStream> {
    let addresses: [IpAddr; 2] = [Ipv4Addr::LOCALHOST.into(), Ipv6Addr::LOCALHOST.into()];
    for address in addresses {
        let connecting = TcpStream::connect(SocketAddr::new(address, port));
        if let Ok(Ok(stream)) = tokio::time::timeout(CONNECT, connecting).await {
            let _ = stream.set_nodelay(true);
            return Ok(stream);
        }
    }
    bail!("Nothing answers on port {port}")
}

/// Answers a linked computer's calls.
pub async fn peer_backend(
    core: &Core,
    actor: &Actor,
    method: &str,
    params: &Value,
) -> Result<Value> {
    let peer = may_open(core, actor)?;
    match method {
        "page_tunnel_answers" => {
            return Ok(json!({ "answers": connect(port_of(params)?).await.is_ok() }));
        }
        "page_tunnel_open" => return open(core, peer, port_of(params)?).await,
        _ => {}
    }
    let id = params["id"].as_str().context("A connection is required")?;
    let tunnel = TUNNELS
        .lock()
        .get(id)
        .filter(|tunnel| tunnel.peer == peer)
        .cloned()
        .context("That connection has ended")?;
    match method {
        "page_tunnel_read" => {
            *tunnel.read.lock() = Instant::now();
            let mut buffer = vec![0; CHUNK];
            let mut reader = tunnel.reader.lock().await;
            let read = tokio::time::timeout(READ_WAIT, reader.read(&mut buffer)).await;
            *tunnel.read.lock() = Instant::now();
            Ok(match read {
                Err(_) => json!({ "data": "", "end": false }),
                Ok(Ok(0) | Err(_)) => json!({ "data": "", "end": true }),
                Ok(Ok(read)) => {
                    json!({ "data": STANDARD.encode(&buffer[..read]), "end": false })
                }
            })
        }
        "page_tunnel_write" => {
            let data = STANDARD
                .decode(params["data"].as_str().unwrap_or_default())
                .context("What the page was sent is not base64")?;
            ensure!(
                data.len() <= CHUNK,
                "One call carries at most {CHUNK} bytes"
            );
            let mut writer = tunnel.writer.lock().await;
            writer.write_all(&data).await?;
            if params["end"] == json!(true) {
                writer.shutdown().await?;
            }
            Ok(json!({}))
        }
        "page_tunnel_close" => {
            TUNNELS.lock().remove(id);
            Ok(json!({}))
        }
        _ => bail!("Unknown backend operation: {method}"),
    }
}

async fn open(core: &Core, peer: &str, port: u16) -> Result<Value> {
    let (reader, writer) = connect(port).await?.into_split();
    let id = uuid::Uuid::new_v4().to_string();
    let tunnel = Arc::new(Tunnel {
        peer: peer.to_owned(),
        reader: tokio::sync::Mutex::new(reader),
        writer: tokio::sync::Mutex::new(writer),
        read: Mutex::new(Instant::now()),
    });
    {
        let mut tunnels = TUNNELS.lock();
        let held = tunnels.values().filter(|each| each.peer == peer).count();
        ensure!(
            held < MAX_CONNECTIONS,
            "Too many connections to this computer's pages are open"
        );
        tunnels.insert(id.clone(), tunnel);
    }
    let swept = id.clone();
    core.runtime().spawn(async move {
        loop {
            tokio::time::sleep(ABANDONED / 2).await;
            let mut tunnels = TUNNELS.lock();
            let Some(tunnel) = tunnels.get(&swept) else {
                return;
            };
            if tunnel.read.lock().elapsed() > ABANDONED {
                tunnels.remove(&swept);
                return;
            }
        }
    });
    Ok(json!({ "id": id }))
}
