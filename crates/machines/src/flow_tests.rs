//! A machine's whole life against a stand-in for each provider: connected,
//! started, slept, woken, deleted. The stand-ins answer as the providers'
//! published APIs say they do, and run the scripts they are given in a real
//! shell with a home of their own, against a daemon that only pretends.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use anyhow::{Context, Result};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{
        Path as Part, Query, State as With,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{any, get, post, put},
};
use parking_lot::Mutex;
use river_pilot_core::{
    api_keys::Secrets,
    app::{Core, Events, Install, NoopPlatform, State},
    config::Config,
    machines::Endpoint,
    store::Store,
};
use river_pilot_harness::tools::BoxFuture;
use serde_json::{Value, json};
use sha2::Digest;

use crate::{
    links::Links,
    provider::Bases,
    registry::{Registry, Wanted, backend},
    setup::{Build, Engine},
};

const KEY: &str = "test-key-not-a-secret";
const ENDPOINT: &str = "ae58ff8833241ac82d6ff7611046ed67b5072d142c588d0063e942d9a75502b6";

struct NoEvents;

impl Events for NoEvents {
    fn emit(&self, _name: &str, _payload: Value) -> Result<()> {
        Ok(())
    }
}

#[derive(Default)]
struct Held(Mutex<HashMap<String, String>>);

impl Secrets for Held {
    fn save(&self, account: &str, key: &str) -> Result<()> {
        self.0.lock().insert(account.to_owned(), key.to_owned());
        Ok(())
    }

    fn read(&self, account: &str) -> Result<String> {
        self.0.lock().get(account).cloned().context("no key")
    }

    fn delete(&self, account: &str) -> Result<()> {
        self.0.lock().remove(account);
        Ok(())
    }
}

/// A daemon that answers what setup asks and keeps no process.
const DAEMON: &str = r#"#!/bin/sh
here="$HOME/.fake"; mkdir -p "$here"
echo "$*" >> "$here/calls"
case "$1" in
  start) touch "$here/running";;
  stop) rm -f "$here/running";;
  status) if [ -f "$here/running" ]; then echo '{"running":true}'; else echo '{"running":false}'; fi;;
  --river-pilot-sandbox) if [ -f "$here/no-sandbox" ]; then echo "bwrap: No permissions" >&2; exit 126; fi;;
  hosts) echo '{"linked":true,"endpoint":{"id":"ENDPOINT","homeRelay":"https://relay.example/","addrs":[]}}';;
esac
"#;

struct Fakes {
    daemon: PathBuf,
}

impl Engine for Fakes {
    fn build(&self, _platform: &str) -> Result<Build> {
        Ok(Build {
            path: self.daemon.clone(),
            hash: hex::encode(sha2::Sha256::digest(std::fs::read(&self.daemon)?))[..16].into(),
        })
    }

    fn seed(&self, _config: &Config) -> Result<String> {
        Ok("defaultEffort = \"medium\"\n".into())
    }
}

/// Links that follow the stand-in: up while the machine is awake with the
/// daemon running.
struct Follows {
    cloud: Arc<Cloud>,
    linked: Mutex<HashMap<String, Endpoint>>,
    chosen: Mutex<String>,
    /// The machine is elsewhere than the link looks for it.
    moved: AtomicBool,
}

impl Links for Follows {
    fn own_endpoint<'a>(&'a self, _core: &'a Core) -> BoxFuture<'a, Result<String>> {
        Box::pin(async { Ok(ENDPOINT.to_owned()) })
    }

    fn link<'a>(
        &'a self,
        _core: &'a Core,
        name: &'a str,
        endpoint: &'a Endpoint,
    ) -> BoxFuture<'a, Result<()>> {
        self.linked.lock().insert(name.to_owned(), endpoint.clone());
        Box::pin(async { Ok(()) })
    }

    fn route<'a>(
        &'a self,
        core: &'a Core,
        name: &'a str,
        endpoint: &'a Endpoint,
    ) -> BoxFuture<'a, Result<()>> {
        self.moved.store(false, Ordering::SeqCst);
        self.link(core, name, endpoint)
    }

    fn unlink<'a>(&'a self, _core: &'a Core, name: &'a str) -> BoxFuture<'a, Result<()>> {
        self.linked.lock().remove(name);
        Box::pin(async { Ok(()) })
    }

    fn redial(&self, _core: &Core, _name: &str) -> Result<()> {
        Ok(())
    }

    fn names(&self) -> Result<Vec<String>> {
        Ok(vec!["hetzner".into()])
    }

    fn set_cloud<'a>(&'a self, core: &'a Core, host: &'a str) -> BoxFuture<'a, Result<()>> {
        *self.chosen.lock() = host.to_owned();
        core.state.config.lock().cloud.host = host.to_owned();
        Box::pin(async { Ok(()) })
    }

    fn connected(&self, _core: &Core, _host: &str) -> bool {
        !self.moved.load(Ordering::SeqCst)
            && self.cloud.awake()
            && self.cloud.home.join(".fake/running").exists()
    }

    fn threads(&self, _core: &Core, _host: &str) -> Result<(usize, usize)> {
        Ok((1, 0))
    }
}

/// Both providers' APIs, over one machine whose disk is a folder.
struct Cloud {
    home: PathBuf,
    status: Mutex<Option<&'static str>>,
    made: Mutex<Vec<Value>>,
    ran: AtomicUsize,
    refuse_limit: AtomicBool,
    break_install: AtomicBool,
    /// No package installs, and bubblewrap is not there.
    no_packages: AtomicBool,
    deleted: AtomicUsize,
    held: AtomicUsize,
    base: Mutex<String>,
}

impl Cloud {
    fn awake(&self) -> bool {
        *self.status.lock() == Some("running")
    }

    fn stop(&self, status: &'static str) {
        *self.status.lock() = Some(status);
        let _ = std::fs::remove_file(self.home.join(".fake/running"));
    }

    async fn shell(&self, script: &str) -> (i64, String, String) {
        *self.status.lock() = Some("running");
        self.ran.fetch_add(1, Ordering::SeqCst);
        if self.break_install.load(Ordering::SeqCst) && script.contains("part-") {
            return (1, String::new(), "disk full\n".into());
        }
        let home = self.home.clone();
        let mut script = script.replace("/tmp/river-pilot-", &format!("{}/up-", home.display()));
        // This computer's own packages are not the test's to change.
        let (bwrap, apt) = if self.no_packages.load(Ordering::SeqCst) {
            ("no-such-program", "false")
        } else {
            ("sh", "true")
        };
        script = script
            .replace("command -v bwrap", &format!("command -v {bwrap}"))
            .replace("apt-get", apt)
            .replace("sudo -n", "");
        let output = tokio::task::spawn_blocking(move || {
            river_pilot_process::Grouped::new("sh")
                .args(["-c", &script])
                .env("HOME", &home)
                .env_remove("XDG_DATA_HOME")
                .env_remove("XDG_CONFIG_HOME")
                .output_blocking(None, river_pilot_process::Leftovers::Kill)
                .unwrap()
        })
        .await
        .unwrap();
        (
            output.status.code().unwrap_or(-1).into(),
            String::from_utf8_lossy(&output.stdout).into_owned(),
            String::from_utf8_lossy(&output.stderr).into_owned(),
        )
    }

    fn write(&self, path: &str, bytes: &[u8]) {
        let path = path.replace("/tmp/river-pilot-", &format!("{}/up-", self.home.display()));
        std::fs::write(path, bytes).unwrap();
    }

    fn calls(&self) -> String {
        std::fs::read_to_string(self.home.join(".fake/calls")).unwrap_or_default()
    }
}

type Shared = With<Arc<Cloud>>;
type Asked = Query<HashMap<String, String>>;

fn allowed(headers: &HeaderMap) -> bool {
    headers
        .get("authorization")
        .is_some_and(|value| value == &format!("Bearer {KEY}"))
}

fn refused() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        Json(json!({"error": "bad token"})),
    )
        .into_response()
}

fn missing() -> Response {
    (StatusCode::NOT_FOUND, Json(json!({"error": "not found"}))).into_response()
}

fn fly() -> Router<Arc<Cloud>> {
    async fn list(headers: HeaderMap) -> Response {
        if !allowed(&headers) {
            return refused();
        }
        assert_eq!(headers["sprites-api-version"], "2026-12-01");
        Json(json!({"name": "acme", "sprites": [], "has_more": false})).into_response()
    }
    async fn create(With(cloud): Shared, Json(body): Json<Value>) -> Response {
        cloud.made.lock().push(body.clone());
        *cloud.status.lock() = Some("running");
        (
            StatusCode::CREATED,
            Json(json!({"name": body["name"], "status": "running"})),
        )
            .into_response()
    }
    async fn read(With(cloud): Shared, Part(name): Part<String>) -> Response {
        match *cloud.status.lock() {
            Some(status) => Json(json!({"name": name, "status": status})).into_response(),
            None => missing(),
        }
    }
    async fn change(With(cloud): Shared, Json(body): Json<Value>) -> Response {
        if cloud.refuse_limit.load(Ordering::SeqCst) {
            return (StatusCode::FORBIDDEN, Json(json!({"error": "forbidden"}))).into_response();
        }
        cloud.made.lock().push(body);
        "{\"type\":\"sprite_status\"}\n".into_response()
    }
    async fn delete(With(cloud): Shared) -> Response {
        cloud.deleted.fetch_add(1, Ordering::SeqCst);
        if cloud.status.lock().take().is_none() {
            return missing();
        }
        StatusCode::NO_CONTENT.into_response()
    }
    async fn stop(With(cloud): Shared) -> &'static str {
        cloud.stop("warm");
        "{\"type\":\"sprite_stopped\"}\n"
    }
    async fn exec(With(cloud): Shared, Json(body): Json<Value>) -> Response {
        if cloud.status.lock().is_none() {
            return missing();
        }
        assert_eq!(body["argv"][1], "-c");
        let (code, stdout, stderr) = cloud.shell(body["argv"][2].as_str().unwrap()).await;
        format!(
            "{}\n",
            json!({"type": "exec", "exit_status": code, "stdout": stdout, "stderr": stderr})
        )
        .into_response()
    }
    async fn write(With(cloud): Shared, Query(asked): Asked, body: Bytes) -> StatusCode {
        cloud.write(&asked["path"], &body);
        StatusCode::OK
    }
    Router::new()
        .route("/sprites", get(list).post(create))
        .route("/sprites/{name}", get(read).put(change).delete(delete))
        .route("/sprites/{name}/stop", post(stop))
        .route("/sprites/{name}/exec", post(exec))
        .route("/sprites/{name}/fs/write", put(write))
}

fn render() -> Router<Arc<Cloud>> {
    async fn owners(headers: HeaderMap) -> Response {
        if !allowed(&headers) {
            return refused();
        }
        Json(json!([
            {"cursor": "a", "owner": {"id": "tea-1", "name": "Acme", "type": "team"}},
            {"cursor": "b", "owner": {"id": "usr-2", "name": "Ann", "type": "user"}},
        ]))
        .into_response()
    }
    async fn create(With(cloud): Shared, Json(body): Json<Value>) -> Json<Value> {
        cloud.made.lock().push(body.clone());
        *cloud.status.lock() = Some("creating");
        Json(json!({"id": "sbx-1", "name": body["name"], "status": "creating"}))
    }
    async fn read(With(cloud): Shared, Query(asked): Asked) -> Response {
        assert_eq!(asked["ownerId"], "tea-1");
        let mut status = cloud.status.lock();
        match *status {
            Some("creating") => {
                *status = Some("running");
                Json(json!({"id": "sbx-1", "status": "creating"})).into_response()
            }
            Some(status) => Json(json!({"id": "sbx-1", "status": status})).into_response(),
            None => missing(),
        }
    }
    async fn suspend(With(cloud): Shared) -> StatusCode {
        cloud.stop("suspended");
        StatusCode::ACCEPTED
    }
    async fn terminate(With(cloud): Shared) -> StatusCode {
        cloud.deleted.fetch_add(1, Ordering::SeqCst);
        cloud.status.lock().take();
        StatusCode::ACCEPTED
    }
    async fn door(
        With(cloud): Shared,
        Part((_, what, how)): Part<(String, String, String)>,
        Query(asked): Asked,
    ) -> Json<Value> {
        let path = asked.get("path").cloned().unwrap_or_default();
        let base = cloud.base.lock().clone();
        Json(json!({
            "uri": format!("{base}/door/{what}/{how}?path={path}"),
            "method": "POST",
            "token": "door-token",
        }))
    }
    async fn run(With(cloud): Shared, headers: HeaderMap, Json(body): Json<Value>) -> String {
        assert_eq!(headers["authorization"], "Bearer door-token");
        let (code, stdout, stderr) = cloud.shell(body["command"].as_str().unwrap()).await;
        let out = |stream: &str, data: String| {
            format!(
                "event: output\ndata: {}\n\n",
                json!({"stream": stream, "data": data})
            )
        };
        format!(
            "{}{}event: exit\ndata: {}\n\n",
            out("stdout", stdout),
            out("stderr", stderr),
            json!({"exit_code": code})
        )
    }
    async fn upload(With(cloud): Shared, Query(asked): Asked, body: Bytes) -> StatusCode {
        cloud.write(&asked["path"], &body);
        StatusCode::CREATED
    }
    async fn session(With(cloud): Shared, headers: HeaderMap, up: WebSocketUpgrade) -> Response {
        assert_eq!(headers["authorization"], "Bearer door-token");
        up.protocols(["render.sandbox-exec.v1"])
            .on_upgrade(move |socket| hold(cloud, socket))
    }
    async fn hold(cloud: Arc<Cloud>, mut socket: WebSocket) {
        let Some(Ok(Message::Text(text))) = socket.recv().await else {
            return;
        };
        let start: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(start["type"], "start");
        assert!(start["command"].as_str().unwrap().contains("machine-hold"));
        cloud.held.fetch_add(1, Ordering::SeqCst);
        // Held until the test ends.
        let _ = socket.recv().await;
    }
    Router::new()
        .route("/owners", get(owners))
        .route("/sandboxes", post(create))
        .route("/sandboxes/{id}", get(read))
        .route("/sandboxes/{id}/suspend", post(suspend))
        .route("/sandboxes/{id}/terminate", post(terminate))
        .route("/sandboxes/{id}/{what}/{how}/token", post(door))
        .route("/door/runs/stream", post(run))
        .route("/door/runs/session", any(session))
        .route("/door/files/upload", post(upload))
}

struct Stage {
    root: tempfile::TempDir,
    cloud: Arc<Cloud>,
    links: Arc<Follows>,
    registry: Arc<Registry>,
    secrets: Arc<Held>,
    core: Core,
    bases: Bases,
}

fn core(root: &Path) -> Core {
    let install = Install {
        root: root.to_path_buf(),
        resource_dir: root.to_path_buf(),
        system_config_dir: root.to_path_buf(),
        version: "test".to_owned(),
    };
    let state = State::new(install, Store::open(root).unwrap(), Config::default(), None).unwrap();
    Core::new(Arc::new(state), Arc::new(NoEvents), Arc::new(NoopPlatform))
}

async fn stage(routes: Router<Arc<Cloud>>) -> Stage {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("machine");
    std::fs::create_dir(&home).unwrap();
    let daemon = root.path().join("daemon");
    std::fs::write(&daemon, DAEMON.replace("ENDPOINT", ENDPOINT)).unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let cloud = Arc::new(Cloud {
        home,
        status: Mutex::default(),
        made: Mutex::default(),
        ran: AtomicUsize::default(),
        refuse_limit: AtomicBool::default(),
        break_install: AtomicBool::default(),
        no_packages: AtomicBool::default(),
        deleted: AtomicUsize::default(),
        held: AtomicUsize::default(),
        base: Mutex::new(base.clone()),
    });
    let app = routes
        .layer(axum::extract::DefaultBodyLimit::disable())
        .with_state(cloud.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let links = Arc::new(Follows {
        cloud: cloud.clone(),
        linked: Mutex::default(),
        chosen: Mutex::default(),
        moved: AtomicBool::default(),
    });
    let secrets = Arc::new(Held::default());
    let core = core(&root.path().join("data"));
    let bases = Bases {
        fly: base.clone(),
        render: base,
    };
    let registry = Arc::new(Registry::open(
        core.clone(),
        bases.clone(),
        secrets.clone(),
        Arc::new(Fakes { daemon }),
        links.clone(),
    ));
    Stage {
        root,
        cloud,
        links,
        registry,
        secrets,
        core,
        bases,
    }
}

impl Stage {
    async fn ask(&self, method: &str, params: Value) -> Result<Value> {
        backend(self.registry.clone(), method, params).await
    }

    async fn started(&self, wanted: Wanted) -> crate::registry::Seen {
        let name = self.registry.start(wanted).unwrap();
        self.registry
            .settled_machine(&name, Duration::from_secs(60))
            .await
            .unwrap()
            .expect("the machine is set up in time")
    }
}

fn wanted(provider: &str) -> Wanted {
    Wanted {
        provider: Some(provider.to_owned()),
        ..Wanted::default()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_fly_machine_from_key_to_delete() {
    let stage = stage(fly()).await;
    let refused = stage
        .ask(
            "machine_connect",
            json!({"provider": "fly", "key": "wrong"}),
        )
        .await
        .unwrap_err();
    assert_eq!(refused.to_string(), "Fly did not accept the key.");
    assert!(stage.registry.connected().is_empty());

    let status = stage
        .ask("machine_connect", json!({"provider": "fly", "key": KEY}))
        .await
        .unwrap();
    assert_eq!(status["providers"][0]["account"], "acme");
    assert!(!status.to_string().contains(KEY));

    // The answer comes at once, with the machine on its way.
    let status = stage
        .ask(
            "machine_start",
            json!({"provider": "fly", "size": "medium", "limit": 20}),
        )
        .await
        .unwrap();
    assert_eq!(status["started"], "fly-1");
    assert_eq!(status["machines"][0]["state"], "starting");
    let seen = stage
        .registry
        .settled_machine("fly-1", Duration::from_secs(60))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(seen.problem, None);

    let made = stage.cloud.made.lock().clone();
    assert_eq!(made[0]["config"]["max_cpus"], 4);
    assert_eq!(made[1], json!({"spend_limit": {"amount_cents": 2000}}));

    // River Pilot is there, knows whose machine it runs on, and let this
    // computer in.
    let data = stage.cloud.home.join(".local/share/river-pilot");
    let mark = std::fs::read_to_string(data.join("machine.json")).unwrap();
    assert_eq!(mark, r#"{"provider":"fly"}"#);
    assert!(data.join("daemon/current/river-pilot-daemon").exists());
    assert!(
        std::fs::read_to_string(stage.cloud.home.join(".config/river-pilot/config.toml"))
            .unwrap()
            .contains("defaultEffort")
    );
    assert!(
        stage
            .cloud
            .calls()
            .contains(&format!("hosts allow {ENDPOINT}"))
    );
    assert!(stage.cloud.calls().contains("--native --link-host="));
    let endpoint = stage.links.linked.lock()["fly-1"].clone();
    assert_eq!(endpoint.id, ENDPOINT);
    assert_eq!(endpoint.relays, ["https://relay.example/"]);

    // The key stayed here.
    let left = river_pilot_process::Grouped::new("grep")
        .args(["-r", KEY])
        .arg(&stage.cloud.home)
        .output_blocking(None, river_pilot_process::Leftovers::Kill)
        .unwrap();
    assert!(left.stdout.is_empty());
    let kept = std::fs::read_to_string(stage.core.state.root.join("machines.json")).unwrap();
    assert!(!kept.contains(KEY));

    // With no cloud chosen, the first machine is it.
    let status = stage.registry.status();
    let host = status["machines"][0]["host"].as_str().unwrap().to_owned();
    assert_eq!(*stage.links.chosen.lock(), host);
    assert_eq!(status["machines"][0]["state"], "awake");

    // Awake and just used, a message goes straight through.
    let ran = stage.cloud.ran.load(Ordering::SeqCst);
    stage.registry.wake(&host).await.unwrap();
    assert_eq!(stage.cloud.ran.load(Ordering::SeqCst), ran);

    let status = stage
        .ask("machine_sleep", json!({"name": "fly-1"}))
        .await
        .unwrap();
    assert_eq!(status["machines"][0]["state"], "asleep");
    assert!(!stage.links.connected(&stage.core, &host));

    // Two messages at once wake it once.
    let (one, two) = tokio::join!(stage.registry.wake("fly-1"), stage.registry.wake(&host));
    one.unwrap();
    two.unwrap();
    assert_eq!(stage.cloud.ran.load(Ordering::SeqCst), ran + 1);
    assert!(stage.links.connected(&stage.core, &host));

    // Back at another address, it is asked where it is.
    stage.registry.sleep("fly-1").await.unwrap();
    stage.links.moved.store(true, Ordering::SeqCst);
    stage.registry.wake("fly-1").await.unwrap();
    assert!(!stage.links.moved.load(Ordering::SeqCst));

    // This computer's River Pilot was updated while it slept: it wakes with
    // the same one, and only once.
    stage.registry.sleep("fly-1").await.unwrap();
    let newer = format!("{}\n# newer\n", DAEMON.replace("ENDPOINT", ENDPOINT));
    std::fs::write(stage.root.path().join("daemon"), &newer).unwrap();
    stage.registry.wake("fly-1").await.unwrap();
    let runs = stage
        .cloud
        .home
        .join(".local/share")
        .join(river_pilot_core::flavor::current().installer.slug)
        .join("daemon/current")
        .join(river_pilot_core::flavor::current().installer.daemon_name);
    assert_eq!(std::fs::read_to_string(runs).unwrap(), newer);
    stage.registry.sleep("fly-1").await.unwrap();
    let ran = stage.cloud.ran.load(Ordering::SeqCst);
    stage.registry.wake("fly-1").await.unwrap();
    assert_eq!(stage.cloud.ran.load(Ordering::SeqCst), ran + 1);

    // The key cannot leave while a machine needs it.
    assert!(
        stage
            .ask("machine_disconnect", json!({"provider": "fly"}))
            .await
            .is_err()
    );
    let status = stage
        .ask("machine_delete", json!({"name": "fly-1"}))
        .await
        .unwrap();
    assert_eq!(status["machines"], json!([]));
    assert_eq!(*stage.links.chosen.lock(), "");
    assert!(stage.links.linked.lock().is_empty());
    stage
        .ask("machine_disconnect", json!({"provider": "fly"}))
        .await
        .unwrap();
    assert!(stage.secrets.0.lock().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_machine_without_its_limit_is_not_kept() {
    let stage = stage(fly()).await;
    stage.cloud.refuse_limit.store(true, Ordering::SeqCst);
    stage
        .ask("machine_connect", json!({"provider": "fly", "key": KEY}))
        .await
        .unwrap();
    let seen = stage
        .started(Wanted {
            limit: Some(20),
            ..wanted("fly")
        })
        .await;
    assert!(seen.problem.unwrap().contains("monthly limit"));
    assert!(stage.cloud.deleted.load(Ordering::SeqCst) >= 1);
    assert!(stage.cloud.status.lock().is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_setup_leaves_nothing_to_pay_for() {
    let stage = stage(fly()).await;
    stage.cloud.break_install.store(true, Ordering::SeqCst);
    stage
        .ask("machine_connect", json!({"provider": "fly", "key": KEY}))
        .await
        .unwrap();
    let seen = stage.started(wanted("fly")).await;
    // What the shell said is for the log.
    assert_eq!(
        seen.problem.as_deref(),
        Some("River Pilot could not be set up on it.")
    );
    assert_eq!(seen.state, "failed");
    assert!(stage.cloud.status.lock().is_none());
    let error = stage.registry.wake("fly-1").await.unwrap_err();
    assert!(error.to_string().contains("cannot be used"));
    stage
        .ask("machine_delete", json!({"name": "fly-1"}))
        .await
        .unwrap();
    assert!(stage.registry.seen().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn threads_are_protected_before_river_pilot_starts() {
    let stage = stage(fly()).await;
    stage
        .ask("machine_connect", json!({"provider": "fly", "key": KEY}))
        .await
        .unwrap();
    assert_eq!(stage.started(wanted("fly")).await.problem, None);
    let settings = river_pilot_core::sandbox::Settings::read(
        &stage
            .cloud
            .home
            .join(".config/river-pilot")
            .join(river_pilot_core::sandbox::SETTINGS_FILE),
    )
    .unwrap()
    .unwrap();
    assert!(settings.enabled);
    // It signs nothing until the user says for which repositories.
    assert!(settings.repositories.is_empty() && !settings.push_to_default_branch);
    let calls = stage.cloud.calls();
    let at = |call: &str| calls.lines().position(|line| line.starts_with(call));
    assert!(at("--river-pilot-sandbox check").unwrap() < at("start").unwrap());
}

/// A machine that cannot protect its threads never runs River Pilot, is not
/// kept, and says why.
async fn unprotected(prepare: impl FnOnce(&Cloud), said: &str) {
    let stage = stage(fly()).await;
    prepare(&stage.cloud);
    stage
        .ask("machine_connect", json!({"provider": "fly", "key": KEY}))
        .await
        .unwrap();
    let seen = stage.started(wanted("fly")).await;
    let problem = seen.problem.unwrap();
    assert!(problem.contains(said), "{problem}");
    assert!(!problem.contains("bwrap:"), "{problem}");
    assert_eq!(seen.state, "failed");
    assert!(stage.cloud.status.lock().is_none());
    let calls = stage.cloud.calls();
    assert!(!calls.lines().any(|line| line == "start"), "{calls}");
    assert!(stage.links.linked.lock().is_empty());
    assert!(stage.links.chosen.lock().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_machine_that_allows_no_sandbox_runs_nothing() {
    unprotected(
        |cloud| {
            let fake = cloud.home.join(".fake");
            std::fs::create_dir_all(&fake).unwrap();
            std::fs::write(fake.join("no-sandbox"), "").unwrap();
        },
        "can’t protect its threads",
    )
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_machine_without_bubblewrap_runs_nothing() {
    unprotected(
        |cloud| cloud.no_packages.store(true, Ordering::SeqCst),
        "could not be installed",
    )
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_is_made_without_a_build_to_install() {
    let stage = stage(fly()).await;
    stage
        .ask("machine_connect", json!({"provider": "fly", "key": KEY}))
        .await
        .unwrap();
    std::fs::remove_file(stage.root.path().join("daemon")).unwrap();
    let seen = stage.started(wanted("fly")).await;
    assert!(seen.problem.unwrap().contains("without the Linux version"));
    assert!(stage.cloud.made.lock().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_machine_deleted_elsewhere_says_so() {
    let stage = stage(fly()).await;
    stage
        .ask("machine_connect", json!({"provider": "fly", "key": KEY}))
        .await
        .unwrap();
    assert_eq!(stage.started(wanted("fly")).await.problem, None);
    stage.cloud.stop("warm");
    stage.registry.sleep("fly-1").await.unwrap();
    stage.cloud.status.lock().take();
    let error = stage.registry.wake("fly-1").await.unwrap_err();
    assert!(error.to_string().contains("no longer exists"));
    let seen = stage.registry.seen().remove(0);
    assert_eq!(
        seen.problem.as_deref(),
        Some("Fly Sprites no longer has this machine.")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_render_machine_is_held_awake_from_here() {
    let stage = stage(render()).await;
    // A key that reaches two workspaces asks which, and keeps nothing yet.
    let status = stage
        .ask("machine_connect", json!({"provider": "render", "key": KEY}))
        .await
        .unwrap();
    assert_eq!(status["choose"][0]["name"], "Acme");
    assert!(stage.secrets.0.lock().is_empty());
    stage
        .ask(
            "machine_connect",
            json!({"provider": "render", "key": KEY, "account": "tea-1"}),
        )
        .await
        .unwrap();
    // Render cannot limit one machine, and River Pilot does not pretend.
    assert!(
        stage
            .registry
            .start(Wanted {
                limit: Some(20),
                ..wanted("render")
            })
            .is_err()
    );
    let seen = stage.started(wanted("render")).await;
    assert_eq!(seen.problem, None);
    let made = stage.cloud.made.lock()[0].clone();
    assert_eq!(made["plan"], "2c-4g");
    assert_eq!(made["timeoutSeconds"], 0);

    let held = async {
        while stage.cloud.held.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
    };
    tokio::time::timeout(Duration::from_secs(30), held)
        .await
        .expect("a session holds it awake");

    stage.registry.sleep("render-1").await.unwrap();
    assert_eq!(stage.registry.seen()[0].state, "asleep");
    stage.registry.wake("render-1").await.unwrap();
    assert_eq!(stage.registry.seen()[0].state, "awake");
    stage
        .ask("machine_delete", json!({"name": "render-1"}))
        .await
        .unwrap();
    assert!(stage.cloud.status.lock().is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_provider_is_the_users_choice() {
    let stage = stage(fly().merge(render())).await;
    assert_eq!(stage.registry.settled(), None);
    stage
        .ask("machine_connect", json!({"provider": "fly", "key": KEY}))
        .await
        .unwrap();
    assert_eq!(stage.registry.settled().as_deref(), Some("fly"));
    stage
        .ask(
            "machine_connect",
            json!({"provider": "render", "key": KEY, "account": "tea-1"}),
        )
        .await
        .unwrap();
    // Two, and no default: nobody guesses.
    assert_eq!(stage.registry.settled(), None);
    assert!(stage.registry.start(Wanted::default()).is_err());
    stage
        .ask("machine_default", json!({"provider": "render"}))
        .await
        .unwrap();
    assert_eq!(stage.registry.settled().as_deref(), Some("render"));
    assert!(
        stage
            .ask(
                "machine_connect",
                json!({"provider": "terminum", "key": KEY})
            )
            .await
            .unwrap_err()
            .to_string()
            .contains("no way for an app to start a machine yet")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_setup_cut_short_is_said_after_a_restart() {
    let stage = stage(fly()).await;
    std::fs::write(
        stage.core.state.root.join("machines.json"),
        json!({"machines": [{
            "name": "fly-1", "provider": "fly", "remoteName": "river-fly-1-aa",
            "size": "small", "created": 1,
        }]})
        .to_string(),
    )
    .unwrap();
    let registry = Registry::open(
        stage.core.clone(),
        stage.bases.clone(),
        stage.secrets.clone(),
        Arc::new(Fakes {
            daemon: PathBuf::new(),
        }),
        stage.links.clone(),
    );
    assert_eq!(registry.seen()[0].state, "failed");
}
