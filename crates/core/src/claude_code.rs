//! Threads that run on the user's own installed Claude Code
//! (`Api::ClaudeCode`, `presets/claude-code.toml`): the glue between a
//! thread and `river_pilot_harness::claude_code`. Claude Code signs in on
//! its own (`claude`, then `/login`); River Pilot never sees that sign-in.

use std::{
    collections::HashMap,
    path::PathBuf,
    process::Stdio,
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};

use anyhow::{Result, bail};
use parking_lot::Mutex;
use river_pilot_harness::claude_code;

use crate::{app::Core, provider::Provider};

/// The Needs-you card shown while Claude Code is not signed in.
pub const SIGN_IN_TITLE: &str = "Sign in to Claude Code";

const SIGN_IN_TEXT: &str = "A thread runs on your Claude Code, which is not signed in on this computer. Open a terminal, run `claude`, type /login and sign in with your Claude account. Then send the thread's message again.";

/// How long a found Claude Code is taken as still installed.
const FOUND_FOR: Duration = Duration::from_secs(300);

/// How long `claude --version` may take.
const VERSION_DEADLINE: Duration = Duration::from_secs(20);

/// How long an idle Claude Code process waits for a thread's next message.
const KEEP_ALIVE: Duration = Duration::from_secs(600);

static FOUND: LazyLock<Mutex<HashMap<String, Instant>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Fails unless `provider`'s Claude Code program runs here: what the
/// provider check in Settings and the model picker report.
pub async fn require_installed(provider: &Provider) -> Result<()> {
    let program = provider.base_url.trim().to_owned();
    if FOUND
        .lock()
        .get(&program)
        .is_some_and(|at| at.elapsed() < FOUND_FOR)
    {
        return Ok(());
    }
    let missing = || {
        anyhow::anyhow!(
            "Claude Code ({program}) is not installed on this computer. Install it from https://code.claude.com, then run `claude` and type /login to sign in."
        )
    };
    let mut command = river_pilot_harness::environment::grouped(&program)
        .await
        .map_err(|_| missing())?;
    command
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let output = command
        .output(
            Some(VERSION_DEADLINE),
            river_pilot_harness::environment::Leftovers::Kill,
        )
        .await;
    match output {
        Ok(output) if output.status.success() => {
            FOUND.lock().insert(program, Instant::now());
            Ok(())
        }
        Ok(output) => bail!(
            "Claude Code ({program}) did not start: `{program} --version` exited with {}",
            output.status
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(missing()),
        Err(error) => bail!("Claude Code ({program}) did not start: {error}"),
    }
}

/// What a thread's Claude Code session runs with.
pub(crate) struct Start {
    pub thread_id: String,
    pub cwd: PathBuf,
    pub program: String,
    pub model: String,
    pub instructions: String,
    pub read_only: bool,
    pub history: Vec<river_pilot_harness::Item>,
    /// The model's provider, id and display name, stamped on its calls.
    pub provider: Option<(String, String)>,
}

/// Starts the session for a thread, its events on `events`.
pub(crate) fn spawn(
    core: &Core,
    start: Start,
    events: tokio::sync::mpsc::Sender<river_pilot_harness::Event>,
) -> river_pilot_harness::Handle {
    let mcp = mcp_source(core, &start.thread_id, start.read_only);
    #[cfg(unix)]
    let protection = crate::sandbox::of(&core.state.root).map(|host| {
        let (id, read_only) = (start.thread_id.clone(), start.read_only);
        claude_code::Protection::new(move || {
            let sign_in = claude_code::default_claude_home()
                .ok_or_else(|| anyhow::anyhow!("HOME is not set"))?;
            host.claude(&id, &sign_in, read_only)
        })
    });
    let settings = claude_code::Settings {
        #[cfg(unix)]
        protection,
        thread_id: start.thread_id,
        cwd: start.cwd,
        program: start.program,
        model: start.model,
        instructions: start.instructions,
        read_only: start.read_only,
        keep_alive: KEEP_ALIVE,
        claude_home: claude_code::default_claude_home(),
        artifacts: crate::share_claude::enabled(core),
        mcp: Some(mcp),
        provider: start.provider,
    };
    let notified = core.clone();
    let signed_in: claude_code::SignedIn = Arc::new(move |signed_in| {
        if signed_in {
            crate::errors::withdraw(&notified, SIGN_IN_TITLE);
        } else {
            crate::errors::needs_you(&notified, SIGN_IN_TITLE, SIGN_IN_TEXT);
        }
    });
    claude_code::spawn(settings, start.history, events, signed_in)
}

/// Where a thread's Claude Code finds the MCP servers River Pilot serves it.
fn mcp_file(core: &Core, thread_id: &str) -> PathBuf {
    core.state
        .root
        .join("claude-code")
        .join(format!("{}.mcp.json", claude_code::session_id(thread_id)))
}

/// Asks the modules for their MCP servers each time a Claude Code process
/// starts for the thread, so one started after a connector was added has it.
fn mcp_source(core: &Core, thread_id: &str, read_only: bool) -> claude_code::McpSource {
    let (core, thread_id) = (core.clone(), thread_id.to_owned());
    claude_code::McpSource::new(move || {
        let (core, thread_id) = (core.clone(), thread_id.clone());
        Box::pin(async move {
            mcp(&core, &thread_id, read_only)
                .await
                .unwrap_or_else(|error| {
                    tracing::warn!(
                        thread_id = %thread_id,
                        error = %format!("{error:#}"),
                        "Claude Code starts without River Pilot's MCP servers"
                    );
                    None
                })
        })
    })
}

/// The modules' MCP servers for a thread, written to its private config
/// file; `None` when no module serves one.
pub(crate) async fn mcp(
    core: &Core,
    thread_id: &str,
    read_only: bool,
) -> Result<Option<claude_code::Mcp>> {
    let servers = crate::modules::claude_code_mcp(core, thread_id, read_only).await;
    written(core, thread_id, servers).await
}

/// `servers` in the thread's private config file, for Claude Code.
pub(crate) async fn written(
    core: &Core,
    thread_id: &str,
    servers: Vec<crate::modules::ClaudeCodeMcp>,
) -> Result<Option<claude_code::Mcp>> {
    if servers.is_empty() {
        return Ok(None);
    }
    let mut config = serde_json::Map::new();
    let mut allowed_tools = Vec::new();
    for server in servers {
        allowed_tools.extend(
            server
                .allowed_tools
                .iter()
                .map(|tool| format!("mcp__{}__{tool}", server.name)),
        );
        config.insert(server.name, server.config);
    }
    let bytes = serde_json::to_vec_pretty(&serde_json::json!({ "mcpServers": config }))?;
    let file = mcp_file(core, thread_id);
    let written = file.clone();
    tokio::task::spawn_blocking(move || {
        crate::private_file::write_in_folder(&written, &bytes, "Claude Code MCP config")
    })
    .await??;
    Ok(Some(claude_code::Mcp {
        config: file,
        allowed_tools,
    }))
}
