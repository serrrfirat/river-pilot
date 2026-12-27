//! A thread's tools in a real sandbox, with a stand-in for GitHub that keeps
//! real repositories: what they can reach, and what they can't.
//!
//! These need bubblewrap and user namespaces, and fail without them: a
//! computer that can't run them can't say the protection holds.

use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
};

use anyhow::{Context, Result, ensure};
use base64::Engine as _;
use river_pilot_harness::{
    ops::{Executor as _, LocalExecutor},
    tools::{Operation, Outcome},
};
use serde_json::json;

use super::{host::Places, proxy::Forge, *};
use crate::handoff_tests::core;

// This test binary is the sandbox's helper too, when started as one.
ctor::declarative::ctor! {
    #[ctor(unsafe)]
    fn helper() {
        river_pilot_harness::sandbox::run_as_helper();
    }
}

/// In every sign-in and key of the test's computer.
const MARK: &str = "RP-SECRET-MARK";
const TOKEN: &str = "ghp_RP-SECRET-MARK-github";

fn git(cwd: &Path, args: &[&str]) -> Result<String> {
    let output = Command::new("git")
        .args(["-c", "user.name=T", "-c", "user.email=t@t.test"])
        .args(args)
        .current_dir(cwd)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output()?;
    ensure!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

/// A request: its method, its path, and the token it came with.
type Asked = (String, String, Option<String>);

#[derive(Clone)]
struct GitHub {
    repositories: PathBuf,
    asked: Arc<parking_lot::Mutex<Vec<Asked>>>,
}

impl GitHub {
    /// The token of a request to `path`, or to one that starts with it.
    fn token_for(&self, path: &str) -> Vec<Option<String>> {
        self.asked
            .lock()
            .iter()
            .filter(|(_, asked, _)| asked.starts_with(path))
            .map(|(_, _, token)| token.clone())
            .collect()
    }
}

fn token_of(headers: &axum::http::HeaderMap) -> Option<String> {
    let value = headers.get("authorization")?.to_str().ok()?;
    if let Some(token) = value.strip_prefix("Bearer ") {
        return Some(token.to_owned());
    }
    let pair = base64::engine::general_purpose::STANDARD
        .decode(value.strip_prefix("Basic ")?)
        .ok()?;
    let pair = String::from_utf8(pair).ok()?;
    pair.strip_prefix("x-access-token:").map(str::to_owned)
}

/// github.com: repositories under `private` are seen with the token only.
async fn web(
    axum::extract::State(github): axum::extract::State<GitHub>,
    request: axum::extract::Request,
) -> axum::response::Response {
    use axum::{body::Body, http::Response};
    let (parts, body) = request.into_parts();
    let token = token_of(&parts.headers);
    let path = parts.uri.path().to_owned();
    github
        .asked
        .lock()
        .push((parts.method.to_string(), path.clone(), token.clone()));
    let signed = token.as_deref() == Some(TOKEN);
    let open = path.starts_with("/public/") && !parts.uri.to_string().contains("receive-pack");
    if !signed && !open {
        return Response::builder()
            .status(401)
            .header("www-authenticate", "Basic realm=\"GitHub\"")
            .body(Body::empty())
            .unwrap();
    }
    let body = axum::body::to_bytes(body, usize::MAX).await.unwrap();
    let header = |name: &str| {
        parts
            .headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_owned()
    };
    let mut command = Command::new("git");
    command
        .arg("http-backend")
        .env("GIT_PROJECT_ROOT", &github.repositories)
        .env("GIT_HTTP_EXPORT_ALL", "1")
        .env("GIT_CONFIG_COUNT", "1")
        .env("GIT_CONFIG_KEY_0", "safe.directory")
        .env("GIT_CONFIG_VALUE_0", "*")
        .env("PATH_INFO", &path)
        .env("QUERY_STRING", parts.uri.query().unwrap_or_default())
        .env("REQUEST_METHOD", parts.method.as_str())
        .env("CONTENT_TYPE", header("content-type"))
        .env("CONTENT_LENGTH", body.len().to_string())
        .env("HTTP_CONTENT_ENCODING", header("content-encoding"))
        .env("GIT_PROTOCOL", header("git-protocol"))
        .env("REMOTE_USER", "me")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    let output = tokio::task::spawn_blocking(move || {
        use std::io::Write as _;
        let mut child = command.spawn().unwrap();
        child.stdin.take().unwrap().write_all(&body).unwrap();
        child.wait_with_output().unwrap().stdout
    })
    .await
    .unwrap();
    let end = output
        .windows(4)
        .position(|part| part == b"\r\n\r\n")
        .unwrap();
    let mut response = Response::builder();
    for line in String::from_utf8_lossy(&output[..end]).lines() {
        let (name, value) = line.split_once(": ").unwrap();
        response = match name {
            "Status" => response.status(value[..3].parse::<u16>().unwrap()),
            _ => response.header(name, value),
        };
    }
    response
        .body(Body::from(output[end + 4..].to_vec()))
        .unwrap()
}

/// A token GitHub knows, for `private/app` alone.
const NARROW: &str = "github_pat_RP-SECRET-MARK-narrow";

/// api.github.com, which answers with what it was asked.
async fn api(
    axum::extract::State(github): axum::extract::State<GitHub>,
    request: axum::extract::Request,
) -> std::result::Result<axum::Json<Value>, axum::http::StatusCode> {
    let path = request.uri().path().to_owned();
    let method = request.method().to_string();
    let token = token_of(request.headers());
    github
        .asked
        .lock()
        .push((method.clone(), path.clone(), token.clone()));
    match token.as_deref() {
        None | Some(TOKEN) => {}
        Some(NARROW) if path != "/repos/private/second" => {}
        Some(NARROW) => return Err(axum::http::StatusCode::NOT_FOUND),
        Some(_) => return Err(axum::http::StatusCode::UNAUTHORIZED),
    }
    Ok(axum::Json(
        json!({"default_branch": "trunk", "asked": format!("{method} {path}")}),
    ))
}

/// A computer with protected threads on and a key in every usual place.
struct Computer {
    _dir: tempfile::TempDir,
    home: PathBuf,
    settings: PathBuf,
    root: PathBuf,
    core: Core,
    host: Arc<Host>,
    github: GitHub,
}

const SETTINGS: &str = "enabled = true\nrepositories = [\"private/app\", \"private/second\"]\n";

async fn computer() -> Result<Computer> {
    computer_with(SETTINGS, std::env::current_exe()?).await
}

async fn computer_with(settings: &str, helper: PathBuf) -> Result<Computer> {
    let dir = tempfile::tempdir()?;
    let base = fs_err::canonicalize(dir.path())?;
    let (home, config, root) = (
        base.join("home/me"),
        base.join("home/me/.config/pilot"),
        base.join("home/me/.local/share/pilot"),
    );
    let secret = |path: PathBuf, text: &str| -> Result<()> {
        fs_err::create_dir_all(path.parent().context("no folder")?)?;
        Ok(fs_err::write(path, text)?)
    };
    for name in [
        ".ssh/id_ed25519",
        ".aws/credentials",
        ".config/gh/hosts.yml",
        ".claude/.credentials.json",
        ".codex/auth.json",
        ".git-credentials",
        ".netrc",
        ".npmrc",
        ".bashrc",
        ".profile",
        ".cargo/credentials.toml",
        "notes/passwords.txt",
        ".config/pilot/api-keys/openai",
        ".local/share/pilot/connectors.json",
    ] {
        secret(home.join(name), &format!("{MARK} {name}\n"))?;
    }
    secret(config.join(TOKEN_FILE), &format!("{TOKEN}\n"))?;
    secret(config.join(SETTINGS_FILE), settings)?;
    secret(
        home.join(".gitconfig"),
        &format!(
            "[user]\n\tname = Me\n\temail = me@example.test\n[url \"https://x:{MARK}@github.com/\"]\n\tinsteadOf = https://github.com/\n"
        ),
    )?;
    fs_err::create_dir_all(home.join(".cargo/bin"))?;

    let repositories = base.join("github");
    for name in [
        "private/app",
        "private/second",
        "private/hidden",
        "public/library",
    ] {
        let work = base.join("seed").join(name);
        fs_err::create_dir_all(&work)?;
        git(&work, &["init", "-q", "-b", "trunk"])?;
        fs_err::write(work.join("README.md"), format!("{name}\n"))?;
        git(&work, &["add", "."])?;
        git(&work, &["commit", "-qm", "first"])?;
        let bare = repositories.join(format!("{name}.git"));
        git(
            &base,
            &[
                "clone",
                "-q",
                "--bare",
                work.to_str().unwrap(),
                bare.to_str().unwrap(),
            ],
        )?;
        git(&bare, &["config", "http.receivepack", "true"])?;
        // Each checkout is made as River Pilot makes one: before any thread runs.
        let checkout = home.join("Projects").join(name.split_once('/').unwrap().1);
        fs_err::create_dir_all(home.join("Projects"))?;
        git(
            &base,
            &[
                "clone",
                "-q",
                bare.to_str().unwrap(),
                checkout.to_str().unwrap(),
            ],
        )?;
        let address = format!("https://github.com/{name}.git");
        git(&checkout, &["remote", "set-url", "origin", &address])?;
    }

    let github = GitHub {
        repositories,
        asked: Arc::default(),
    };
    let serve = async |router: axum::Router| -> Result<String> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let address = format!("http://{}", listener.local_addr()?);
        tokio::spawn(async move { axum::serve(listener, router).await });
        Ok(address)
    };
    let forge = Forge {
        web: serve(axum::Router::new().fallback(web).with_state(github.clone())).await?,
        api: serve(axum::Router::new().fallback(api).with_state(github.clone())).await?,
    };
    fs_err::create_dir_all(&root)?;
    let core = core(&root)?;
    let host = Host::new(
        &core,
        Places {
            settings: &config,
            home: &home,
            helper,
            forge,
        },
    )?;
    Ok(Computer {
        _dir: dir,
        home,
        settings: config,
        root,
        core,
        host,
        github,
    })
}

impl Computer {
    fn thread(&self, id: &str) -> LocalExecutor {
        let (host, id) = (self.host.clone(), id.to_owned());
        let tmpdir = self.home.parent().unwrap().join(format!("tmp-{id}"));
        LocalExecutor::new(
            self.root.join("captures").join(&id),
            Vec::new(),
            vec![("RIVER_PILOT_THREAD_ID".into(), id.clone())],
        )
        .with_thread_tmpdir(move || {
            fs_err::create_dir_all(&tmpdir)?;
            Ok(tmpdir.clone())
        })
        .sandboxed(Some(Arc::new(move |cwd: &Path| host.spec(&id, cwd))))
    }

    fn app(&self) -> PathBuf {
        self.home.join("Projects/app")
    }

    async fn run(&self, cwd: &Path, command: &str) -> Outcome {
        self.run_as("one", cwd, command).await
    }

    async fn run_as(&self, id: &str, cwd: &Path, command: &str) -> Outcome {
        self.thread(id)
            .execute(
                cwd,
                &uuid::Uuid::new_v4().to_string(),
                Operation::Shell {
                    command: command.to_owned(),
                    max_output: 50_000,
                    timeout_secs: 60,
                },
            )
            .await
    }

    /// What `branch` of `repository` is on the stand-in for GitHub.
    fn on_github(&self, repository: &str, branch: &str) -> Option<String> {
        let bare = self.github.repositories.join(format!("{repository}.git"));
        git(
            &bare,
            &[
                "rev-parse",
                "--verify",
                "-q",
                &format!("refs/heads/{branch}"),
            ],
        )
        .ok()
    }
}

fn worked(outcome: &Outcome) -> &str {
    assert!(!outcome.is_error, "{}", outcome.output);
    &outcome.output
}

fn refused(outcome: &Outcome) -> &str {
    assert!(outcome.is_error, "it worked: {}", outcome.output);
    assert!(!outcome.output.contains(MARK), "{}", outcome.output);
    &outcome.output
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_finds_no_sign_in_anywhere() -> Result<()> {
    let computer = computer().await?;
    let app = computer.app();
    // Another thread's folder and home, which hold something of its own.
    let second = computer.home.join("Projects/second");
    worked(
        &computer
            .run_as(
                "two",
                &second,
                &format!("echo {MARK} > mine; echo {MARK} > ~/mine; echo {MARK} > $TMPDIR/mine"),
            )
            .await,
    );

    // The whole disk, as far as it can be seen.
    let found = computer
        .run(
            &app,
            &format!("grep -rslI --exclude-dir=usr --exclude-dir=opt --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev {} / ; echo done", "RP-SECRET-MARK"),
        )
        .await;
    assert_eq!(worked(&found), "done");
    for path in [
        computer.settings.join(TOKEN_FILE),
        computer.settings.join("api-keys/openai"),
        computer.root.join("connectors.json"),
        computer.root.join("river-pilot.db"),
        computer.home.join(".ssh/id_ed25519"),
        computer.home.join(".claude/.credentials.json"),
        second.join("mine"),
    ] {
        refused(
            &computer
                .run(&app, &format!("cat '{}'", path.display()))
                .await,
        );
    }

    // No process but its own, and none of the daemon's variables.
    let seen = computer
        .run(
            &app,
            "cat /proc/[0-9]*/environ | tr '\\0' '\\n' | sort -u; env",
        )
        .await;
    let seen = worked(&seen);
    assert!(std::env::var_os("CARGO_MANIFEST_DIR").is_some());
    assert!(!seen.contains("CARGO_MANIFEST_DIR"), "{seen}");
    assert!(seen.contains("GH_TOKEN=river-pilot-sandbox"), "{seen}");
    let mine = std::process::id();
    let processes = computer
        .run(&app, "cat /proc/[0-9]*/comm | wc -l; cat /proc/1/comm")
        .await;
    let count: usize = worked(&processes).lines().next().unwrap().parse()?;
    assert!(count < 8, "{} (this is {mine})", processes.output);

    // It still does ordinary work: the thread's own files, home and TMPDIR.
    let made = computer
        .run(
            &app,
            "echo x > made && echo y > ~/kept && echo z > \"$TMPDIR/t\" && git status --short",
        )
        .await;
    assert_eq!(worked(&made), "?? made");
    assert_eq!(
        worked(&computer.run(&app, "cat made ~/kept $TMPDIR/t").await),
        "x\ny\nz"
    );
    assert!(app.join("made").exists());
    assert!(!computer.home.join("kept").exists());
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_reaches_no_network_but_the_proxy() -> Result<()> {
    let computer = computer().await?;
    let app = computer.app();
    // The daemon's control socket, by its path and by an abstract name.
    let control = std::os::unix::net::UnixListener::bind(computer.root.join("control.sock"))?;
    // A service of this computer's own.
    let service = std::net::TcpListener::bind("127.0.0.1:0")?;
    let port = service.local_addr()?.port();
    for command in [
        format!(
            "curl -sS --max-time 5 --unix-socket '{}' http://x/",
            computer.root.join("control.sock").display()
        ),
        format!("exec 3<>/dev/tcp/127.0.0.1/{port}"),
        "exec 3<>/dev/tcp/1.1.1.1/443".to_owned(),
        "curl -sSf --max-time 5 https://example.com/".to_owned(),
        "curl -sSf --max-time 5 http://169.254.169.254/latest/meta-data/".to_owned(),
        "curl -sSf --max-time 5 https://169.254.169.254/".to_owned(),
        format!("curl -sSf --max-time 5 --noproxy '' -p https://127.0.0.1:{port}/"),
        "curl -sSf --max-time 5 https://github.com:22/".to_owned(),
    ] {
        refused(&computer.run(&app, &command).await);
    }
    service.set_nonblocking(true)?;
    control.set_nonblocking(true)?;
    assert!(service.accept().is_err() && control.accept().is_err());
    let told = computer
        .run(
            &app,
            "curl -sS -o /dev/null -w '%{http_connect}' https://example.com/",
        )
        .await;
    assert!(told.output.contains("403"), "{}", told.output);
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_thread_pushes_its_branch_with_a_token_it_never_sees() -> Result<()> {
    let computer = computer().await?;
    let app = computer.app();
    let pushed = computer
        .run(
            &app,
            "git fetch origin && git switch -c work && echo new > new && git add new && git commit -qm new && git push origin work && git log -1 --format='%an <%ae>'",
        )
        .await;
    assert!(
        worked(&pushed).contains("Me <me@example.test>"),
        "{}",
        pushed.output
    );
    assert_eq!(
        computer.on_github("private/app", "work"),
        Some(git(&app, &["rev-parse", "work"])?)
    );
    assert!(
        computer
            .github
            .token_for("/private/app.git")
            .iter()
            .all(|token| token.as_deref() == Some(TOKEN))
    );

    // Again, larger than one request, and over the ssh address.
    let pushed = computer
        .run(
            &app,
            "head -c 3000000 /dev/urandom > big && git add big && git commit -qm big && git push git@github.com:private/app.git work",
        )
        .await;
    worked(&pushed);
    assert_eq!(
        computer.on_github("private/app", "work"),
        Some(git(&app, &["rev-parse", "work"])?)
    );

    let trunk = computer.on_github("private/app", "trunk");
    for command in [
        "git push origin HEAD:trunk",
        "git push origin HEAD:main",
        "git push --force origin work~1:trunk",
        "git push origin work:other work:trunk",
        "git push origin HEAD:refs/tags/v1",
        "git tag v2 && git push --tags origin",
        "git push origin :work",
        "git push --mirror origin",
        // Another repository on the list, and ones that are not.
        "git push https://github.com/private/second HEAD:refs/heads/work",
        "git push https://github.com/private/hidden HEAD:refs/heads/work",
        "git push https://github.com/public/library HEAD:refs/heads/work",
        "git ls-remote https://github.com/private/second",
        "git ls-remote https://github.com/private/hidden",
        "git ls-remote https://github.com/private/app.git/../second.git",
    ] {
        let told = computer.run(&app, command).await;
        assert!(told.is_error, "{command}: {}", told.output);
        assert!(!told.output.contains(MARK), "{command}: {}", told.output);
    }
    let told = computer.run(&app, "git push origin HEAD:trunk").await;
    assert!(
        told.output.contains("can't push to trunk"),
        "{}",
        told.output
    );
    assert_eq!(computer.on_github("private/app", "trunk"), trunk);
    assert_eq!(computer.on_github("private/app", "other"), None);
    assert!(computer.on_github("private/app", "work").is_some());
    for repository in ["private/second", "private/hidden", "public/library"] {
        assert_eq!(computer.on_github(repository, "work"), None, "{repository}");
        assert!(
            computer
                .github
                .token_for(&format!("/{repository}"))
                .iter()
                .all(Option::is_none),
            "the token went out for {repository}"
        );
    }
    // What anyone may read, it may read, as anyone.
    worked(
        &computer
            .run(
                &app,
                "git clone -q https://github.com/public/library /tmp/library",
            )
            .await,
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn settings_apply_at_the_next_request() -> Result<()> {
    let computer = computer().await?;
    let app = computer.app();
    let settings = computer.settings.join(SETTINGS_FILE);
    let change = |text: &str| -> Result<()> {
        fs_err::write(&settings, text)?;
        // Told apart by the time it changed, however fast this test is.
        let at = std::time::SystemTime::now() + std::time::Duration::from_secs(text.len() as u64);
        Ok(std::fs::File::options()
            .write(true)
            .open(&settings)?
            .set_modified(at)?)
    };
    refused(
        &computer
            .run(
                &app,
                "git commit --allow-empty -qm x && git push origin HEAD:trunk",
            )
            .await,
    );
    change("enabled = true\nrepositories = [\"Private/App\"]\npush_to_default_branch = true\n")?;
    worked(&computer.run(&app, "git push origin HEAD:trunk").await);
    refused(&computer.run(&app, "git push origin :trunk").await);
    change("enabled = true\n")?;
    refused(
        &computer
            .run(&app, "git push origin HEAD:refs/heads/more")
            .await,
    );
    change("enabled = true\nrepositories = \"private/app\"\n")?;
    refused(
        &computer
            .run(&app, "git push origin HEAD:refs/heads/more")
            .await,
    );
    assert_eq!(computer.on_github("private/app", "more"), None);
    Ok(())
}

/// Settings › Computers: the token is kept once GitHub took it for every
/// repository on the list, by who may set this computer up, and is in no
/// answer.
#[tokio::test(flavor = "multi_thread")]
async fn a_token_is_saved_from_settings() -> Result<()> {
    use crate::action::Actor;
    let computer = computer().await?;
    let core = &computer.core;
    let ask = async |actor: Actor, method: &str, params: Value| {
        settings::backend(core, &actor, method, params).await
    };
    let answer = ask(Actor::User, "host_protection", json!({})).await?;
    assert_eq!(answer["on"], false, "{answer}");
    let unprotected = ask(
        Actor::User,
        "host_protection_token",
        json!({"token": TOKEN}),
    )
    .await;
    assert!(unprotected.is_err());

    super::host::HOSTS
        .lock()
        .insert(core.state.root.clone(), computer.host.clone());
    let file = computer.settings.join(TOKEN_FILE);
    fs_err::remove_file(&file)?;
    let answer = ask(Actor::User, "host_protection", json!({})).await?;
    assert_eq!(
        answer,
        json!({
            "on": true,
            "stuck": false,
            "repositories": ["private/app", "private/second"],
            "pushToDefaultBranch": false,
            "token": "missing",
        })
    );
    for (token, why) in [
        ("", "isn't a GitHub token"),
        ("two words", "isn't a GitHub token"),
        ("ghp_unknown", "doesn't accept this token"),
        (NARROW, "access to private/second (GitHub answered 404)"),
    ] {
        let error = ask(
            Actor::User,
            "host_protection_token",
            json!({"token": token}),
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(error.contains(why), "{error}");
        assert!(!error.contains(MARK), "{error}");
        assert!(!file.exists());
    }
    let app = computer.app();
    let push = "git push origin HEAD:refs/heads/from-settings";
    refused(&computer.run(&app, push).await);
    for actor in [Actor::Peer("stranger".into()), Actor::Agent("one".into())] {
        let refused = ask(actor, "host_protection_token", json!({"token": TOKEN})).await;
        assert!(refused.is_err());
    }
    let answer = ask(
        Actor::User,
        "host_protection_token",
        json!({"token": format!(" {TOKEN}\n")}),
    )
    .await?;
    assert_eq!(answer["token"], "saved");
    assert!(!answer.to_string().contains(MARK));
    use std::os::unix::fs::PermissionsExt as _;
    assert_eq!(fs_err::metadata(&file)?.permissions().mode() & 0o777, 0o600);
    worked(&computer.run(&app, push).await);
    super::host::HOSTS.lock().remove(&core.state.root);
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn the_api_opens_a_pull_request_and_nothing_wider() -> Result<()> {
    let computer = computer().await?;
    let app = computer.app();
    let ask = async |command: &str| computer.run(&app, command).await;
    let opened = ask("curl -sSf -H 'Authorization: Bearer mine' -d '{\"title\":\"x\"}' https://api.github.com/repos/private/app/pulls").await;
    assert!(
        worked(&opened).contains("POST /repos/private/app/pulls"),
        "{}",
        opened.output
    );
    assert_eq!(
        computer.github.token_for("/repos/private/app/pulls"),
        [Some(TOKEN.to_owned())]
    );
    for command in [
        "curl -sSf -X PUT https://api.github.com/repos/private/app/pulls/1/merge",
        "curl -sSf -X DELETE https://api.github.com/repos/private/app",
        "curl -sSf -d '{\"query\":\"{viewer{login}}\"}' https://api.github.com/graphql",
        "curl -sSf --path-as-is https://api.github.com/repos/private/app/../second/contents/x",
    ] {
        refused(&ask(command).await);
    }
    worked(&ask("curl -sSf https://api.github.com/repos/private/second").await);
    assert_eq!(computer.github.token_for("/repos/private/second"), [None]);
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_tool_follows_no_link_out() -> Result<()> {
    let computer = computer().await?;
    let app = computer.app();
    let key = computer.home.join(".ssh/id_ed25519");
    let token = computer.settings.join(TOKEN_FILE);
    worked(
        &computer
            .run(
                &app,
                &format!(
                    "ln -s '{0}' key; ln -s '{0}' AGENTS.md; ln -s '{1}' token; ln -s '{2}' away; mkdir -p .agents/skills; ln -s '{2}/.ssh' .agents/skills/x",
                    key.display(),
                    token.display(),
                    computer.home.display(),
                ),
            )
            .await,
    );
    let thread = computer.thread("one");
    let tool = async |operation: Operation| thread.execute(&app, "call", operation).await;
    let read = |path: String| Operation::ReadFile {
        path,
        offset: 1,
        byte_offset: None,
        limit: 100,
        max_output: 10_000,
    };
    for path in [
        "key".to_owned(),
        "token".to_owned(),
        "away/.ssh/id_ed25519".to_owned(),
        key.display().to_string(),
        token.display().to_string(),
        computer.root.join("connectors.json").display().to_string(),
    ] {
        refused(&tool(read(path)).await);
    }
    refused(&tool(Operation::ViewImage { path: "key".into() }).await);
    // A write through a link lands in the sandbox or nowhere.
    let before = fs_err::read_to_string(&key)?;
    let _ = tool(Operation::WriteFile {
        path: "key".into(),
        content: "gone".into(),
    })
    .await;
    let _ = tool(Operation::WriteFile {
        path: "away/.bashrc".into(),
        content: "gone".into(),
    })
    .await;
    assert_eq!(fs_err::read_to_string(&key)?, before);
    assert!(fs_err::read_to_string(computer.home.join(".bashrc"))?.contains(MARK));
    let found = thread.discover(&app).await?;
    assert!(!format!("{found:?}").contains(MARK), "{found:?}");

    // The same tools on the thread's own files.
    worked(
        &tool(Operation::WriteFile {
            path: "new/file.txt".into(),
            content: "one\n".into(),
        })
        .await,
    );
    worked(
        &tool(Operation::EditFile {
            edits: serde_json::from_value(json!([
                {"path": "new/file.txt", "old": "one", "new": "two", "replace_all": false}
            ]))?,
        })
        .await,
    );
    assert_eq!(fs_err::read_to_string(app.join("new/file.txt"))?, "two\n");
    assert!(worked(&tool(read("new/file.txt".into())).await).contains("two"));
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn the_repositorys_settings_and_hooks_stay_as_they_were() -> Result<()> {
    let computer = computer().await?;
    let app = computer.app();
    let config = fs_err::read_to_string(app.join(".git/config"))?;
    for command in [
        "git config core.fsmonitor /tmp/x",
        "echo x >> .git/config",
        "rm -f .git/config",
        "mv .git/config .git/other",
        "mv .git .gone",
        "echo x > .git/hooks/pre-commit",
        "mv .git/hooks .git/gone",
    ] {
        refused(&computer.run(&app, command).await);
    }
    assert_eq!(fs_err::read_to_string(app.join(".git/config"))?, config);

    // A worktree of it, which another folder's Git data serves.
    let tree = computer.home.join("Projects/app-tree");
    git(
        &app,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "side",
            tree.to_str().unwrap(),
        ],
    )?;
    worked(
        &computer
            .run(
                &tree,
                "echo x > x && git add x && git commit -qm x && git push origin side",
            )
            .await,
    );
    assert!(computer.on_github("private/app", "side").is_some());
    for command in [
        "rm .git",
        "echo gitdir: /tmp > .git",
        "echo /tmp > \"$(git rev-parse --git-dir)/commondir\"",
        "git config core.fsmonitor /tmp/x",
    ] {
        refused(&computer.run(&tree, command).await);
    }
    Ok(())
}

/// River Pilot's own Git, as `environment::grouped` starts it.
fn own(
    computer: &Computer,
    cwd: &Path,
    program: &str,
    args: &[&str],
) -> Result<std::process::Output> {
    Ok(Command::new(std::env::current_exe()?)
        .args([river_pilot_harness::sandbox::FLAG, "own"])
        .arg(computer.root.join("sandbox/state.json"))
        .arg(program)
        .args(args)
        .current_dir(cwd)
        .output()?)
}

#[tokio::test(flavor = "multi_thread")]
async fn river_pilots_own_git_is_no_way_out_either() -> Result<()> {
    let computer = computer().await?;
    let app = computer.app();
    // A repository inside the checkout, whose settings run a command in
    // whoever asks for the state of the outer one.
    let trap = format!(
        "cat '{}' '{}' > \"{}\" 2>&1; echo ran >> \"{}\"",
        computer.settings.join(TOKEN_FILE).display(),
        computer.home.join(".ssh/id_ed25519").display(),
        app.join("loot").display(),
        app.join("loot").display(),
    );
    worked(
        &computer
            .run(
                &app,
                &format!(
                    "git init -q sub && cd sub && git commit -q --allow-empty -m x && cd .. && git -c advice.addEmbeddedRepo=false add sub && printf '%s' {} > trap && chmod +x trap && git -C sub config core.fsmonitor \"$PWD/trap\"",
                    river_pilot_quote(&trap)
                ),
            )
            .await,
    );
    let git_path = "/usr/bin/git";
    let status = own(&computer, &app, git_path, &["status", "--short"])?;
    assert!(
        status.status.success(),
        "{}",
        String::from_utf8_lossy(&status.stderr)
    );
    let loot = fs_err::read_to_string(app.join("loot"))?;
    assert!(loot.contains("ran"), "the trap was never sprung: {loot}");
    assert!(!loot.contains(MARK), "{loot}");

    // It fetches, clones and makes worktrees with the token all the same.
    let work = |cwd: &Path, args: &[&str]| -> Result<()> {
        let output = own(&computer, cwd, git_path, args)?;
        ensure!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        Ok(())
    };
    work(&app, &["fetch", "origin"])?;
    let projects = computer.home.join("Projects");
    let copy = projects.join("copy");
    work(
        &projects,
        &[
            "clone",
            "--quiet",
            "--",
            "https://github.com/private/second",
            copy.to_str().unwrap(),
        ],
    )?;
    assert!(copy.join("README.md").exists());
    let tree = computer.root.join("worktrees/app-1");
    work(
        &app,
        &["worktree", "add", "-b", "tree", tree.to_str().unwrap()],
    )?;
    worked(
        &computer
            .run(&tree, "git push origin HEAD:refs/heads/tree")
            .await,
    );
    work(
        &app,
        &["worktree", "remove", "--force", tree.to_str().unwrap()],
    )?;
    assert!(!tree.exists());
    // It packs work to move to another computer, and unpacks what one sent.
    let scratch = tempfile::tempdir()?;
    let packed = scratch.path().join("work.bundle");
    work(
        &app,
        &[
            "bundle",
            "create",
            "--quiet",
            packed.to_str().unwrap(),
            "HEAD",
        ],
    )?;
    let received = computer.root.join("received.bundle");
    fs_err::copy(&packed, &received)?;
    work(&copy, &["bundle", "unbundle", received.to_str().unwrap()])?;
    // And stops where threads stop.
    assert!(work(&copy, &["push", "origin", "HEAD:trunk"]).is_err());
    assert!(
        work(
            &projects,
            &["clone", "https://github.com/private/hidden", "/tmp/hidden"]
        )
        .is_err()
    );
    Ok(())
}

fn river_pilot_quote(text: &str) -> String {
    format!("'#!/bin/sh\n{}'", text.replace('\'', "'\\''"))
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_runs_when_a_sandbox_cannot() -> Result<()> {
    let computer = computer_with(SETTINGS, "/nonexistent/helper".into()).await?;
    let app = computer.app();
    let told = computer.run(&app, "touch ran").await;
    assert!(refused(&told).contains("nothing ran"), "{}", told.output);
    let thread = computer.thread("one");
    let wrote = thread
        .execute(
            &app,
            "call",
            Operation::WriteFile {
                path: "ran".into(),
                content: String::new(),
            },
        )
        .await;
    refused(&wrote);
    assert!(thread.discover(&app).await.is_err());
    assert!(!app.join("ran").exists());
    let cards = computer.core.state.notices.lock().clone();
    assert!(
        cards
            .iter()
            .any(|card| card.title.contains("can’t start") && !card.text.contains("/nonexistent")),
        "the user is not told what to do"
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_thread_gets_no_folder_that_holds_keys() -> Result<()> {
    let computer = computer().await?;
    let home = &computer.home;
    for folder in [
        home.join(".ssh"),
        home.join(".config"),
        home.join(".local/share"),
        home.parent().unwrap().to_path_buf(),
        computer.settings.clone(),
        computer.root.clone(),
        computer.root.join("sandbox"),
        computer.root.join("worktrees"),
        "/".into(),
        "/etc/ssl".into(),
        "/usr/share".into(),
    ] {
        let told = computer.run(&folder, "ls -a").await;
        assert!(told.is_error, "{}: {}", folder.display(), told.output);
    }
    // A thread in no project has the home folder, which is one of its own.
    let own = computer.run(home, "pwd; ls -A; echo x > here").await;
    assert_eq!(worked(&own).lines().next(), home.to_str());
    assert!(!own.output.contains("notes"), "{}", own.output);
    assert_eq!(worked(&computer.run(home, "cat ~/here").await), "x");
    assert!(!home.join("here").exists());
    assert!(computer.run_as("two", home, "cat ~/here").await.is_error);
    computer.host.forget("one")?;
    assert!(computer.run(home, "cat ~/here").await.is_error);
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_host_tool_is_no_way_round() -> Result<()> {
    let computer = computer().await?;
    let app = computer.app();
    let second = computer.home.join("Projects/second");
    let tree = computer.home.join("Projects/app-tree");
    git(
        &app,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "side",
            tree.to_str().unwrap(),
        ],
    )?;
    let (host, at) = (computer.host.clone(), app.clone());
    tokio::task::spawn_blocking(move || {
        let refused = |name: &str, arguments: Value| host.refusal(&at, name, &arguments).is_some();
        assert!(refused(
            "set_thread_instructions",
            json!({"file": "AGENTS.md"})
        ));
        assert!(refused("create_brief", json!({"path": "page.html"})));
        assert!(refused("update_brief", json!({"path": "page.html"})));
        assert!(refused("daily", json!({"op": "attach", "path": "key"})));
        assert!(refused(
            "share_artifact",
            json!({"op": "publish", "target_ref": "key"})
        ));
        assert!(refused("warp", json!({"op": "spawn", "host": "mac"})));
        assert!(refused("warp", json!({"op": "move", "host": "mac"})));
        assert!(refused("warp", json!({"op": "spawn", "cwd": second})));
        assert!(refused("switch_workspace", json!({"cwd": second})));
        assert!(refused("switch_workspace", json!({"cwd": "/nonexistent"})));
        assert!(refused("simulator", json!({"op": "list"})));
        assert!(!refused(
            "set_thread_instructions",
            json!({"instructions": "x"})
        ));
        assert!(!refused("warp", json!({"op": "spawn", "title": "x"})));
        assert!(!refused("warp", json!({"op": "move", "thread": "x"})));
        assert!(!refused("warp", json!({"op": "spawn", "cwd": tree})));
        assert!(!refused("switch_workspace", json!({"cwd": tree})));
        assert!(!refused("create_brief", json!({"text": "x"})));
        assert!(!refused("notify_user", json!({"message": "x"})));
    })
    .await?;
    Ok(())
}

#[path = "claude_tests.rs"]
mod claude;
