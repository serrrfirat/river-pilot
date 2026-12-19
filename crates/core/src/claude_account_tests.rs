//! `claude_account` against a stand-in `claude`: a shell script that signs
//! in as Claude Code's `auth login` does, once it is given the right code.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

use anyhow::Result;
use serde_json::Value;

use crate::{
    app::{Core, Events, Install, NoopPlatform, State},
    claude_account::{ClaudeAccount, Status},
    config::Config,
    store::Store,
};

const PAGE: &str = "https://claude.ai/oauth/authorize?z-O0U98o2eNVOXotu9HAot";

struct NoopEvents;
impl Events for NoopEvents {
    fn emit(&self, _name: &str, _payload: Value) -> Result<()> {
        Ok(())
    }
}

fn make_core(root: &Path) -> Result<Core> {
    let store = Store::open(root)?;
    let install = Install {
        root: root.to_path_buf(),
        resource_dir: root.to_path_buf(),
        system_config_dir: root.to_path_buf(),
        version: "test".to_owned(),
    };
    let state = State::new(install, store, Config::default(), None)?;
    Ok(Core::new(
        Arc::new(state),
        Arc::new(NoopEvents),
        Arc::new(NoopPlatform),
    ))
}

/// A folder with a `claude` that signs in on the code `good-code`, and an
/// installer that puts that `claude` there when it is missing.
struct Fake {
    dir: tempfile::TempDir,
    program: PathBuf,
}

const CLAUDE: &str = r#"#!/bin/sh
dir=$(dirname "$0")
echo "$*" >> "$dir/runs"
case "$1 $2" in
  "auth status")
    if [ -e "$dir/signed-in" ]; then
      echo '{"loggedIn": true, "authMethod": "claude.ai", "email": "ada@example.com", "subscriptionType": "max"}'; exit 0
    fi
    echo '{"loggedIn": false, "authMethod": "none"}'; exit 1 ;;
  "auth logout") rm -f "$dir/signed-in"; echo "Successfully logged out."; exit 0 ;;
  "auth login")
    echo "Opening browser to sign in…"
    echo "If the browser didn't open, visit:"
    echo "PAGE"
    printf "Paste code here if prompted > "
    read code
    if [ "$code" = good-code ]; then touch "$dir/signed-in"; echo "Login successful."; exit 0; fi
    echo "OAuth error: Invalid code" >&2; exit 1 ;;
esac
exit 2
"#;

impl Fake {
    fn new(installed: bool) -> Self {
        let dir = tempfile::TempDir::new().unwrap();
        let program = dir.path().join("claude");
        std::fs::write(dir.path().join("claude.sh"), CLAUDE.replace("PAGE", PAGE)).unwrap();
        if installed {
            Self::install_now(dir.path());
        }
        Self { dir, program }
    }

    fn install_now(dir: &Path) {
        use std::os::unix::fs::PermissionsExt;
        let program = dir.join("claude");
        std::fs::copy(dir.join("claude.sh"), &program).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn account(&self) -> Arc<ClaudeAccount> {
        let d = self.dir.path().display();
        let installer = (
            PathBuf::from("/bin/sh"),
            vec![
                "-c".to_owned(),
                format!("sleep 0.3; cp '{d}/claude.sh' '{d}/claude'; chmod 755 '{d}/claude'"),
            ],
        );
        Arc::new(ClaudeAccount::with_programs(
            self.program.clone(),
            installer,
        ))
    }

    fn sign_in_now(&self) {
        std::fs::write(self.dir.path().join("signed-in"), "").unwrap();
    }

    fn runs(&self) -> String {
        std::fs::read_to_string(self.dir.path().join("runs")).unwrap_or_default()
    }
}

/// Waits until the account's status passes `test`.
async fn until(account: &ClaudeAccount, test: impl Fn(&Status) -> bool) -> Status {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let status = account.status().await;
        if test(&status) {
            return status;
        }
        assert!(Instant::now() < deadline, "never came: {status:?}");
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

fn publishing(core: &Core) -> bool {
    core.state.config.lock().claude_artifacts.publish
}

#[tokio::test(flavor = "multi_thread")]
async fn signing_in_runs_claude_code_s_own_sign_in_and_turns_publishing_on() -> Result<()> {
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;
    let fake = Fake::new(true);
    let account = fake.account();
    let before = account.status().await;
    assert!(
        before.installed && !before.signed_in && !before.pending,
        "{before:?}"
    );

    account.begin(&core).await?;
    let waiting = until(&account, |status| status.url.is_some()).await;
    assert!(waiting.pending && !waiting.installing, "{waiting:?}");
    assert_eq!(waiting.url.as_deref(), Some(PAGE));
    assert!(
        fake.runs().contains("auth login --claudeai"),
        "{}",
        fake.runs()
    );

    // The page shows a code: Claude Code takes it.
    account.code("  good-code ").await?;
    let done = until(&account, |status| !status.pending).await;
    assert!(done.signed_in, "{done:?}");
    assert_eq!(done.email.as_deref(), Some("ada@example.com"));
    assert_eq!(done.plan.as_deref(), Some("Max"));
    assert_eq!(done.error, None);
    assert!(done.url.is_none());
    let deadline = Instant::now() + Duration::from_secs(10);
    while !publishing(&core) {
        assert!(Instant::now() < deadline, "publishing never turned on");
        tokio::time::sleep(Duration::from_millis(40)).await;
    }

    // Signing out signs Claude Code out and stops publishing.
    account.sign_out(&core).await?;
    assert!(fake.runs().contains("auth logout"), "{}", fake.runs());
    assert!(!account.status().await.signed_in);
    assert!(!publishing(&core));
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_that_fails_says_why_and_changes_nothing() -> Result<()> {
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;
    let fake = Fake::new(true);
    let account = fake.account();
    account.begin(&core).await?;
    until(&account, |status| status.url.is_some()).await;
    assert!(account.code("one\ntwo").await.is_err());
    account.code("wrong-code").await?;
    let done = until(&account, |status| !status.pending).await;
    assert!(!done.signed_in, "{done:?}");
    assert_eq!(
        done.error.as_deref(),
        Some("The sign-in didn't finish: OAuth error: Invalid code")
    );
    assert!(!publishing(&core));
    assert!(account.code("good-code").await.is_err(), "no sign-in waits");
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_the_user_cancels_ends_with_no_error() -> Result<()> {
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;
    let fake = Fake::new(true);
    let account = fake.account();
    account.begin(&core).await?;
    until(&account, |status| status.url.is_some()).await;
    // A second begin while one runs starts nothing new.
    account.begin(&core).await?;
    account.cancel(&core);
    let done = until(&account, |status| !status.pending).await;
    assert!(!done.signed_in && done.error.is_none(), "{done:?}");
    assert_eq!(
        fake.runs().matches("auth login").count(),
        1,
        "{}",
        fake.runs()
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn claude_code_is_installed_first_where_it_is_missing() -> Result<()> {
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;
    let fake = Fake::new(false);
    let account = fake.account();
    assert!(!account.status().await.installed);
    account.begin(&core).await?;
    let installing = until(&account, |status| status.installing).await;
    assert!(installing.pending, "{installing:?}");
    until(&account, |status| status.url.is_some()).await;
    account.code("good-code").await?;
    let done = until(&account, |status| !status.pending).await;
    assert!(done.installed && done.signed_in, "{done:?}");
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn already_signed_in_it_only_turns_publishing_on() -> Result<()> {
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;
    let fake = Fake::new(true);
    fake.sign_in_now();
    let account = fake.account();
    account.begin(&core).await?;
    let done = until(&account, |status| !status.pending).await;
    assert!(done.signed_in, "{done:?}");
    assert!(!fake.runs().contains("auth login"), "{}", fake.runs());
    let deadline = Instant::now() + Duration::from_secs(10);
    while !publishing(&core) {
        assert!(Instant::now() < deadline, "publishing never turned on");
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    Ok(())
}
