//! Signing in with Claude, only so the user's own Claude Code can make and
//! share artifacts on claude.ai (`crate::share_claude`). Threads keep the
//! models they have: this sign-in runs none of them.
//!
//! River Pilot never sees the sign-in. It runs Claude Code's own
//! `claude auth login --claudeai`, which opens the browser and keeps what it
//! gets, as it does when the user signs in at a terminal; River Pilot only
//! passes on a code the user pastes, when the page shows one instead of
//! returning to Claude Code by itself. When Claude Code is not on this
//! computer, its official installer puts it there first.
//!
//! Signing in turns publishing on (`ClaudeArtifacts`): the sign-in is the
//! user's opt-in. Signing out turns it off.

use std::{
    path::PathBuf,
    process::Stdio,
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail};
use parking_lot::Mutex;
use regex::Regex;
use river_pilot_harness::{
    claude_code,
    environment::{self, Leftovers},
};
use serde::Serialize;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::ChildStdin,
    sync::oneshot,
};
use tracing::debug;

use crate::app::Core;

/// Sent whenever the sign-in's state changes; the window asks for it again.
pub const EVENT: &str = "river-pilot-claude-account";

/// How long installing Claude Code may take.
const INSTALL_LIMIT: Duration = Duration::from_secs(5 * 60);
/// How long the user has to finish signing in.
const SIGN_IN_LIMIT: Duration = Duration::from_secs(15 * 60);
/// How long `claude auth status` and `claude auth logout` may take.
const ASK_LIMIT: Duration = Duration::from_secs(20);
/// How long what `claude auth status` said is used again.
const KNOWN_FOR: Duration = Duration::from_secs(3);

/// The sign-in page Claude Code opened, as it prints it.
static SIGN_IN_URL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"https://(?:claude\.ai|claude\.com|[a-z]+\.claude\.com|console\.anthropic\.com)/\S+",
    )
    .expect("sign-in URL pattern")
});

/// The account as the window shows it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// Claude Code is on this computer.
    pub installed: bool,
    pub signed_in: bool,
    pub email: Option<String>,
    /// The Claude plan, where Claude Code says.
    pub plan: Option<String>,
    /// A sign-in, or the install before it, is under way.
    pub pending: bool,
    /// Installing Claude Code, before signing in.
    pub installing: bool,
    /// The sign-in page, to open again.
    pub url: Option<String>,
    /// Why the last sign-in did not finish, in words for the user.
    pub error: Option<String>,
}

/// What `claude auth status` said.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Known {
    installed: bool,
    signed_in: bool,
    email: Option<String>,
    plan: Option<String>,
}

#[derive(Default)]
struct SignIn {
    /// Counts sign-ins, so an older one's end changes nothing.
    attempt: u64,
    running: Option<Running>,
    error: Option<String>,
}

struct Running {
    attempt: u64,
    installing: bool,
    url: Option<String>,
    stdin: Option<Arc<tokio::sync::Mutex<ChildStdin>>>,
    stop: Option<oneshot::Sender<()>>,
}

/// Claude Code's sign-in on this computer.
pub struct ClaudeAccount {
    /// The `claude` to run, where a test names one.
    program: Option<PathBuf>,
    /// The installer to run, where a test names one.
    installer: Option<(PathBuf, Vec<String>)>,
    sign_in: Mutex<SignIn>,
    known: Mutex<Option<(Instant, Known)>>,
}

static ACCOUNT: LazyLock<Arc<ClaudeAccount>> = LazyLock::new(|| Arc::new(ClaudeAccount::new()));

/// This computer's Claude Code sign-in.
pub fn account() -> Arc<ClaudeAccount> {
    ACCOUNT.clone()
}

impl Default for ClaudeAccount {
    fn default() -> Self {
        Self::new()
    }
}

impl ClaudeAccount {
    pub fn new() -> Self {
        Self {
            program: None,
            installer: None,
            sign_in: Mutex::new(SignIn::default()),
            known: Mutex::new(None),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_programs(program: PathBuf, installer: (PathBuf, Vec<String>)) -> Self {
        Self {
            program: Some(program),
            installer: Some(installer),
            ..Self::new()
        }
    }

    async fn program(&self) -> Option<PathBuf> {
        match &self.program {
            Some(program) => program.is_file().then(|| program.clone()),
            None => claude_code::locate("claude").await,
        }
    }

    /// The account, as Claude Code says and the sign-in under way.
    pub async fn status(&self) -> Status {
        let known = self.known().await;
        let sign_in = self.sign_in.lock();
        let running = sign_in.running.as_ref();
        Status {
            installed: known.installed,
            signed_in: known.signed_in,
            email: known.email,
            plan: known.plan,
            pending: running.is_some(),
            installing: running.is_some_and(|running| running.installing),
            url: running.and_then(|running| running.url.clone()),
            error: sign_in.error.clone(),
        }
    }

    async fn known(&self) -> Known {
        if let Some((at, known)) = self.known.lock().as_ref()
            && at.elapsed() < KNOWN_FOR
        {
            return known.clone();
        }
        let known = self.ask().await;
        *self.known.lock() = Some((Instant::now(), known.clone()));
        known
    }

    fn forget(&self) {
        *self.known.lock() = None;
        crate::share_claude::forget_status();
    }

    /// Asks Claude Code whether it is signed in, and as whom.
    async fn ask(&self) -> Known {
        let Some(program) = self.program().await else {
            return Known::default();
        };
        let answer = async {
            let mut command = environment::grouped(&program).await?;
            command
                .args(["auth", "status", "--json"])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            anyhow::Ok(command.output(Some(ASK_LIMIT), Leftovers::Kill).await?)
        }
        .await;
        let status: Value = match answer {
            // It exits 1 when signed out, with the same JSON.
            Ok(output) => serde_json::from_slice(&output.stdout).unwrap_or(Value::Null),
            Err(error) => {
                debug!(error = %format!("{error:#}"), "asking Claude Code whether it is signed in failed");
                Value::Null
            }
        };
        let text = |key: &str| {
            status[key]
                .as_str()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
        };
        Known {
            installed: true,
            signed_in: status["loggedIn"].as_bool().unwrap_or(false),
            email: text("email"),
            plan: text("subscriptionType").map(|plan| {
                let mut letters = plan.chars();
                letters
                    .next()
                    .map(|first| first.to_uppercase().chain(letters).collect())
                    .unwrap_or_default()
            }),
        }
    }

    /// Signs in with Claude in the background, installing Claude Code first
    /// where it is missing; already signed in, turns publishing on.
    pub async fn begin(self: &Arc<Self>, core: &Core) -> Result<()> {
        if crate::agent::hands_off() {
            bail!("Browser sign-in is unavailable in background mode.");
        }
        let attempt = {
            let mut sign_in = self.sign_in.lock();
            if sign_in.running.is_some() {
                return Ok(());
            }
            sign_in.attempt += 1;
            sign_in.error = None;
            let (stop, stopped) = oneshot::channel();
            sign_in.running = Some(Running {
                attempt: sign_in.attempt,
                installing: false,
                url: None,
                stdin: None,
                stop: Some(stop),
            });
            (sign_in.attempt, stopped)
        };
        let (attempt, stopped) = attempt;
        let _ = core.events.emit(EVENT, Value::Null);
        let (account, core) = (self.clone(), core.clone());
        core.runtime().spawn(async move {
            let ended = account.sign_in(&core, attempt, stopped).await;
            account.forget();
            let signed_in = matches!(ended, Ok(true));
            {
                let mut sign_in = account.sign_in.lock();
                if sign_in.running.as_ref().is_some_and(|running| running.attempt == attempt) {
                    sign_in.running = None;
                    sign_in.error = ended.err().map(|error| format!("{error:#}"));
                }
            }
            if signed_in {
                crate::errors::withdraw(&core, crate::share_claude::SIGN_IN_TITLE);
                if let Err(error) =
                    crate::config::patch(&core, json!({"claudeArtifacts": {"publish": true}})).await
                {
                    debug!(error = %format!("{error:#}"), "turning on publishing to claude.ai failed");
                }
            }
            let _ = core.events.emit(EVENT, Value::Null);
        });
        Ok(())
    }

    /// The sign-in `attempt`: true once Claude Code is signed in, false when
    /// the user stopped it.
    async fn sign_in(
        &self,
        core: &Core,
        attempt: u64,
        mut stopped: oneshot::Receiver<()>,
    ) -> Result<bool> {
        self.forget();
        if self.known().await.signed_in {
            return Ok(true);
        }
        let program = match self.program().await {
            Some(program) => program,
            None => {
                self.update(core, attempt, |running| running.installing = true);
                tokio::select! {
                    installed = self.install() => installed?,
                    _ = &mut stopped => return Ok(false),
                }
                self.update(core, attempt, |running| running.installing = false);
                self.program().await.context(
                    "Claude Code didn't install. Install it from code.claude.com, then try again.",
                )?
            }
        };
        let mut command = environment::grouped(&program).await?;
        command
            .args(["auth", "login", "--claudeai"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command
            .spawn(Leftovers::Kill)
            .context("Claude Code didn't start. Try again.")?;
        let stdin = child
            .take_stdin()
            .map(|stdin| Arc::new(tokio::sync::Mutex::new(stdin)));
        self.update(core, attempt, |running| running.stdin = stdin);
        let said = Arc::new(Mutex::new(String::new()));
        let readers = [
            child
                .take_stdout()
                .map(|out| Box::new(out) as Box<dyn AsyncRead + Send + Unpin>),
            child
                .take_stderr()
                .map(|err| Box::new(err) as Box<dyn AsyncRead + Send + Unpin>),
        ]
        .into_iter()
        .flatten()
        .map(|pipe| self.watch(core, attempt, pipe, said.clone()))
        .collect::<Vec<_>>();
        let reading = futures_util::future::join_all(readers);
        enum Ended {
            Exited(std::io::Result<std::process::ExitStatus>),
            Stopped,
            TooLong,
        }
        let ended = tokio::select! {
            exited = async {
                let (status, _) = tokio::join!(child.wait(), reading);
                status
            } => Ended::Exited(exited),
            _ = &mut stopped => Ended::Stopped,
            () = tokio::time::sleep(SIGN_IN_LIMIT) => Ended::TooLong,
        };
        let exited = match ended {
            Ended::Exited(exited) => exited,
            Ended::Stopped => {
                let _ = child.end().await;
                return Ok(false);
            }
            Ended::TooLong => {
                let _ = child.end().await;
                bail!("The sign-in took too long. Try again.");
            }
        };
        let exited = exited.context("Claude Code's sign-in didn't finish. Try again.")?;
        if exited.success() {
            self.forget();
            if self.known().await.signed_in {
                return Ok(true);
            }
        }
        let said = said.lock().clone();
        let last = said
            .lines()
            .rev()
            .map(|line| {
                let line = line.trim();
                // The prompt for a code ends with no line break.
                line.split_once("if prompted >")
                    .map_or(line, |(_, rest)| rest.trim())
            })
            .find(|line| {
                !line.is_empty()
                    && !SIGN_IN_URL.is_match(line)
                    && !line.starts_with("Opening browser")
                    && !line.starts_with("If the browser")
            })
            .unwrap_or_default()
            .chars()
            .take(300)
            .collect::<String>();
        if last.is_empty() {
            bail!("The sign-in didn't finish. Try again.");
        }
        bail!("The sign-in didn't finish: {last}");
    }

    /// Reads one of Claude Code's outputs into `said`, noting the sign-in
    /// page once it names it.
    async fn watch(
        &self,
        core: &Core,
        attempt: u64,
        mut pipe: Box<dyn AsyncRead + Send + Unpin>,
        said: Arc<Mutex<String>>,
    ) {
        let mut buffer = [0u8; 4096];
        while let Ok(read) = pipe.read(&mut buffer).await {
            if read == 0 {
                break;
            }
            let url = {
                let mut said = said.lock();
                said.push_str(&String::from_utf8_lossy(&buffer[..read]));
                if said.len() > 64 * 1024 {
                    let cut = said.len() - 32 * 1024;
                    let cut = (cut..said.len())
                        .find(|at| said.is_char_boundary(*at))
                        .unwrap_or(0);
                    said.drain(..cut);
                }
                SIGN_IN_URL
                    .find(&said)
                    .map(|found| found.as_str().to_owned())
            };
            if let Some(url) = url {
                let new = self.sign_in.lock().running.as_ref().is_some_and(|running| {
                    running.attempt == attempt && running.url.as_ref() != Some(&url)
                });
                if new {
                    self.update(core, attempt, |running| running.url = Some(url));
                }
            }
        }
    }

    /// Changes sign-in `attempt`, while it runs, and says so.
    fn update(&self, core: &Core, attempt: u64, change: impl FnOnce(&mut Running)) {
        {
            let mut sign_in = self.sign_in.lock();
            let Some(running) = sign_in
                .running
                .as_mut()
                .filter(|running| running.attempt == attempt)
            else {
                return;
            };
            change(running);
        }
        let _ = core.events.emit(EVENT, Value::Null);
    }

    /// Installs Claude Code with its official installer.
    async fn install(&self) -> Result<()> {
        let (program, args) = match &self.installer {
            Some((program, args)) => (program.clone().into_os_string(), args.clone()),
            None if cfg!(windows) => (
                "powershell".into(),
                vec![
                    "-NoProfile".to_owned(),
                    "-Command".to_owned(),
                    "irm https://claude.ai/install.ps1 | iex".to_owned(),
                ],
            ),
            None => (
                "bash".into(),
                vec![
                    "-c".to_owned(),
                    "curl -fsSL https://claude.ai/install.sh | bash".to_owned(),
                ],
            ),
        };
        let mut command = environment::grouped(&program).await?;
        command
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let output = command
            .output(Some(INSTALL_LIMIT), Leftovers::Kill)
            .await
            .context(
                "Claude Code didn't install. Install it from code.claude.com, then try again.",
            )?;
        debug!(
            status = %output.status,
            stdout = %String::from_utf8_lossy(&output.stdout),
            stderr = %String::from_utf8_lossy(&output.stderr),
            "installed Claude Code"
        );
        if !output.status.success() {
            bail!("Claude Code didn't install. Install it from code.claude.com, then try again.");
        }
        Ok(())
    }

    /// Passes the code the sign-in page showed to Claude Code.
    pub async fn code(&self, code: &str) -> Result<()> {
        let code = code.trim();
        if code.is_empty() || code.contains(['\n', '\r']) {
            bail!("Paste the code the sign-in page shows.");
        }
        let stdin = self
            .sign_in
            .lock()
            .running
            .as_ref()
            .and_then(|running| running.stdin.clone())
            .context("No sign-in is waiting for a code. Sign in again.")?;
        let mut stdin = stdin.lock().await;
        stdin.write_all(format!("{code}\n").as_bytes()).await?;
        stdin.flush().await?;
        Ok(())
    }

    /// Stops the sign-in under way.
    pub fn cancel(&self, core: &Core) {
        let stop = {
            let mut sign_in = self.sign_in.lock();
            sign_in.error = None;
            sign_in
                .running
                .as_mut()
                .and_then(|running| running.stop.take())
        };
        if let Some(stop) = stop {
            let _ = stop.send(());
        }
        let _ = core.events.emit(EVENT, Value::Null);
    }

    /// Signs Claude Code out on this computer, which stops publishing.
    pub async fn sign_out(&self, core: &Core) -> Result<()> {
        if let Some(program) = self.program().await {
            let mut command = environment::grouped(&program).await?;
            command
                .args(["auth", "logout"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped());
            let output = command.output(Some(ASK_LIMIT), Leftovers::Kill).await?;
            if !output.status.success() {
                let said = String::from_utf8_lossy(&output.stderr);
                bail!("Claude Code didn't sign out: {}", said.trim());
            }
        }
        self.forget();
        self.sign_in.lock().error = None;
        crate::config::patch(core, json!({"claudeArtifacts": {"publish": false}})).await?;
        let _ = core.events.emit(EVENT, Value::Null);
        Ok(())
    }
}
