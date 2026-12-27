//! The one way out of a sandbox: an HTTP proxy on a Unix socket of its own
//! for each checkout. It ends the connections to GitHub here, checks each
//! request (`super::rules`) and adds this computer's sign-in to those that may
//! carry it, so no command ever holds it. To a site on the list it passes the
//! connection on unread; to any other it doesn't connect.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, ensure};
use bytes::{Bytes, BytesMut};
use http_body_util::{BodyExt as _, Full, StreamBody, combinators::UnsyncBoxBody};
use hyper::{
    Method, Request, Response, StatusCode,
    body::{Frame, Incoming},
    header::{self, HeaderMap, HeaderName, HeaderValue},
    service::service_fn,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio_rustls::rustls;

use super::rules::{self, Api, Repository, Service, Web};

type Body = UnsyncBoxBody<Bytes, anyhow::Error>;

/// Longest a push may take to say what it changes, in bytes.
const MAX_CHANGES: usize = 1 << 20;
/// Largest question in GitHub's query language, and largest written comment.
const MAX_ASK: usize = 4 << 20;
/// How long GitHub's answer to which branch is a repository's main one holds.
const DEFAULT_FOR: Duration = Duration::from_secs(300);

/// Where GitHub is: itself, or a test's stand-in.
#[derive(Clone, Debug)]
pub struct Forge {
    pub web: String,
    pub api: String,
}

impl Default for Forge {
    fn default() -> Self {
        Self {
            web: "https://github.com".to_owned(),
            api: "https://api.github.com".to_owned(),
        }
    }
}

/// Who a socket is for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Door {
    /// Commands in a checkout, and the repository it is a checkout of.
    Checkout(Option<Repository>),
    /// River Pilot's own `git` and `gh`, outside any thread's checkout.
    Own,
    /// A program that signs itself in, to the sites of its own service alone.
    Service(&'static [&'static str]),
}

/// What the proxy reads of the computer's settings, at each request: a
/// repository taken off the list is off it at once.
pub trait Policy: Send + Sync + 'static {
    /// The repositories the sign-in may be used for.
    fn repositories(&self) -> Vec<Repository>;
    fn push_to_default_branch(&self) -> bool;
    /// Sites beside `rules::SITES`.
    fn sites(&self) -> Vec<String>;
    fn token(&self) -> Option<String>;
    /// GitHub did not take the token, or takes it again.
    fn token_refused(&self, refused: bool);
}

pub struct Proxy {
    policy: Arc<dyn Policy>,
    forge: Forge,
    client: reqwest::Client,
    tls: Arc<rustls::ServerConfig>,
    /// The authority a sandbox trusts, which signed what `tls` shows. Its key
    /// is made at each start and written nowhere.
    pub authority: String,
    defaults: parking_lot::Mutex<HashMap<Repository, (Instant, String)>>,
}

/// The hosts whose connections end here.
const GITHUB: &str = "github.com";
const GITHUB_API: &str = "api.github.com";

impl Proxy {
    pub fn new(policy: Arc<dyn Policy>, forge: Forge) -> Result<Arc<Self>> {
        let (authority, tls) = certificates()?;
        let client = rustls_provider::http_client()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(20))
            .build()?;
        Ok(Arc::new(Self {
            policy,
            forge,
            client,
            tls,
            authority,
            defaults: parking_lot::Mutex::default(),
        }))
    }

    /// Fails unless GitHub takes `token` and shows it each repository on the
    /// list. What it may do there shows only once it is used.
    pub async fn try_token(&self, token: &str) -> Result<()> {
        let computer = crate::remote_control::computer_name();
        let ask = |path: String| {
            let request = self
                .client
                .get(format!("{}{path}", self.forge.api))
                .header(header::USER_AGENT, "river-pilot")
                .bearer_auth(token)
                .timeout(Duration::from_secs(20));
            async { Ok::<_, reqwest::Error>(request.send().await?.status()) }
        };
        let unreachable = |_| anyhow::anyhow!("{computer} can't reach GitHub right now");
        let status = ask("/rate_limit".to_owned()).await.map_err(unreachable)?;
        ensure!(
            status != StatusCode::UNAUTHORIZED,
            "GitHub doesn't accept this token"
        );
        for repository in self.policy.repositories() {
            let status = ask(format!("/repos/{repository}"))
                .await
                .map_err(unreachable)?;
            ensure!(
                status.is_success(),
                "This token doesn't give access to {repository} (GitHub answered {})",
                status.as_u16()
            );
        }
        Ok(())
    }

    /// Serves `door` on a new socket at `path` until the listener is dropped
    /// with the task.
    pub fn open(self: &Arc<Self>, path: &Path, door: Door) -> Result<tokio::task::JoinHandle<()>> {
        let listener = tokio::net::UnixListener::bind(path)
            .with_context(|| format!("opening {}", path.display()))?;
        let (proxy, door) = (self.clone(), Arc::new(door));
        Ok(tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    // Out of open files for a moment; the next one may do.
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                };
                let (proxy, door) = (proxy.clone(), door.clone());
                tokio::spawn(async move {
                    let service = service_fn(move |request| {
                        let (proxy, door) = (proxy.clone(), door.clone());
                        async move { Ok::<_, std::convert::Infallible>(proxy.connect(&door, request)) }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .timer(TokioTimer::new())
                        .serve_connection(TokioIo::new(stream), service)
                        .with_upgrades()
                        .await;
                });
            }
        }))
    }

    /// Answers a command's request to be connected somewhere.
    fn connect(self: &Arc<Self>, door: &Arc<Door>, request: Request<Incoming>) -> Response<Body> {
        if request.method() != Method::CONNECT {
            return said(
                StatusCode::FORBIDDEN,
                "Only https works from a protected thread",
            );
        }
        let Some((host, 443)) = request
            .uri()
            .authority()
            .and_then(|to| Some((to.host().to_owned(), to.port_u16()?)))
        else {
            return said(
                StatusCode::FORBIDDEN,
                "Only https works from a protected thread",
            );
        };
        let host = host.to_ascii_lowercase();
        let listed = |sites: &[&str]| sites.iter().any(|site| rules::is_site(&host, site));
        let (github, reachable) = match &**door {
            Door::Service(sites) => (false, listed(sites)),
            _ => {
                let github = host == GITHUB || host == GITHUB_API;
                let own = self.policy.sites();
                let own = || own.iter().any(|site| rules::is_site(&host, site));
                (github, github || listed(rules::SITES) || own())
            }
        };
        if !reachable {
            tracing::info!(%host, "a protected thread asked for a site not on its list");
            return said(
                StatusCode::FORBIDDEN,
                &format!("{host} isn't a site this computer's protected threads may reach"),
            );
        }
        let (proxy, door) = (self.clone(), door.clone());
        tokio::spawn(async move {
            let Ok(upgraded) = hyper::upgrade::on(request).await else {
                return;
            };
            let mut stream = TokioIo::new(upgraded);
            let done = if github {
                proxy.github(stream, host == GITHUB_API, door).await
            } else {
                pass(&mut stream, &host).await
            };
            if let Err(error) = done {
                tracing::debug!(error = %format!("{error:#}"), "a protected thread's connection ended");
            }
        });
        Response::new(body(Bytes::new()))
    }

    /// Speaks for GitHub to a command inside, one request at a time.
    async fn github(
        self: Arc<Self>,
        stream: impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
        api: bool,
        door: Arc<Door>,
    ) -> Result<()> {
        let stream = tokio_rustls::TlsAcceptor::from(self.tls.clone())
            .accept(stream)
            .await?;
        let service = service_fn(move |request| {
            let (proxy, door) = (self.clone(), door.clone());
            async move {
                let asked = format!("{} {}", request.method(), request.uri().path());
                let answered = if api {
                    proxy.api(&door, request).await
                } else {
                    proxy.web(&door, request).await
                };
                Ok::<_, std::convert::Infallible>(answered.unwrap_or_else(|error| {
                    tracing::info!(%asked, error = %format!("{error:#}"), "refused a protected thread's request to GitHub");
                    let text = format!("River Pilot: {error:#}");
                    if api {
                        let text = serde_json::json!({ "message": text }).to_string();
                        let mut answer = said(StatusCode::FORBIDDEN, &text);
                        answer.headers_mut().insert(
                            header::CONTENT_TYPE,
                            HeaderValue::from_static("application/json"),
                        );
                        answer
                    } else {
                        said(StatusCode::FORBIDDEN, &text)
                    }
                }))
            }
        });
        hyper::server::conn::http1::Builder::new()
            .timer(TokioTimer::new())
            .serve_connection(TokioIo::new(stream), service)
            .await?;
        Ok(())
    }

    /// Whether the sign-in may be used for `repository` through `door`.
    fn allowed(&self, door: &Door, repository: &Repository) -> bool {
        let own = match door {
            Door::Checkout(own) => own.as_ref() == Some(repository),
            Door::Own => true,
            Door::Service(_) => false,
        };
        own && self.policy.repositories().contains(repository)
    }

    async fn web(&self, door: &Door, request: Request<Incoming>) -> Result<Response<Body>> {
        let (parts, body) = request.into_parts();
        let path = parts.uri.path();
        let query = parts.uri.query().unwrap_or_default();
        let ask = rules::web(parts.method.as_str(), path, query)?;
        let (repository, service, pack) = match ask {
            Web::Page => {
                let url = format!("{}{}", self.forge.web, path_and_query(&parts.uri));
                return self.send(&parts, url, None, empty()).await;
            }
            Web::Refs(repository, service) => (repository, service, None),
            Web::Pack(repository, service) => (repository, service, Some(body)),
        };
        let allowed = self.allowed(door, &repository);
        // River Pilot itself never pushes, so nothing it starts may either.
        let pushes = allowed && matches!(door, Door::Checkout(_));
        ensure!(
            pushes || service == Service::Fetch,
            "{repository} isn't a repository this thread may push to"
        );
        let verb = match service {
            Service::Fetch => "git-upload-pack",
            Service::Push => "git-receive-pack",
        };
        let (url, body) = match pack {
            None => (
                format!(
                    "{}/{repository}.git/info/refs?service={verb}",
                    self.forge.web
                ),
                empty(),
            ),
            Some(body) => {
                let body = match service {
                    Service::Fetch => outgoing(BytesMut::new().freeze(), body),
                    Service::Push => {
                        match self.checked_push(&repository, &parts.headers, body).await? {
                            Push::Goes(body) => body,
                            Push::TurnedAway(answer) => return Ok(answer),
                        }
                    }
                };
                (format!("{}/{repository}.git/{verb}", self.forge.web), body)
            }
        };
        let answer = self.send(&parts, url, allowed.then_some(()), body).await?;
        // A Git told it needs a sign-in asks for one nobody can give.
        ensure!(
            answer.status() != StatusCode::UNAUTHORIZED,
            "{}",
            if allowed {
                "GitHub didn't accept this computer's token".to_owned()
            } else {
                format!(
                    "{repository} is private or doesn't exist, and isn't a repository this thread may use"
                )
            }
        );
        Ok(answer)
    }

    /// A push's body, once what it changes has been read and may change.
    async fn checked_push(
        &self,
        repository: &Repository,
        headers: &HeaderMap,
        mut body: Incoming,
    ) -> Result<Push> {
        ensure!(
            !headers.contains_key(header::CONTENT_ENCODING),
            "That kind of push can't be checked, so it isn't sent"
        );
        let mut start = BytesMut::new();
        let changes = loop {
            if let Some(changes) = rules::changes(&start)? {
                break changes;
            }
            ensure!(
                start.len() < MAX_CHANGES,
                "That push changes too many branches at once"
            );
            let frame = body
                .frame()
                .await
                .context("The push ended before it said what it changes")??;
            if let Ok(data) = frame.into_data() {
                start.extend_from_slice(&data);
            }
        };
        let to_default = self.policy.push_to_default_branch();
        let default = if to_default || changes.is_empty() {
            None
        } else {
            self.default_branch(repository).await
        };
        if let Err(error) = rules::push(&changes, default.as_deref(), to_default) {
            tracing::info!(%repository, %error, "turned a protected thread's push away");
            // Git reads an answer only once all it had to say was taken.
            while let Some(frame) = body.frame().await {
                frame?;
            }
            let why = rules::turned_away(&start, &changes, &format!("River Pilot: {error}"));
            let mut answer = Response::new(self::body(Bytes::from(why)));
            answer.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/x-git-receive-pack-result"),
            );
            return Ok(Push::TurnedAway(answer));
        }
        for change in &changes {
            tracing::info!(%repository, branch = %change.name, "a protected thread pushed");
        }
        Ok(Push::Goes(outgoing(start.freeze(), body)))
    }

    /// The branch of `repository` GitHub calls its default.
    async fn default_branch(&self, repository: &Repository) -> Option<String> {
        if let Some((at, branch)) = self.defaults.lock().get(repository)
            && at.elapsed() < DEFAULT_FOR
        {
            return Some(branch.clone());
        }
        let answer = self
            .client
            .get(format!("{}/repos/{repository}", self.forge.api))
            .header(header::USER_AGENT, "river-pilot")
            .bearer_auth(self.policy.token()?)
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .ok()?
            .error_for_status()
            .ok()?
            .json::<serde_json::Value>()
            .await
            .ok()?;
        let branch = answer["default_branch"].as_str()?.to_owned();
        self.defaults
            .lock()
            .insert(repository.clone(), (Instant::now(), branch.clone()));
        Some(branch)
    }

    async fn api(&self, door: &Door, request: Request<Incoming>) -> Result<Response<Body>> {
        let (parts, body) = request.into_parts();
        let method = parts.method.as_str();
        let ask = rules::api(method, parts.uri.path(), |repository| {
            self.allowed(door, repository)
        })?;
        let written = if matches!(parts.method, Method::GET | Method::HEAD) {
            Bytes::new()
        } else {
            http_body_util::Limited::new(body, MAX_ASK)
                .collect()
                .await
                .map_err(|_| anyhow::anyhow!("That is too much to send at once"))?
                .to_bytes()
        };
        let signed = match &ask {
            Api::Signed(repository) => {
                if !written.is_empty() {
                    tracing::info!(%repository, %method, path = parts.uri.path(), "a protected thread wrote to GitHub");
                }
                true
            }
            Api::Account => !self.policy.repositories().is_empty(),
            Api::Anonymous => false,
            Api::Query => {
                ensure!(
                    *door == Door::Own,
                    "GitHub's query language isn't open to protected threads. Use its REST API, such as `gh api repos/OWNER/NAME/pulls`"
                );
                let asked: serde_json::Value = serde_json::from_slice(&written)?;
                ensure!(
                    asked["query"].as_str().is_some_and(rules::only_reads),
                    "This computer only reads from GitHub that way. Do it on GitHub, or from another computer"
                );
                true
            }
        };
        let url = format!("{}{}", self.forge.api, path_and_query(&parts.uri));
        self.send(&parts, url, signed.then_some(()), written.into())
            .await
    }

    /// Sends a request that was checked on to GitHub, `signed` or as anyone,
    /// whatever sign-in it came with.
    async fn send(
        &self,
        parts: &hyper::http::request::Parts,
        url: String,
        signed: Option<()>,
        body: reqwest::Body,
    ) -> Result<Response<Body>> {
        let mut headers = HeaderMap::new();
        for name in [
            header::ACCEPT,
            header::ACCEPT_ENCODING,
            header::CONTENT_ENCODING,
            header::CONTENT_TYPE,
            header::IF_MODIFIED_SINCE,
            header::IF_NONE_MATCH,
            header::RANGE,
            header::USER_AGENT,
            HeaderName::from_static("git-protocol"),
            HeaderName::from_static("x-github-api-version"),
        ] {
            if let Some(value) = parts.headers.get(&name) {
                headers.insert(name, value.clone());
            }
        }
        let mut request = self
            .client
            .request(parts.method.clone(), &url)
            .headers(headers)
            .body(body);
        if signed.is_some() {
            let token = self
                .policy
                .token()
                .context("This computer has no GitHub token yet")?;
            // Git's own requests take a name and password only.
            request = if url.starts_with(&self.forge.api) && self.forge.api != self.forge.web {
                request.bearer_auth(token)
            } else {
                request.basic_auth("x-access-token", Some(token))
            };
        }
        let answer = request.send().await.map_err(|error| {
            // Its words can hold the address, never the sign-in.
            anyhow::anyhow!("GitHub can't be reached: {}", error.without_url())
        })?;
        if signed.is_some() {
            self.policy
                .token_refused(answer.status() == StatusCode::UNAUTHORIZED);
        }
        let mut response = Response::builder().status(answer.status());
        for (name, value) in answer.headers() {
            let connection = [
                header::CONNECTION,
                header::TRANSFER_ENCODING,
                header::UPGRADE,
                header::TRAILER,
                header::SET_COOKIE,
                header::WWW_AUTHENTICATE,
                HeaderName::from_static("keep-alive"),
            ];
            if !connection.contains(name) {
                response = response.header(name, value);
            }
        }
        use futures_util::StreamExt as _;
        let stream = answer.bytes_stream().map(|chunk| {
            chunk
                .map(Frame::data)
                .map_err(|error| error.without_url().into())
        });
        Ok(response.body(StreamBody::new(stream).boxed_unsync())?)
    }
}

fn path_and_query(uri: &hyper::Uri) -> &str {
    uri.path_and_query().map_or("/", |text| text.as_str())
}

fn empty() -> reqwest::Body {
    reqwest::Body::from(Bytes::new())
}

/// `start`, already read, then the rest of `body`, as it comes.
fn outgoing(start: Bytes, body: Incoming) -> reqwest::Body {
    use futures_util::StreamExt as _;
    let rest = http_body_util::BodyStream::new(body).filter_map(|frame| async move {
        match frame {
            Ok(frame) => frame.into_data().ok().map(Ok),
            Err(error) => Some(Err(error)),
        }
    });
    reqwest::Body::wrap_stream(futures_util::stream::iter([Ok(start)]).chain(rest))
}

fn body(bytes: Bytes) -> Body {
    Full::new(bytes)
        .map_err(|never| match never {})
        .boxed_unsync()
}

/// What becomes of a push.
enum Push {
    Goes(reqwest::Body),
    TurnedAway(Response<Body>),
}

/// An answer of the proxy's own, which Git and curl show as it is.
fn said(status: StatusCode, text: &str) -> Response<Body> {
    let mut answer = Response::new(body(Bytes::from(format!("{text}\n"))));
    *answer.status_mut() = status;
    answer.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    answer
}

/// Joins a command to a site on the list, at an address looked up and checked
/// here.
async fn pass(
    stream: &mut (impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin),
    host: &str,
) -> Result<()> {
    let found: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host, 443)).await?.collect();
    ensure!(
        !found.is_empty() && found.iter().all(|to| rules::is_public(to.ip())),
        "{host} isn't on the public internet"
    );
    let mut site = tokio::time::timeout(
        Duration::from_secs(20),
        tokio::net::TcpStream::connect(found.as_slice()),
    )
    .await
    .context("The site did not answer in time")??;
    tokio::io::copy_bidirectional(stream, &mut site).await?;
    Ok(())
}

/// A new authority, and what GitHub's hosts show under it.
fn certificates() -> Result<(String, Arc<rustls::ServerConfig>)> {
    let mut authority = rcgen::CertificateParams::new(Vec::<String>::new())?;
    authority.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Constrained(0));
    authority.key_usages = vec![
        rcgen::KeyUsagePurpose::KeyCertSign,
        rcgen::KeyUsagePurpose::DigitalSignature,
    ];
    authority
        .distinguished_name
        .push(rcgen::DnType::CommonName, "River Pilot protected threads");
    let key = rcgen::KeyPair::generate()?;
    let certificate = authority.self_signed(&key)?;
    let issuer = rcgen::Issuer::new(authority, key);
    let hosts = rcgen::CertificateParams::new(vec![GITHUB.to_owned(), GITHUB_API.to_owned()])?;
    let host_key = rcgen::KeyPair::generate()?;
    let host = hosts.signed_by(&host_key, &issuer)?;
    let mut tls = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()?
    .with_no_client_auth()
    .with_single_cert(
        vec![host.der().clone()],
        rustls::pki_types::PrivatePkcs8KeyDer::from(host_key.serialize_der()).into(),
    )?;
    tls.alpn_protocols = vec![b"http/1.1".to_vec()];
    use base64::Engine as _;
    let encoded = base64::engine::general_purpose::STANDARD.encode(certificate.der());
    let mut pem = String::from("-----BEGIN CERTIFICATE-----\n");
    for line in encoded.as_bytes().chunks(64) {
        pem.push_str(&String::from_utf8_lossy(line));
        pem.push('\n');
    }
    pem.push_str("-----END CERTIFICATE-----\n");
    Ok((pem, Arc::new(tls)))
}

/// The system's certificates, where its programs look for them.
static SYSTEM_CERTIFICATES: LazyLock<Option<PathBuf>> = LazyLock::new(|| {
    [
        "/etc/ssl/certs/ca-certificates.crt",
        "/etc/pki/tls/certs/ca-bundle.crt",
        "/etc/ssl/cert.pem",
        "/etc/ssl/ca-bundle.pem",
    ]
    .into_iter()
    .map(PathBuf::from)
    .find(|path| path.is_file())
});

/// Every authority a sandbox trusts: the system's and `authority`.
pub fn trusted(authority: &str) -> Result<String> {
    let system = match SYSTEM_CERTIFICATES.as_deref() {
        Some(path) => fs_err::read_to_string(path)?,
        None => String::new(),
    };
    Ok(format!("{system}\n{authority}"))
}
