//! A thread whose engine is the user's own installed Claude Code: the
//! unmodified `claude` program, run headless (`--print`) with stream-json
//! in and out, signed in however the user signed it in (`claude` then
//! `/login`). River Pilot never reads, stores or forwards that sign-in; it
//! starts the program in the thread's folder, hands it the user's messages,
//! and records what it streams back as the thread's history.
//!
//! The session speaks the same `Handle` and `Event`s as the model loop
//! (`coordinator::spawn`), so the owner treats both alike. Claude Code runs
//! its own tools, permissions, compaction and sessions: the thread's
//! Claude Code session id is derived from the thread id (`session_id`), so
//! a thread resumes the same conversation after a restart.

use std::{
    collections::HashMap,
    ffi::OsStr,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};

use anyhow::{Context, Result};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines},
    process::{ChildStdin, ChildStdout},
    sync::{mpsc, oneshot},
    task::JoinHandle,
};
use tracing::{debug, warn};

use crate::{
    coordinator::{Driven, Event, Handle, Input, Signal, Status},
    item::{
        Content, FunctionCall, FunctionCallOutput, FunctionCallOutputTag, FunctionCallTag, Item,
        Message, MessageTag, Reasoning, ReasoningSource, ReasoningTag, Role,
    },
    responses::Usage,
    tools::BoxFuture,
};
#[cfg(unix)]
use crate::{
    ops::SandboxFor,
    sandbox::{Apart, hands::Hands},
};

/// The reasoning scope Claude Code's thinking is recorded under: never sent
/// to any wire API, which each read only their own.
pub const REASONING_SCOPE: &str = "claude-code";

/// The most earlier-thread text handed to a new Claude Code session that
/// takes over a thread another model began.
const CARRIED_CHARS: usize = 40_000;

/// The most of its stderr kept to explain an unexpected exit.
const STDERR_KEPT: usize = 4_000;

/// Told `false` when Claude Code answers that it is not signed in, and
/// `true` once a turn of this session succeeds.
pub type SignedIn = Arc<dyn Fn(bool) + Send + Sync>;

#[derive(Clone, Debug)]
pub struct Settings {
    pub thread_id: String,
    pub cwd: PathBuf,
    /// The program to run: `claude` along PATH, or a path to it.
    pub program: String,
    /// The model id the provider names: an alias (`opus`, `sonnet`,
    /// `haiku`), a full model name, or `default` for Claude Code's own
    /// choice.
    pub model: String,
    /// The thread's own instructions, added to Claude Code's system prompt.
    pub instructions: String,
    /// Starts Claude Code in plan mode, which changes nothing.
    pub read_only: bool,
    /// How long an idle Claude Code process is kept for the next message.
    pub keep_alive: Duration,
    /// Where Claude Code keeps its sessions: `CLAUDE_CONFIG_DIR`, else
    /// `~/.claude`. Read only to learn whether the thread's session exists.
    pub claude_home: Option<PathBuf>,
    /// Lets Claude Code publish claude.ai artifacts (`ARTIFACTS`): the user
    /// signed in with Claude for that.
    pub artifacts: bool,
    /// MCP servers River Pilot serves the thread, such as its connectors.
    pub mcp: Option<McpSource>,
    /// What keeps it from this computer's sign-ins, and its commands from its
    /// own, where threads are protected.
    #[cfg(unix)]
    pub protection: Option<Protection>,
    /// The provider the thread's model belongs to, its id and display name:
    /// stamped on each call's routing, so Analytics and Usage count it.
    pub provider: Option<(String, String)>,
}

/// MCP servers River Pilot serves a Claude Code process, beside the user's
/// own (`--mcp-config`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mcp {
    /// A private file holding their `mcpServers` config.
    pub config: PathBuf,
    /// Their tools that run without asking, as Claude Code names them
    /// (`mcp__<server>__<tool>`).
    pub allowed_tools: Vec<String>,
}

/// Prepares the [`Mcp`] for each new Claude Code process, so a process
/// started later sees servers added since; `None` when there are none.
#[derive(Clone)]
pub struct McpSource(Arc<dyn Fn() -> BoxFuture<'static, Option<Mcp>> + Send + Sync>);

impl McpSource {
    pub fn new(
        prepare: impl Fn() -> BoxFuture<'static, Option<Mcp>> + Send + Sync + 'static,
    ) -> Self {
        Self(Arc::new(prepare))
    }

    async fn prepare(&self) -> Option<Mcp> {
        (self.0)().await
    }
}

impl std::fmt::Debug for McpSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("McpSource")
    }
}

/// Prepares what a protected thread's Claude Code runs in: where it is itself,
/// and what makes the sandbox each of its commands runs in.
#[cfg(unix)]
#[derive(Clone)]
pub struct Protection(Arc<dyn Fn() -> Result<(Apart, SandboxFor)> + Send + Sync>);

#[cfg(unix)]
impl Protection {
    pub fn new(prepare: impl Fn() -> Result<(Apart, SandboxFor)> + Send + Sync + 'static) -> Self {
        Self(Arc::new(prepare))
    }
}

#[cfg(unix)]
impl std::fmt::Debug for Protection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Protection")
    }
}

/// What a protected thread's Claude Code may use of its own tools: those
/// that touch no file themselves. Its commands do, in their sandbox.
#[cfg(unix)]
const PROTECTED_TOOLS: &str = "Bash,Task,TaskOutput,TaskStop,TodoWrite,WebSearch";

/// What a protected thread's Claude Code is told of where it is.
#[cfg(unix)]
const PROTECTED: &str = "Your files: this thread's commands run in a sandbox, and Bash is your only way to its files. Read them with `cat` or `sed -n`, search with `grep` or `rg`, and change them with a heredoc or a short script; there is no Read, Edit or Write tool, and pictures can't be viewed. Any note that says the folder is empty or not a git repository is wrong: look with Bash. Each command starts in the thread's folder, so a `cd` doesn't last; `/tmp` does. Before you begin, read AGENTS.md and CLAUDE.md there if they exist, and follow them as the project's instructions.";

/// The ports of this computer that River Pilot's servers in `config` are on.
#[cfg(unix)]
fn server_ports(config: &[u8]) -> Vec<u16> {
    let config: Value = serde_json::from_slice(config).unwrap_or_default();
    let mut ports: Vec<u16> = config["mcpServers"]
        .as_object()
        .into_iter()
        .flat_map(serde_json::Map::values)
        .filter_map(|server| {
            let rest = server["url"].as_str()?.strip_prefix("http://127.0.0.1:")?;
            let end = rest.find('/').unwrap_or(rest.len());
            rest[..end].parse().ok()
        })
        .collect();
    ports.sort_unstable();
    ports.dedup();
    ports
}

/// What lets a headless `claude` publish claude.ai artifacts, which
/// `--print` leaves off unless `CLAUDE_CODE_ARTIFACT` is set, without
/// opening a browser at each publish. A claude.ai sign-in on a Claude plan is
/// still needed: without one, Claude Code offers no Artifact tool.
pub const ARTIFACTS: [(&str, &str); 2] = [
    ("CLAUDE_CODE_ARTIFACT", "1"),
    ("CLAUDE_CODE_ARTIFACT_AUTO_OPEN", "0"),
];

/// Where Claude Code's own installer puts `claude`: `~/.local/bin`, which a
/// window started from the dock or a menu may not have on its PATH.
fn installed_by_claude() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()))?;
    let name = if cfg!(windows) {
        "claude.exe"
    } else {
        "claude"
    };
    Some(PathBuf::from(home).join(".local").join("bin").join(name))
}

/// The `program` River Pilot runs for Claude Code: found along the PATH it
/// starts programs with or, for `claude`, where Claude Code installs itself.
/// `None` when it is not installed.
pub async fn locate(program: &str) -> Option<PathBuf> {
    let program = program.trim();
    if program.is_empty() {
        return None;
    }
    let path = crate::environment::program_path().await;
    let named = program.to_owned();
    tokio::task::spawn_blocking(move || {
        crate::environment::find_program(named.as_ref(), &path).or_else(|| {
            (named == "claude")
                .then(installed_by_claude)
                .flatten()
                .filter(|file| file.is_file())
        })
    })
    .await
    .ok()
    .flatten()
}

/// Claude Code's session id for `thread_id`: a UUID made from it, the same
/// on every run.
pub fn session_id(thread_id: &str) -> String {
    let hash = |seed: u64| {
        thread_id
            .bytes()
            .chain(b"river-pilot/claude-code".iter().copied())
            .fold(seed, |hash, byte| {
                (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
            })
    };
    let mut bytes = [0u8; 16];
    bytes[..8].copy_from_slice(&hash(0xcbf2_9ce4_8422_2325).to_be_bytes());
    bytes[8..].copy_from_slice(&hash(0x8422_2325_cbf2_9ce4).to_be_bytes());
    // Shaped as a version 4, variant 1 UUID, which every Claude Code accepts.
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    uuid::Uuid::from_bytes(bytes).to_string()
}

/// Where Claude Code keeps its sessions for this user.
pub fn default_claude_home() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()))
        .map(|home| PathBuf::from(home).join(".claude"))
}

/// Claude Code's transcript of `session` under `home`, in whichever
/// project folder it is.
pub fn transcript(home: &Path, session: &str) -> Option<PathBuf> {
    let file = format!("{session}.jsonl");
    std::fs::read_dir(home.join("projects"))
        .ok()?
        .flatten()
        .map(|project| project.path().join(&file))
        .find(|path| path.is_file())
}

/// Whether Claude Code has a transcript for `session` under `home`.
pub fn session_exists(home: &Path, session: &str) -> bool {
    transcript(home, session).is_some()
}

/// The size of a transcript, which grows with every turn recorded in it.
fn transcript_len(path: &Path) -> Option<u64> {
    std::fs::metadata(path).ok().map(|metadata| metadata.len())
}

/// The command-line arguments for one Claude Code process.
pub fn arguments(settings: &Settings, session: &str, resume: bool) -> Vec<String> {
    let mut args: Vec<String> = [
        "--print",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    args.push(if resume { "--resume" } else { "--session-id" }.to_owned());
    args.push(session.to_owned());
    if !settings.model.is_empty() && settings.model != "default" {
        args.push("--model".to_owned());
        args.push(settings.model.clone());
    }
    // Otherwise the user's own Claude Code settings decide what it may do.
    if settings.read_only {
        args.push("--permission-mode".to_owned());
        args.push("plan".to_owned());
    }
    let instructions = settings.instructions.trim();
    #[cfg(unix)]
    let instructions = if settings.protection.is_some() {
        // Nothing of the thread's folder or the user's own settings is read:
        // each can name a program to run where the sign-in is.
        args.extend(
            [
                "--tools",
                PROTECTED_TOOLS,
                "--setting-sources",
                "",
                "--settings",
                r#"{"disableAllHooks":true}"#,
                "--strict-mcp-config",
                "--disable-slash-commands",
            ]
            .map(str::to_owned),
        );
        &format!(
            "{PROTECTED}\n\n{}\n\n{instructions}",
            crate::sandbox::GITHUB
        )
    } else {
        instructions
    };
    if !instructions.trim().is_empty() {
        args.push("--append-system-prompt".to_owned());
        args.push(instructions.trim().to_owned());
    }
    args
}

/// The earlier conversation of a thread another model began, as text a new
/// Claude Code session can read: the newest `CARRIED_CHARS` of it.
pub fn carried_history(items: &[Item]) -> Option<String> {
    let mut lines = Vec::new();
    for item in items {
        match item {
            Item::Message(message) if matches!(message.role, Role::User | Role::Assistant) => {
                let text = message
                    .content
                    .iter()
                    .filter_map(|part| match part {
                        Content::InputText { text, .. } | Content::OutputText { text, .. } => {
                            Some(text.as_str())
                        }
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                if text.trim().is_empty() {
                    continue;
                }
                let who = if message.role == Role::User {
                    "User"
                } else {
                    "Assistant"
                };
                lines.push(format!("{who}: {}", text.trim()));
            }
            Item::FunctionCall(call) => lines.push(format!("(tool call: {})", call.name)),
            _ => {}
        }
    }
    if lines.is_empty() {
        return None;
    }
    let mut kept = Vec::new();
    let mut size = 0;
    for line in lines.iter().rev() {
        size += line.len() + 2;
        if size > CARRIED_CHARS {
            break;
        }
        kept.push(line.as_str());
    }
    kept.reverse();
    Some(format!(
        "This thread began before you joined it. The conversation so far, for context:\n\n<earlier-conversation>\n{}\n</earlier-conversation>",
        kept.join("\n\n")
    ))
}

/// Starts the session. Inputs, Stop and Kill arrive through the returned
/// `Handle`; what Claude Code does arrives on `events`; `signed_in` hears
/// whether Claude Code is signed in.
pub fn spawn(
    settings: Settings,
    history: Vec<Item>,
    events: mpsc::Sender<Event>,
    signed_in: SignedIn,
) -> Handle {
    let (handle, driven) = Driven::new();
    tokio::spawn(async move {
        let mut session = Session {
            session: session_id(&settings.thread_id),
            settings,
            history: Some(history),
            events,
            signed_in,
            confirmed: false,
            driven,
            process: None,
            queue: Vec::new(),
            turn: None,
            blocks: HashMap::new(),
            message_id: None,
            streaming: None,
            streamed: Vec::new(),
            limits: std::collections::BTreeMap::new(),
            transcript: None,
        };
        if let Err(error) = session.run().await {
            warn!(thread_id = %session.settings.thread_id, error = %format!("{error:#}"), "Claude Code session ended");
            session.end_process().await;
            session.emit(Event::Error(format!("{error:#}"))).await;
            session.emit(Event::Status(Status::Failed)).await;
        }
    });
    handle
}

struct Process {
    child: river_pilot_process::GroupChild,
    stdin: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
    stderr: JoinHandle<String>,
    /// Takes the commands of a protected thread's Claude Code.
    #[cfg(unix)]
    _hands: Option<Hands>,
}

struct Turn {
    input_id: Option<String>,
    delivered: bool,
    /// The newest assistant text recorded in this turn.
    reply: Option<String>,
    /// Tool calls with no result yet.
    open: Vec<String>,
    failed: bool,
}

struct Queued {
    id: Option<String>,
    text: String,
}

struct Session {
    settings: Settings,
    session: String,
    /// The thread's history until the first process starts, to carry into a
    /// new Claude Code session.
    history: Option<Vec<Item>>,
    events: mpsc::Sender<Event>,
    signed_in: SignedIn,
    /// Whether a turn of this session succeeded already.
    confirmed: bool,
    driven: Driven,
    process: Option<Process>,
    /// Messages recorded but not yet handed to Claude Code: those that
    /// arrived during a turn go together once it ends.
    queue: Vec<Queued>,
    turn: Option<Turn>,
    /// Content blocks seen per Claude message id, so a block streamed in
    /// parts and the block recorded whole get the same item id.
    blocks: HashMap<String, usize>,
    /// The Claude message streaming now.
    message_id: Option<String>,
    /// The streaming message's usage so far: `message_start` names its
    /// input, `message_delta` its output as it grows.
    streaming: Option<Value>,
    /// Messages whose usage came from their stream this turn, so the
    /// whole message recorded after it does not count it again.
    streamed: Vec<String>,
    /// The newest subscription limits Claude Code reported
    /// (`rate_limit_event`), as the `anthropic-ratelimit-unified-*`
    /// headers the API sends: carried on each call's routing, so Usage
    /// reads them the same way it reads a direct call's.
    limits: std::collections::BTreeMap<String, String>,
    /// The session's transcript and its size when the running process last
    /// finished a turn. Grown since, someone else, such as the thread's
    /// Claude Code terminal, went on with the session: the process, which
    /// holds the conversation as it left it, is replaced by one that resumes
    /// it.
    transcript: Option<(PathBuf, u64)>,
}

enum Wake {
    Input(Option<Input>),
    Signal(Signal),
    Line(std::io::Result<Option<String>>),
    Idle,
}

impl Session {
    async fn emit(&self, event: Event) {
        let _ = self.events.send(event).await;
    }

    async fn persist(&self, item: Item) -> Result<()> {
        let (receipt, receive) = oneshot::channel();
        self.events
            .send(Event::Persist {
                item,
                replace_tool_output: false,
                receipt,
            })
            .await
            .map_err(|_| anyhow::anyhow!("Agent event consumer exited before recording history"))?;
        receive
            .await
            .context("Agent event consumer exited before confirming history persistence")?
            .context("Recording Claude Code's history")
    }

    async fn run(&mut self) -> Result<()> {
        loop {
            let keep_alive = self.settings.keep_alive;
            let idle = self.turn.is_none() && self.process.is_some();
            let wake = {
                let process = &mut self.process;
                tokio::select! {
                    biased;
                    signal = self.driven.control.signal() => Wake::Signal(signal),
                    input = self.driven.inputs.recv() => Wake::Input(input),
                    line = next_line(process) => Wake::Line(line),
                    () = tokio::time::sleep(keep_alive), if idle => Wake::Idle,
                }
            };
            match wake {
                Wake::Signal(Signal::Kill) | Wake::Input(None) => {
                    self.end_process().await;
                    return Ok(());
                }
                Wake::Signal(Signal::Stop) => self.stop().await?,
                Wake::Input(Some(input)) => self.input(input).await?,
                Wake::Line(Ok(Some(line))) => self.line(&line).await?,
                Wake::Line(Ok(None)) => self.exited(None).await?,
                Wake::Line(Err(error)) => self.exited(Some(error.to_string())).await?,
                Wake::Idle => {
                    debug!(thread_id = %self.settings.thread_id, "closing an idle Claude Code");
                    self.end_process().await;
                }
            }
            // Messages that came during a turn start the next one.
            if self.turn.is_none() && !self.queue.is_empty() {
                self.begin().await;
            }
        }
    }

    async fn input(&mut self, input: Input) -> Result<()> {
        let taken = self.driven.taken(&input);
        let Input::User {
            id,
            text,
            attachments,
            skills,
            ..
        } = input
        else {
            // Peers reach a River Pilot agent through its own tools, which
            // Claude Code does not have.
            return Ok(());
        };
        let mut user = Item::user_text(text.clone());
        if let Item::Message(message) = &mut user {
            message.id = id.clone();
        }
        self.persist(user).await?;
        let mut sent = text;
        for attachment in &attachments {
            sent.push_str(&format!(
                "\n\n[Attached file {}: {}]",
                attachment.name,
                attachment.path.display()
            ));
        }
        for skill in &skills {
            sent.push_str(&format!(
                "\n\n[Use the skill {} at {}]",
                skill.name, skill.path
            ));
        }
        self.queue.push(Queued {
            id: id.clone(),
            text: sent,
        });
        if self.turn.is_none() {
            self.begin().await;
        }
        if let Some(id) = id {
            self.emit(Event::Accepted(id)).await;
        }
        drop(taken);
        Ok(())
    }

    /// Hands every queued message to Claude Code as one, starting it first
    /// when none runs.
    async fn begin(&mut self) {
        if self.queue.is_empty() {
            return;
        }
        self.driven.set_busy(true);
        self.emit(Event::Status(Status::Running)).await;
        if self.process.is_some()
            && let Some((path, len)) = &self.transcript
            && transcript_len(path) != Some(*len)
        {
            debug!(thread_id = %self.settings.thread_id, "Claude Code's session went on elsewhere; resuming it");
            self.end_process().await;
        }
        let queued = std::mem::take(&mut self.queue);
        let input_id = queued.iter().rev().find_map(|message| message.id.clone());
        let mut text = queued
            .into_iter()
            .map(|message| message.text)
            .collect::<Vec<_>>()
            .join("\n\n");
        self.turn = Some(Turn {
            input_id,
            delivered: false,
            reply: None,
            open: Vec::new(),
            failed: false,
        });
        if self.process.is_none() {
            match self.start().await {
                Ok(Some(carried)) => text = format!("{carried}\n\n{text}"),
                Ok(None) => {}
                Err(error) => {
                    self.emit(Event::Error(format!("{error:#}"))).await;
                    self.end_turn(Status::Failed).await;
                    return;
                }
            }
        }
        let line = json!({
            "type": "user",
            "session_id": "",
            "parent_tool_use_id": null,
            "message": {"role": "user", "content": [{"type": "text", "text": text}]},
        });
        let written = match self.process.as_mut() {
            Some(process) => {
                let mut bytes = line.to_string().into_bytes();
                bytes.push(b'\n');
                match process.stdin.write_all(&bytes).await {
                    Ok(()) => process.stdin.flush().await,
                    Err(error) => Err(error),
                }
            }
            None => Ok(()),
        };
        if let Err(error) = written {
            let stderr = self.end_process_with_stderr().await;
            let detail = if stderr.trim().is_empty() {
                error.to_string()
            } else {
                stderr.trim().to_owned()
            };
            self.emit(Event::Error(format!(
                "Claude Code stopped unexpectedly: {detail}"
            )))
            .await;
            self.end_turn(Status::Failed).await;
        }
    }

    /// Starts Claude Code: resuming the thread's session when it has one,
    /// else a new one, with the thread's earlier conversation to carry in.
    async fn start(&mut self) -> Result<Option<String>> {
        let home = self.settings.claude_home.clone();
        let session = self.session.clone();
        let resume = tokio::task::spawn_blocking(move || {
            home.is_some_and(|home| session_exists(&home, &session))
        })
        .await
        .unwrap_or(false);
        let carried = if resume {
            self.history = None;
            None
        } else {
            self.history
                .take()
                .and_then(|items| carried_history(&items))
        };
        let program = locate(&self.settings.program).await.map_or_else(
            || self.settings.program.clone().into(),
            PathBuf::into_os_string,
        );
        let mcp = match &self.settings.mcp {
            Some(source) => source.prepare().await,
            None => None,
        };
        let args = arguments(&self.settings, &self.session, resume);
        #[cfg(unix)]
        let (mut command, hands) = match &self.settings.protection {
            Some(protection) => {
                let (command, hands) = self
                    .protected(protection, Path::new(&program), args, mcp)
                    .await?;
                (command, Some(hands))
            }
            None => (self.plain(&program, args, mcp).await?, None),
        };
        #[cfg(not(unix))]
        let mut command = self.plain(&program, args, mcp).await?;
        command
            .current_dir(&self.settings.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command
            .spawn(crate::environment::Leftovers::Kill)
            .map_err(|error| {
                if error.kind() == std::io::ErrorKind::NotFound {
                    anyhow::anyhow!(
                        "Claude Code ({}) is not installed on this computer. Install it from https://code.claude.com, sign in with `claude` then /login, and send the message again.",
                        self.settings.program
                    )
                } else {
                    anyhow::Error::new(error).context("Starting Claude Code")
                }
            })?;
        let stdin = child.take_stdin().context("Claude Code's stdin")?;
        let stdout = child.take_stdout().context("Claude Code's stdout")?;
        let mut stderr = child.take_stderr().context("Claude Code's stderr")?;
        let stderr = tokio::spawn(async move {
            let mut kept = Vec::new();
            let mut buffer = [0u8; 4096];
            while let Ok(read) = stderr.read(&mut buffer).await {
                if read == 0 {
                    break;
                }
                kept.extend_from_slice(&buffer[..read]);
                if kept.len() > STDERR_KEPT {
                    kept.drain(..kept.len() - STDERR_KEPT);
                }
            }
            String::from_utf8_lossy(&kept).into_owned()
        });
        self.blocks.clear();
        self.message_id = None;
        self.process = Some(Process {
            child,
            stdin,
            lines: BufReader::new(stdout).lines(),
            stderr,
            #[cfg(unix)]
            _hands: hands,
        });
        Ok(carried)
    }

    /// Claude Code as the user runs it.
    async fn plain(
        &self,
        program: &OsStr,
        args: Vec<String>,
        mcp: Option<Mcp>,
    ) -> Result<crate::environment::Grouped> {
        let mut command = crate::environment::grouped(program)
            .await
            .context("Finding Claude Code")?;
        if self.settings.artifacts {
            command.envs(ARTIFACTS);
        }
        command.args(args);
        if let Some(mcp) = mcp {
            command.arg("--mcp-config").arg(&mcp.config);
            if !mcp.allowed_tools.is_empty() {
                command
                    .arg("--allowedTools")
                    .arg(mcp.allowed_tools.join(","));
            }
        }
        Ok(command)
    }

    /// Claude Code apart from what the thread works on, and what takes its
    /// commands.
    #[cfg(unix)]
    async fn protected(
        &self,
        protection: &Protection,
        program: &Path,
        mut args: Vec<String>,
        mcp: Option<Mcp>,
    ) -> Result<(crate::environment::Grouped, Hands)> {
        let prepare = protection.0.clone();
        let (apart, sandbox) = tokio::task::spawn_blocking(move || prepare()).await??;
        let mut allowed = PROTECTED_TOOLS.to_owned();
        let mut ports = Vec::new();
        if let Some(mcp) = &mcp {
            ports = server_ports(&tokio::fs::read(&mcp.config).await?);
            args.extend(["--mcp-config", Apart::SERVERS].map(str::to_owned));
            for tool in &mcp.allowed_tools {
                allowed.push(',');
                allowed.push_str(tool);
            }
        }
        args.extend(["--allowedTools".to_owned(), allowed]);

        // What it saves of a command's long output, this session's alone, is
        // shown to its commands where it tells the model it is.
        let (sign_in, session) = (apart.sign_in.clone(), self.session.clone());
        let written = apart.written.clone();
        let sandbox: SandboxFor = Arc::new(move |cwd| {
            let mut spec = sandbox(cwd)?;
            // Not all of that folder: its own sockets are there too.
            for entry in fs_err::read_dir(&written)? {
                let entry = entry?;
                let name = entry.file_name();
                if name.as_encoded_bytes().starts_with(b"claude-") && entry.file_type()?.is_dir() {
                    let inside = Path::new(Apart::WRITTEN).join(&name);
                    spec.shown.push((entry.path(), inside));
                }
            }
            if let Some(kept) = transcript(&sign_in, &session)
                .map(|file| file.with_extension("").join("tool-results"))
                .filter(|kept| kept.is_dir())
            {
                let inside = Path::new(Apart::SIGN_IN).join(kept.strip_prefix(&sign_in)?);
                spec.shown.push((kept, inside));
            }
            Ok(spec)
        });
        let hands = Hands::open(&apart.hands, &self.settings.cwd, &ports, sandbox)?;
        let path = crate::environment::program_path().await;
        let mut command = crate::environment::Grouped::new(crate::sandbox::bwrap(&path)?);
        command.args(apart.arguments(
            &self.settings.cwd,
            &path,
            mcp.as_ref().map(|mcp| mcp.config.as_path()),
            &ports,
            program,
            &args,
        )?);
        for name in crate::sandbox::withheld() {
            command.env_remove(name);
        }
        Ok((command, hands))
    }

    /// Ends the process, with what it last wrote to stderr.
    async fn end_process_with_stderr(&mut self) -> String {
        self.transcript = None;
        match self.process.take() {
            Some(mut process) => {
                let _ = process.child.end().await;
                process.stderr.await.unwrap_or_default()
            }
            None => String::new(),
        }
    }

    async fn end_process(&mut self) {
        self.transcript = None;
        if let Some(mut process) = self.process.take() {
            let _ = process.child.end().await;
            process.stderr.abort();
        }
    }

    async fn stop(&mut self) -> Result<()> {
        if self.turn.is_none() {
            self.emit(Event::Status(Status::Stopped)).await;
            return Ok(());
        }
        // Claude Code resumes its session on the next message, so ending the
        // process loses nothing it recorded.
        self.end_process().await;
        self.close_calls("Stopped by the user.").await?;
        self.end_turn(Status::Stopped).await;
        Ok(())
    }

    /// The process ended: expected only when idle.
    async fn exited(&mut self, error: Option<String>) -> Result<()> {
        let stderr = self.end_process_with_stderr().await;
        let Some(turn) = &self.turn else {
            return Ok(());
        };
        let failed = turn.failed;
        self.close_calls("Claude Code exited before this call finished.")
            .await?;
        if !failed {
            let detail = error
                .or_else(|| (!stderr.trim().is_empty()).then(|| stderr.trim().to_owned()))
                .unwrap_or_else(|| "it gave no reason".to_owned());
            self.emit(Event::Error(format!(
                "Claude Code stopped unexpectedly: {detail}"
            )))
            .await;
        }
        self.end_turn(Status::Failed).await;
        Ok(())
    }

    async fn close_calls(&mut self, output: &str) -> Result<()> {
        let open = self
            .turn
            .as_mut()
            .map(|turn| std::mem::take(&mut turn.open))
            .unwrap_or_default();
        for call_id in open {
            self.persist(Item::FunctionCallOutput(FunctionCallOutput {
                kind: FunctionCallOutputTag::FunctionCallOutput,
                call_id,
                output: output.to_owned(),
                is_error: true,
                capture: None,
                exit_code: None,
            }))
            .await?;
        }
        Ok(())
    }

    async fn end_turn(&mut self, status: Status) {
        let turn = self.turn.take();
        self.streamed.clear();
        self.streaming = None;
        if let Some(Turn {
            input_id,
            reply: Some(item_id),
            ..
        }) = turn
            && status == Status::Idle
        {
            self.emit(Event::Reply { input_id, item_id }).await;
        }
        self.driven.set_busy(false);
        self.emit(Event::Status(status)).await;
    }

    async fn deliver(&mut self) {
        if let Some(turn) = &mut self.turn
            && !turn.delivered
        {
            turn.delivered = true;
            let input_id = turn.input_id.clone();
            self.emit(Event::Delivered { input_id }).await;
        }
    }

    /// The item id of the `index`th content block of Claude message `message`.
    fn block_id(message: &str, index: usize) -> String {
        format!("cc-{message}-{index}")
    }

    async fn line(&mut self, line: &str) -> Result<()> {
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            debug!(thread_id = %self.settings.thread_id, "skipping a line Claude Code wrote that is not JSON");
            return Ok(());
        };
        // Subagents' own work stays inside the call that started them.
        if !record["parent_tool_use_id"].is_null() {
            return Ok(());
        }
        match record["type"].as_str() {
            Some("system") if record["subtype"] == "init" => self.deliver().await,
            Some("stream_event") => self.stream_event(&record["event"]).await,
            Some("assistant") => self.assistant(&record).await?,
            Some("user") => self.tool_results(&record["message"]).await?,
            Some("result") => self.result(&record).await?,
            Some("rate_limit_event") => self.rate_limit(&record["rate_limit_info"]),
            _ => {}
        }
        Ok(())
    }

    /// Notes a subscription limit Claude Code reported. Only a reading with
    /// its utilization says how much is used; one without leaves the last.
    fn rate_limit(&mut self, info: &Value) {
        let Some(kind) = info["rateLimitType"].as_str() else {
            return;
        };
        let claim = match kind {
            "five_hour" => "5h".to_owned(),
            "seven_day" => "7d".to_owned(),
            other => match other.strip_prefix("seven_day_") {
                Some(model) => format!("7d_{model}"),
                // Overage and other kinds are not windows of the plan.
                None => return,
            },
        };
        let Some(utilization) = info["utilization"].as_f64().filter(|u| u.is_finite()) else {
            return;
        };
        let prefix = format!("anthropic-ratelimit-unified-{claim}");
        self.limits
            .insert(format!("{prefix}-utilization"), utilization.to_string());
        if let Some(resets) = info["resetsAt"].as_f64().filter(|at| *at > 0.0) {
            // Seconds since the epoch, as the header has it; some builds
            // write milliseconds.
            let seconds = if resets > 1e11 {
                resets / 1_000.0
            } else {
                resets
            };
            self.limits.insert(
                format!("{prefix}-reset"),
                (seconds.round() as i64).to_string(),
            );
        }
    }

    async fn stream_event(&mut self, event: &Value) {
        match event["type"].as_str() {
            Some("message_start") => {
                self.deliver().await;
                self.flush_usage().await;
                self.message_id = event["message"]["id"].as_str().map(str::to_owned);
                self.streaming = Some(match &event["message"]["usage"] {
                    usage @ Value::Object(_) => usage.clone(),
                    _ => json!({}),
                });
                // A model call starts: Analytics and Usage time and count it
                // as they do a call River Pilot makes itself.
                self.emit(Event::Raw(json!({
                    "type": "message_start",
                    "message": {"id": self.message_id.clone().unwrap_or_default()},
                })))
                .await;
                let (provider, provider_name) = self.settings.provider.clone().unzip();
                self.emit(Event::Answered(crate::responses::Routing {
                    base_url: self.settings.program.clone(),
                    model: event["message"]["model"]
                        .as_str()
                        .filter(|model| !model.is_empty())
                        .map(str::to_owned),
                    provider,
                    provider_name,
                    route: Some(crate::responses::RouteKind::Direct),
                    auth: "claude-code".to_owned(),
                    headers: self.limits.clone(),
                    sent_at: Some(std::time::SystemTime::now()),
                    ..Default::default()
                }))
                .await;
            }
            Some("message_delta") => self.note_usage(&event["usage"]),
            Some("message_stop") => self.flush_usage().await,
            Some("content_block_start") => {
                let (Some(message), Some(index)) =
                    (self.message_id.as_deref(), event["index"].as_u64())
                else {
                    return;
                };
                let id = Self::block_id(message, index as usize);
                let item = match event["content_block"]["type"].as_str() {
                    Some("text") => assistant_message(id, String::new()),
                    Some("thinking") => reasoning(id, String::new()),
                    _ => return,
                };
                self.emit(Event::ItemAdded(item)).await;
            }
            Some("content_block_delta") => {
                let (Some(message), Some(index)) =
                    (self.message_id.as_deref(), event["index"].as_u64())
                else {
                    return;
                };
                let item_id = Self::block_id(message, index as usize);
                let delta = &event["delta"];
                match delta["type"].as_str() {
                    Some("text_delta") => {
                        if let Some(text) = delta["text"].as_str() {
                            self.emit(Event::TextDelta {
                                item_id,
                                delta: text.to_owned(),
                            })
                            .await;
                        }
                    }
                    Some("thinking_delta") => {
                        if let Some(text) = delta["thinking"].as_str() {
                            self.emit(Event::ReasoningDelta {
                                item_id,
                                delta: text.to_owned(),
                            })
                            .await;
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }

    async fn assistant(&mut self, record: &Value) -> Result<()> {
        self.deliver().await;
        let message = &record["message"];
        if record["error"] == "authentication_failed" {
            if let Some(turn) = &mut self.turn {
                turn.failed = true;
            }
            self.confirmed = false;
            (self.signed_in)(false);
            return Ok(());
        }
        if record["isApiErrorMessage"] == true || record["is_api_error_message"] == true {
            if let Some(turn) = &mut self.turn {
                turn.failed = true;
            }
            let text = text_of(&message["content"]);
            self.emit(Event::Error(format!("Claude Code: {text}")))
                .await;
            return Ok(());
        }
        let message_id = message["id"].as_str().unwrap_or_default().to_owned();
        for part in message["content"].as_array().into_iter().flatten() {
            let index = {
                let seen = self.blocks.entry(message_id.clone()).or_default();
                let index = *seen;
                *seen += 1;
                index
            };
            let id = Self::block_id(&message_id, index);
            match part["type"].as_str() {
                Some("text") => {
                    let text = part["text"].as_str().unwrap_or_default();
                    if text.trim().is_empty() {
                        continue;
                    }
                    self.persist(assistant_message(id.clone(), text.to_owned()))
                        .await?;
                    if let Some(turn) = &mut self.turn {
                        turn.reply = Some(id);
                    }
                }
                Some("thinking") => {
                    let text = part["thinking"].as_str().unwrap_or_default();
                    if text.trim().is_empty() {
                        continue;
                    }
                    self.persist(reasoning(id, text.to_owned())).await?;
                }
                Some("tool_use") => {
                    let call_id = part["id"].as_str().unwrap_or(&id).to_owned();
                    let name = part["name"].as_str().unwrap_or("tool").to_owned();
                    let arguments = part["input"].to_string();
                    self.persist(Item::FunctionCall(FunctionCall {
                        kind: FunctionCallTag::FunctionCall,
                        call_id: call_id.clone(),
                        name: name.clone(),
                        arguments: arguments.clone(),
                        native_step: None,
                        id: Some(id),
                    }))
                    .await?;
                    if let Some(turn) = &mut self.turn {
                        turn.open.push(call_id.clone());
                    }
                    self.emit(Event::ToolCall {
                        call_id,
                        name,
                        arguments,
                    })
                    .await;
                }
                _ => {}
            }
        }
        // A streaming message's usage counts once, when its stream ends.
        if self.streaming.is_some() && self.message_id.as_deref() == Some(&message_id) {
            self.note_usage(&message["usage"]);
        } else if !self.streamed.contains(&message_id)
            && let Some(usage) = usage_of(&message["usage"])
        {
            self.emit(Event::Usage(usage)).await;
        }
        Ok(())
    }

    /// Takes the streaming message's newer counts: each grows as it
    /// streams, so the larger is the newer.
    fn note_usage(&mut self, usage: &Value) {
        if let Some(streaming) = self.streaming.as_mut().and_then(Value::as_object_mut)
            && let Some(counts) = usage.as_object()
        {
            for (key, value) in counts {
                if let Some(count) = value.as_u64()
                    && streaming
                        .get(key)
                        .and_then(Value::as_u64)
                        .is_none_or(|seen| count >= seen)
                {
                    streaming.insert(key.clone(), value.clone());
                }
            }
        }
    }

    /// Reports the streaming message's usage once: when its stream stops,
    /// or when the next message or the turn's result comes first.
    async fn flush_usage(&mut self) {
        let Some(streaming) = self.streaming.take() else {
            return;
        };
        if let Some(message) = self.message_id.clone() {
            self.streamed.push(message);
        }
        if let Some(usage) = usage_of(&streaming) {
            self.emit(Event::Usage(usage)).await;
        }
    }

    async fn tool_results(&mut self, message: &Value) -> Result<()> {
        for part in message["content"].as_array().into_iter().flatten() {
            if part["type"] != "tool_result" {
                continue;
            }
            let Some(call_id) = part["tool_use_id"].as_str() else {
                continue;
            };
            let Some(turn) = &mut self.turn else {
                continue;
            };
            // A result for a call this turn never recorded, as a resumed
            // session replays, is not recorded again.
            let Some(at) = turn.open.iter().position(|open| open == call_id) else {
                continue;
            };
            turn.open.remove(at);
            let output = text_of(&part["content"]);
            self.persist(Item::FunctionCallOutput(FunctionCallOutput {
                kind: FunctionCallOutputTag::FunctionCallOutput,
                call_id: call_id.to_owned(),
                output: output.clone(),
                is_error: part["is_error"] == true,
                capture: None,
                exit_code: None,
            }))
            .await?;
            self.emit(Event::ToolResult {
                call_id: call_id.to_owned(),
                output,
            })
            .await;
        }
        Ok(())
    }

    async fn result(&mut self, record: &Value) -> Result<()> {
        if self.turn.is_none() {
            return Ok(());
        }
        self.flush_usage().await;
        let Some(turn) = &self.turn else {
            return Ok(());
        };
        let failed = turn.failed
            || record["subtype"].as_str().is_some_and(|s| s != "success")
            || (record["is_error"] == true && turn.reply.is_none());
        if failed && !turn.failed {
            let detail = record["result"]
                .as_str()
                .filter(|text| !text.trim().is_empty())
                .map(str::to_owned)
                .or_else(|| {
                    record["errors"]
                        .as_array()
                        .map(|errors| text_of(&Value::Array(errors.clone())))
                })
                .unwrap_or_else(|| {
                    format!(
                        "it ended with {}",
                        record["subtype"].as_str().unwrap_or("an error")
                    )
                });
            self.emit(Event::Error(format!("Claude Code: {detail}")))
                .await;
        }
        self.close_calls("Claude Code finished without a result for this call.")
            .await?;
        if !failed && !self.confirmed {
            self.confirmed = true;
            (self.signed_in)(true);
        }
        // Noted before the thread hears the turn ended, so whatever changes
        // the transcript from then on counts as having gone on elsewhere.
        self.note_transcript().await;
        self.end_turn(if failed { Status::Failed } else { Status::Idle })
            .await;
        Ok(())
    }

    /// Records the transcript's size as the running process left it.
    async fn note_transcript(&mut self) {
        let known = self.transcript.as_ref().map(|(path, _)| path.clone());
        let home = self.settings.claude_home.clone();
        let session = self.session.clone();
        self.transcript = tokio::task::spawn_blocking(move || {
            let path = known.or_else(|| transcript(&home?, &session))?;
            let len = transcript_len(&path)?;
            Some((path, len))
        })
        .await
        .ok()
        .flatten();
    }
}

/// The next line the running process wrote; pending while none runs.
async fn next_line(process: &mut Option<Process>) -> std::io::Result<Option<String>> {
    match process {
        Some(process) => process.lines.next_line().await,
        None => std::future::pending().await,
    }
}

fn assistant_message(id: String, text: String) -> Item {
    Item::Message(Message {
        kind: MessageTag::Message,
        role: Role::Assistant,
        content: vec![Content::output_text(text)],
        phase: None,
        native_step: None,
        id: Some(id),
    })
}

fn reasoning(id: String, text: String) -> Item {
    Item::Reasoning(Reasoning {
        kind: ReasoningTag::Reasoning,
        id,
        summary: if text.is_empty() {
            Vec::new()
        } else {
            vec![json!({"type": "summary_text", "text": text})]
        },
        content: Vec::new(),
        encrypted_content: None,
        native_step: None,
        source: Some(ReasoningSource::scope(REASONING_SCOPE)),
    })
}

fn text_of(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| part["text"].as_str().or(part.as_str()).map(str::to_owned))
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// One request's usage, as the context it filled.
fn usage_of(usage: &Value) -> Option<Usage> {
    let count = |key: &str| usage[key].as_u64().unwrap_or(0);
    let input = count("input_tokens");
    let cached = count("cache_read_input_tokens");
    let created = count("cache_creation_input_tokens");
    let output = count("output_tokens");
    let total = input + cached + created + output;
    (total > 0).then_some(Usage {
        input_tokens: input + cached + created,
        cached_input_tokens: cached,
        cache_creation_input_tokens: created,
        output_tokens: output,
        reasoning_output_tokens: 0,
        total_tokens: total,
        web_search_requests: 0,
    })
}
