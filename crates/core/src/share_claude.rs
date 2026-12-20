//! Sharing artifacts on claude.ai (`claude-ai`) through the user's own
//! Claude Code, signed in to their Claude plan with `claude auth login`:
//! River Pilot never holds that sign-in. A place to share to only while
//! `claude-artifacts.toml` says Claude Code publishes (`ClaudeArtifacts`),
//! which signing in with Claude turns on; then it is the first one, and each
//! new HTML artifact is published to it by itself and kept current there
//! (`publish_new`).
//!
//! Each publish is one headless `claude` run (`claude_code::ARTIFACTS`) told
//! to publish a file as it is with its Artifact tool, and to answer with the
//! page's address. A page stays private to the user until they share it from
//! claude.ai, where sharing is decided.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::LazyLock,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, anyhow, bail, ensure};
use parking_lot::Mutex;
use regex::Regex;
use river_pilot_harness::{
    claude_code,
    environment::{self, Leftovers},
    tools::BoxFuture,
};
use serde_json::{Value, json};
use tracing::debug;

use crate::{
    app::Core,
    artifact_shares::{
        ShareAudienceKind, ShareCaller, ShareCapabilities, ShareProvider, ShareProviderStatus,
        ShareRemoteResult, ShareRevoke, ShareTargetKind, ShareUpload,
    },
};

pub const PROVIDER_ID: &str = "claude-ai";
pub const PROVIDER_LABEL: &str = "Claude \u{00b7} claude.ai";
const AUDIENCE_LABEL: &str = "Only you, until you share it on claude.ai";

/// The Needs-you card shown while Claude Code cannot publish for want of a
/// sign-in.
pub const SIGN_IN_TITLE: &str = "Sign in with Claude again";
const SIGN_IN_TEXT: &str = "River Pilot couldn't publish an artifact to claude.ai: Claude Code on this computer isn't signed in to your Claude account. Open Settings, then Artifacts, and choose Sign in with Claude.";

const NOT_SIGNED_IN: &str =
    "Sign in with Claude in Settings, under Artifacts, to share on claude.ai.";
const NOT_INSTALLED: &str =
    "Install Claude Code, then sign in with Claude in Settings, under Artifacts.";

/// The model each publish runs on: the work is one tool call.
const MODEL: &str = "haiku";
/// How long one publish may take.
const RUN_LIMIT: Duration = Duration::from_secs(4 * 60);
/// How long `claude auth status` may take.
const STATUS_LIMIT: Duration = Duration::from_secs(20);
/// The file each publish hands Claude Code, alone in a folder of its own.
const FILE: &str = "artifact.html";

static STATUS: LazyLock<Mutex<Option<(Instant, ShareProviderStatus)>>> =
    LazyLock::new(|| Mutex::new(None));

/// Pages just brought over from claude.ai (`claude_import`), by the SHA-256
/// of the content River Pilot now holds, with their claude.ai address:
/// linking one as a share records that address instead of publishing the
/// same content again.
static IMPORTED: LazyLock<Mutex<HashMap<String, String>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// A claude.ai page's address, as Claude Code reports it.
pub(crate) static ARTIFACT_URL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"https://claude\.ai/[^\s"'<>()\[\]`]*artifact[^\s"'<>()\[\]`]*"#)
        .expect("artifact URL pattern")
});

/// Forgets whether Claude Code was signed in, once that may have changed.
pub(crate) fn forget_status() {
    *STATUS.lock() = None;
}

/// Whether Claude Code publishes artifacts to claude.ai: the user turned it on.
pub fn enabled(core: &Core) -> bool {
    core.state.config.lock().claude_artifacts.publish
}

pub struct ClaudeAiShareProvider {
    /// The `claude` to run, where a test names one.
    program: Option<PathBuf>,
}

impl ClaudeAiShareProvider {
    pub fn new() -> Self {
        Self { program: None }
    }

    #[cfg(test)]
    pub(crate) fn with_program(program: PathBuf) -> Self {
        Self {
            program: Some(program),
        }
    }

    async fn program(&self) -> Option<PathBuf> {
        match &self.program {
            Some(program) => Some(program.clone()),
            None => claude_code::locate("claude").await,
        }
    }

    /// Whether Claude Code is signed in, as `claude auth status` says.
    async fn signed_in(&self) -> Result<bool> {
        let program = self.program().await.context(NOT_INSTALLED)?;
        let mut command = environment::grouped(&program).await?;
        command
            .args(["auth", "status", "--json"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let output = command.output(Some(STATUS_LIMIT), Leftovers::Kill).await?;
        // It exits 1 when signed out, with the same JSON.
        let status: Value = serde_json::from_slice(&output.stdout).unwrap_or(Value::Null);
        Ok(status["loggedIn"].as_bool().unwrap_or(false))
    }

    /// Runs Claude Code once in `folder` with `prompt`, allowed its Artifact
    /// tool and nothing else, and reads what it did.
    pub(crate) async fn run(&self, folder: &Path, prompt: &str) -> Result<Run> {
        let program = self.program().await.context(NOT_INSTALLED)?;
        let mut command = environment::grouped(&program).await?;
        command
            .arg("--print")
            .arg(prompt)
            .args([
                "--output-format",
                "stream-json",
                "--verbose",
                "--model",
                MODEL,
                "--allowedTools",
                "Artifact",
                "--permission-mode",
                "dontAsk",
                "--strict-mcp-config",
                "--no-session-persistence",
            ])
            .envs(claude_code::ARTIFACTS)
            // The file is published as it is, never edited on the way.
            .env("CLAUDE_CODE_ARTIFACT_PUBLISH_EDITS", "0")
            .current_dir(folder)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let output = command
            .output(Some(RUN_LIMIT), Leftovers::Kill)
            .await
            .map_err(|error| {
                if error.kind() == std::io::ErrorKind::NotFound {
                    anyhow!(NOT_INSTALLED)
                } else {
                    anyhow::Error::new(error).context("Running Claude Code")
                }
            })?;
        let run = Run::read(&String::from_utf8_lossy(&output.stdout));
        if run.signed_out {
            bail!(NOT_SIGNED_IN);
        }
        if run.tools.is_some() && !run.artifact_tool {
            bail!(
                "Claude Code here can't reach your claude.ai artifacts: that takes a claude.ai sign-in on a Pro, Max, Team or Enterprise plan, with artifacts allowed for your organization."
            );
        }
        if run.result.is_none() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let said = stderr.trim();
            bail!(
                "Claude Code ended without finishing ({}){}",
                output.status,
                if said.is_empty() {
                    String::new()
                } else {
                    format!(": {}", said.chars().take(400).collect::<String>())
                }
            );
        }
        Ok(run)
    }

    /// Publishes `upload` as a new page, or as a new version of the page at
    /// `url`; the page's address.
    async fn publish_page(&self, upload: &ShareUpload, url: Option<&str>) -> Result<String> {
        let folder = tempfile::Builder::new()
            .prefix("river-pilot-claude-")
            .tempdir()
            .context("Making a folder for the artifact")?;
        std::fs::write(folder.path().join(FILE), page(upload)?)
            .context("Writing the artifact for Claude Code")?;
        let title = one_line(&upload.title);
        let prompt = match url {
            None => format!(
                "Publish the file {FILE} in this folder to claude.ai as a new artifact titled \"{title}\". Publish it exactly as it is: don't change, restyle or rewrite it, and don't read or write any other file. When it is published, reply with only its URL."
            ),
            Some(url) => format!(
                "Publish the file {FILE} in this folder to claude.ai as a new version of the existing artifact {url}, keeping its title \"{title}\". Publish it exactly as it is: don't change, restyle or rewrite it, and don't read or write any other file. When it is published, reply with only its URL."
            ),
        };
        let run = self.run(folder.path(), &prompt).await?;
        let result = run.result.unwrap_or_default();
        ensure!(!run.failed, "Claude Code didn't publish: {}", clip(&result));
        run.urls
            .into_iter()
            .rev()
            .find(|found| url.is_none_or(|url| same_page(found, url)))
            .or_else(|| url.map(str::to_owned))
            .with_context(|| {
                format!(
                    "Claude Code didn't say where it published: {}",
                    clip(&result)
                )
            })
    }
}

impl Default for ClaudeAiShareProvider {
    fn default() -> Self {
        Self::new()
    }
}

/// What one Claude Code run did, from its stream-json.
#[derive(Debug, Default)]
pub(crate) struct Run {
    /// The tools it had, from its first record.
    tools: Option<Vec<String>>,
    artifact_tool: bool,
    signed_out: bool,
    /// Its final answer, once it ended a turn.
    pub(crate) result: Option<String>,
    pub(crate) failed: bool,
    /// Every claude.ai page address it reported, in order.
    urls: Vec<String>,
    /// What each of its tools answered, in order: what the Artifact tool said,
    /// as against what the model said about it.
    pub(crate) outputs: Vec<String>,
}

impl Run {
    fn read(stream: &str) -> Self {
        let mut run = Run::default();
        for line in stream.lines() {
            let Ok(record) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            if record["error"] == "authentication_failed" {
                run.signed_out = true;
            }
            match record["type"].as_str() {
                Some("system") if record["subtype"] == "init" => {
                    let tools: Vec<String> = record["tools"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|tool| tool.as_str().map(str::to_owned))
                        .collect();
                    run.artifact_tool = tools.iter().any(|tool| tool == "Artifact");
                    run.tools = Some(tools);
                }
                Some("user") => {
                    // The Artifact tool's own answers say where it published.
                    for block in record["message"]["content"]
                        .as_array()
                        .into_iter()
                        .flatten()
                    {
                        if block["type"] == "tool_result" {
                            run.found(&block["content"]);
                            run.outputs.push(text_of(&block["content"]));
                        }
                    }
                }
                Some("result") => {
                    let text = record["result"].as_str().unwrap_or_default().to_owned();
                    run.failed = record["is_error"].as_bool().unwrap_or(false);
                    run.found(&Value::String(text.clone()));
                    run.result = Some(text);
                }
                _ => {}
            }
        }
        run
    }

    fn found(&mut self, content: &Value) {
        let text = text_of(content);
        for found in ARTIFACT_URL.find_iter(&text) {
            let url = found.as_str().trim_end_matches(['.', ',', ';', ':']);
            if !self.urls.iter().any(|seen| seen == url) {
                self.urls.push(url.to_owned());
            }
        }
    }
}

/// The text of a tool's answer: a string, or its text blocks.
fn text_of(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| block["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// Notes that River Pilot now holds the claude.ai page `url` as content whose
/// SHA-256 is `sha256`, so that linking it publishes nothing.
pub(crate) fn imported(sha256: &str, url: &str) {
    IMPORTED.lock().insert(sha256.to_owned(), url.to_owned());
}

fn take_imported(sha256: &str) -> Option<String> {
    IMPORTED.lock().remove(sha256)
}

/// The pages linked as shares that were brought over from claude.ai, kept in
/// the provider's local state: River Pilot didn't make them there, so letting
/// go of the link never deletes them.
fn adopted(state: Option<&str>) -> Vec<String> {
    state
        .and_then(|body| serde_json::from_str::<Value>(body).ok())
        .and_then(|body| {
            body["adopted"].as_array().map(|urls| {
                urls.iter()
                    .filter_map(|url| url.as_str().map(str::to_owned))
                    .collect()
            })
        })
        .unwrap_or_default()
}

fn adopt(core: &Core, url: &str) -> Result<()> {
    crate::artifact_shares::mutate_provider_state(core, PROVIDER_ID, |state| {
        let mut urls = adopted(state.as_deref());
        if !urls.iter().any(|seen| same_page(seen, url)) {
            urls.push(url.to_owned());
        }
        *state = Some(json!({ "adopted": urls }).to_string());
        Ok(())
    })
}

/// Whether `url` was brought over from claude.ai, forgetting it if so.
fn let_go(core: &Core, url: &str) -> Result<bool> {
    crate::artifact_shares::mutate_provider_state(core, PROVIDER_ID, |state| {
        let mut urls = adopted(state.as_deref());
        let before = urls.len();
        urls.retain(|seen| !same_page(seen, url));
        if urls.len() == before {
            return Ok(false);
        }
        *state = Some(json!({ "adopted": urls }).to_string());
        Ok(true)
    })
}

/// The page Claude Code publishes for `upload`: an HTML artifact as it is,
/// any other text in a plain page of its own.
fn page(upload: &ShareUpload) -> Result<Vec<u8>> {
    let text = std::str::from_utf8(&upload.bytes).context("The artifact is not text")?;
    let start = text
        .trim_start()
        .get(..15)
        .unwrap_or_default()
        .to_ascii_lowercase();
    if upload.content_type.contains("html")
        || start.starts_with("<!doctype html")
        || start.starts_with("<html")
    {
        return Ok(upload.bytes.clone());
    }
    let escape = |text: &str| {
        text.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    Ok(format!(
        "<!DOCTYPE html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>{}</title><style>body{{margin:0 auto;max-width:46rem;padding:2.5rem 1.25rem;font:16px/1.6 system-ui,sans-serif}}pre{{white-space:pre-wrap;font:inherit}}</style></head><body><pre>{}</pre></body></html>\n",
        escape(&upload.title),
        escape(text)
    )
    .into_bytes())
}

/// `text` on one line, its quotes made typographic, for a prompt.
fn one_line(text: &str) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let line = line.replace('"', "\u{201d}");
    if line.is_empty() {
        "Artifact".to_owned()
    } else {
        line.chars().take(200).collect()
    }
}

fn clip(text: &str) -> String {
    let text = text.trim();
    if text.chars().count() > 400 {
        format!("{}…", text.chars().take(400).collect::<String>())
    } else {
        text.to_owned()
    }
}

/// Whether two addresses name the same claude.ai page, whatever their
/// anchors or queries.
pub(crate) fn same_page(a: &str, b: &str) -> bool {
    let page = |url: &str| {
        url.split(['#', '?'])
            .next()
            .unwrap_or(url)
            .trim_end_matches('/')
            .to_owned()
    };
    page(a) == page(b)
}

impl ShareProvider for ClaudeAiShareProvider {
    fn id(&self) -> &str {
        PROVIDER_ID
    }

    fn label(&self) -> &str {
        PROVIDER_LABEL
    }

    fn default_audience_kind(&self) -> ShareAudienceKind {
        ShareAudienceKind::Custom
    }

    fn supports_audience(&self, kind: ShareAudienceKind) -> bool {
        kind == ShareAudienceKind::Custom
    }

    fn audience_label(&self, _kind: ShareAudienceKind, _emails: &[String]) -> String {
        AUDIENCE_LABEL.to_owned()
    }

    fn capabilities(&self) -> ShareCapabilities {
        ShareCapabilities {
            browser_url: true,
            auth_gated: true,
            live_updates: true,
            offline_durable: true,
            supports_email_acl: false,
        }
    }

    fn status<'a>(&'a self, _core: &'a Core) -> BoxFuture<'a, ShareProviderStatus> {
        Box::pin(async move {
            let cache = self.program.is_none();
            if cache && let Some((at, status)) = STATUS.lock().as_ref() {
                let fresh = if matches!(status, ShareProviderStatus::Ready) {
                    30
                } else {
                    10
                };
                if at.elapsed() < Duration::from_secs(fresh) {
                    return status.clone();
                }
            }
            let status = match self.signed_in().await {
                Ok(true) => ShareProviderStatus::Ready,
                Ok(false) => ShareProviderStatus::Unconfigured {
                    hint: NOT_SIGNED_IN.to_owned(),
                },
                Err(error) => ShareProviderStatus::Unconfigured {
                    hint: format!("{error:#}"),
                },
            };
            if cache {
                *STATUS.lock() = Some((Instant::now(), status.clone()));
            }
            status
        })
    }

    fn publish<'a>(
        &'a self,
        core: &'a Core,
        req: ShareUpload,
    ) -> BoxFuture<'a, Result<ShareRemoteResult>> {
        Box::pin(async move {
            // A page brought over from claude.ai is there already, as it is.
            if let Some(url) = take_imported(&req.sha256) {
                adopt(core, &url)?;
                return Ok(ShareRemoteResult {
                    remote_id: url.clone(),
                    url,
                    revision: Some(req.revision),
                    audience_label: Some(AUDIENCE_LABEL.to_owned()),
                });
            }
            let url = self.publish_page(&req, None).await.inspect_err(|error| {
                signed_out(core, error);
            })?;
            Ok(ShareRemoteResult {
                remote_id: url.clone(),
                url,
                revision: Some(req.revision),
                audience_label: Some(AUDIENCE_LABEL.to_owned()),
            })
        })
    }

    fn update<'a>(
        &'a self,
        core: &'a Core,
        req: ShareUpload,
    ) -> BoxFuture<'a, Result<ShareRemoteResult>> {
        Box::pin(async move {
            let existing = req
                .remote_id
                .clone()
                .filter(|url| ARTIFACT_URL.is_match(url))
                .context("The claude.ai page to update is not known")?;
            // What was just brought over from that page is what it holds.
            if take_imported(&req.sha256).is_some_and(|url| same_page(&url, &existing)) {
                return Ok(ShareRemoteResult {
                    remote_id: existing.clone(),
                    url: existing,
                    revision: Some(req.revision),
                    audience_label: Some(AUDIENCE_LABEL.to_owned()),
                });
            }
            let url = self
                .publish_page(&req, Some(&existing))
                .await
                .inspect_err(|error| signed_out(core, error))?;
            Ok(ShareRemoteResult {
                remote_id: url.clone(),
                url,
                revision: Some(req.revision),
                audience_label: Some(AUDIENCE_LABEL.to_owned()),
            })
        })
    }

    fn revoke<'a>(&'a self, core: &'a Core, req: ShareRevoke) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            // Nothing was published: nothing to take down.
            let Some(url) = req.remote_id.filter(|url| ARTIFACT_URL.is_match(url)) else {
                return Ok(());
            };
            // A page brought over from claude.ai stays there: only the link goes.
            if let_go(core, &url)? {
                return Ok(());
            }
            let folder = tempfile::Builder::new()
                .prefix("river-pilot-claude-")
                .tempdir()
                .context("Making a folder for Claude Code")?;
            let prompt = format!(
                "The user asked to delete their artifact {url} from claude.ai, which they own. Delete it, and do nothing else. Then reply with only DELETED, or, if it could not be deleted, with only NOT DELETED and why."
            );
            let run = self
                .run(folder.path(), &prompt)
                .await
                .inspect_err(|error| signed_out(core, error))?;
            let result = run.result.unwrap_or_default();
            let said = result.trim();
            ensure!(
                !run.failed && said.starts_with("DELETED"),
                "Claude Code didn't delete the claude.ai page {url}: {}. Delete it there.",
                clip(said.strip_prefix("NOT DELETED").unwrap_or(said))
            );
            Ok(())
        })
    }
}

/// Asks the user to sign in with Claude again when `error` says Claude Code
/// is signed out: only their hands fix it.
fn signed_out(core: &Core, error: &anyhow::Error) {
    if error.to_string() == NOT_SIGNED_IN {
        *STATUS.lock() = None;
        crate::errors::needs_you(core, SIGN_IN_TITLE, SIGN_IN_TEXT);
    }
}

/// Publishes thread `thread_id`'s new brief `brief` to claude.ai and keeps
/// it current there, when Claude Code publishes artifacts and the brief is a
/// page. In the background: the thread goes on meanwhile, and a failure goes
/// to the debug log, or to a Needs-you card when the user must sign in.
pub(crate) fn publish_new(core: &Core, thread_id: &str, brief: &Value) {
    if !enabled(core) || brief["html"].as_str().is_none_or(str::is_empty) {
        return;
    }
    let Some(id) = brief["id"].as_str() else {
        return;
    };
    let (worker, thread_id, id) = (core.clone(), thread_id.to_owned(), id.to_owned());
    core.runtime().spawn(async move {
        let input = json!({
            "provider": PROVIDER_ID,
            "targetKind": ShareTargetKind::Brief.as_str(),
            "targetRef": id,
            "threadId": thread_id,
            "liveSync": true,
        });
        if let Err(error) = crate::artifact_shares::share_create_workflow(
            &worker,
            &thread_id,
            &input,
            ShareCaller::LocalUser,
        )
        .await
        {
            debug!(
                brief = %id,
                error = %format!("{error:#}"),
                "publishing a new artifact to claude.ai did not finish"
            );
        }
    });
}
