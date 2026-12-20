//! Bringing the user's own claude.ai artifacts into River Pilot's library,
//! through their Claude Code signed in to their Claude account, as
//! `share_claude` publishes: River Pilot never holds that sign-in.
//!
//! One headless run lists their artifacts; one run per artifact reads its page
//! (and, for a multi-file artifact, its files, which `artifact_bundle` puts
//! into one page). Each becomes an HTML artifact of the thread the user
//! imports into and remembers its claude.ai address, so importing it again
//! brings its newest version over as a new revision instead of a copy. While
//! Claude Code publishes artifacts, each is also linked to its claude.ai page
//! as a live share, so later edits here publish there as new versions; letting
//! go of that link never deletes the page.
//!
//! Only what Claude Code's Artifact tool itself answered is trusted: a page or
//! file is read only from a saved file that tool named, of the right kind, in
//! a folder Claude Code writes to; the model's reply only points at it.

use std::{
    collections::{BTreeMap, HashSet},
    io::Read,
    path::{Component, Path, PathBuf},
    sync::{
        LazyLock,
        atomic::{AtomicBool, Ordering},
    },
};

use anyhow::{Context, Result, bail, ensure};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tracing::debug;

use crate::{
    app::Core,
    artifact_bundle::{Guard, bundle},
    briefs::MAX_BRIEF_BYTES,
    share_claude::{self, ARTIFACT_URL, ClaudeAiShareProvider, Run, same_page},
};

/// The event that tells the window how an import is going.
pub const EVENT: &str = "river-pilot-claude-import";

/// The most artifacts one listing asks for.
const LIST_LIMIT: usize = 100;
/// The most artifacts one import brings over.
const MAX_PICKS: usize = 100;
/// The longest title kept.
const MAX_TITLE: usize = 200;

/// Whether an import is running: one at a time.
static RUNNING: AtomicBool = AtomicBool::new(false);

/// A saved file's path in a tool's answer: absolute, on any system.
static SAVED_PATH: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?:[A-Za-z]:\\|/)[^\s"'<>`|*?]+"#).expect("saved path pattern"));

/// One artifact the user picked to import.
#[derive(Debug, Deserialize)]
pub struct Pick {
    pub url: String,
    #[serde(default)]
    pub title: String,
}

/// Lists the user's own claude.ai artifacts, newest first, each with the id
/// of the artifact here it was imported as, if it was.
pub async fn list(core: &Core, claude: &ClaudeAiShareProvider) -> Result<Value> {
    let folder = run_folder()?;
    let prompt = format!(
        "List the user's own claude.ai artifacts with the Artifact tool: action \"list\", scope \"mine\", limit {LIST_LIMIT}. Do nothing else: don't read, publish, change or delete anything, and use no other tool. Then reply with only a JSON array, one object per artifact listed, in the order listed: {{\"title\": \"its title\", \"url\": \"its claude.ai URL\", \"updated\": \"when it last changed, as listed\"}}. Reply [] if none are listed."
    );
    let run = claude.run(folder.path(), &prompt).await?;
    ensure!(
        !run.failed,
        "Claude Code didn't list the artifacts: {}",
        clip(run.result.as_deref().unwrap_or_default())
    );
    let imported = core.state.reader.lock().claude_imports()?;
    let artifacts: Vec<Value> = listed(&run)
        .into_iter()
        .map(|(url, title, updated)| {
            let here = imported
                .iter()
                .find(|(seen, _, _)| same_page(seen, &url))
                .map(|(_, id, _)| id.clone());
            json!({"url": url, "title": title, "updated": updated, "imported": here})
        })
        .collect();
    Ok(json!({ "artifacts": artifacts }))
}

/// The artifacts a listing run reported: only addresses the Artifact tool
/// itself answered with, once each, with the model's title and time for them.
fn listed(run: &Run) -> Vec<(String, String, String)> {
    let answered = run.outputs.join("\n");
    let reply = run.result.as_deref().unwrap_or_default();
    let rows: Vec<Value> = reply
        .find('[')
        .zip(reply.rfind(']'))
        .and_then(|(start, end)| serde_json::from_str(&reply[start..=end]).ok())
        .unwrap_or_default();
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for row in rows {
        let Some(url) = row["url"].as_str().map(str::trim) else {
            continue;
        };
        if !ARTIFACT_URL.is_match(url)
            || !answered.contains(url)
            || seen.iter().any(|known| same_page(known, url))
        {
            continue;
        }
        seen.push(url.to_owned());
        let title = one_line(row["title"].as_str().unwrap_or_default());
        let updated = one_line(row["updated"].as_str().unwrap_or_default());
        out.push((
            url.to_owned(),
            if title.is_empty() {
                "Untitled artifact".to_owned()
            } else {
                title
            },
            updated,
        ));
    }
    out
}

/// Starts bringing `picks` over as artifacts of thread `owner` in the
/// background; the window hears how it goes, and what became of each when it
/// ends, through [`EVENT`].
pub fn start(core: &Core, owner: &str, picks: Vec<Pick>) -> Result<Value> {
    start_with(core, ClaudeAiShareProvider::new(), owner, picks)
}

pub(crate) fn start_with(
    core: &Core,
    claude: ClaudeAiShareProvider,
    owner: &str,
    picks: Vec<Pick>,
) -> Result<Value> {
    let total = picks.len();
    check(core, owner, &picks)?;
    ensure!(
        !RUNNING.swap(true, Ordering::SeqCst),
        "An import from claude.ai is already running"
    );
    let (worker, owner) = (core.clone(), owner.to_owned());
    core.runtime().spawn(async move {
        let _running = Running;
        let results = import(&worker, &claude, &owner, picks).await;
        if let Err(error) = worker.emit(
            EVENT,
            json!({"done": total, "total": total, "finished": true, "results": results}),
        ) {
            debug!(error = %format!("{error:#}"), "telling the window an import ended");
        }
    });
    Ok(json!({ "started": true, "total": total }))
}

/// Whether `picks` may be imported into thread `owner`.
fn check(core: &Core, owner: &str, picks: &[Pick]) -> Result<()> {
    ensure!(!picks.is_empty(), "Pick an artifact to import");
    ensure!(
        picks.len() <= MAX_PICKS,
        "Import at most {MAX_PICKS} artifacts at a time"
    );
    for pick in picks {
        ensure!(
            ARTIFACT_URL.is_match(pick.url.trim()),
            "{} isn't a claude.ai artifact",
            pick.url
        );
    }
    {
        let reader = core.state.reader.lock();
        let thread = reader
            .find_thread(owner)?
            .context("The thread to import into is gone")?;
        ensure!(
            thread.host == core.state.host && !thread.deleted,
            "Artifacts can only be imported into a thread on this computer"
        );
    }
    Ok(())
}

/// Brings `picks` over as artifacts of thread `owner`, one after another,
/// telling the window how it goes. What became of each.
pub(crate) async fn import(
    core: &Core,
    claude: &ClaudeAiShareProvider,
    owner: &str,
    picks: Vec<Pick>,
) -> Vec<Value> {
    let total = picks.len();
    let mut results = Vec::with_capacity(total);
    for (done, pick) in picks.into_iter().enumerate() {
        let url = pick.url.trim().to_owned();
        let title = match one_line(&pick.title) {
            title if title.is_empty() => "Imported artifact".to_owned(),
            title => title,
        };
        progress(core, done, total, &title);
        let outcome = match bring_over(core, claude, owner, &url, &title).await {
            Ok(outcome) => outcome,
            Err(error) => {
                debug!(%url, error = %format!("{error:#}"), "importing a claude.ai artifact");
                json!({"url": url, "title": title, "state": "failed", "reason": format!("{error:#}")})
            }
        };
        results.push(outcome);
    }
    results
}

/// Clears the running flag however an import ends.
struct Running;

impl Drop for Running {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::SeqCst);
    }
}

fn progress(core: &Core, done: usize, total: usize, title: &str) {
    if let Err(error) = core.emit(EVENT, json!({"done": done, "total": total, "title": title})) {
        debug!(error = %format!("{error:#}"), "telling the window how an import goes");
    }
}

/// Imports one page: a new artifact of `owner`, or a new version of the one
/// already imported from it.
async fn bring_over(
    core: &Core,
    claude: &ClaudeAiShareProvider,
    owner: &str,
    url: &str,
    title: &str,
) -> Result<Value> {
    let html = read_page(claude, url).await?;
    let sha256 = hex::encode(Sha256::digest(html.as_bytes()));
    let existing = core
        .state
        .reader
        .lock()
        .claude_imports()?
        .into_iter()
        .find(|(seen, _, _)| same_page(seen, url));
    if let Some((_, id, thread)) = existing {
        let current = core.state.reader.lock().plan(&id)?;
        if current["html"].as_str() == Some(html.as_str()) {
            return Ok(
                json!({"url": url, "title": current["title"], "id": id, "state": "unchanged"}),
            );
        }
        // A live link to that page has nothing new to publish there.
        share_claude::imported(&sha256, url);
        let saved = crate::workflow::execute(
            core,
            &thread,
            "update_brief",
            json!({"id": id, "revision": current["revision"], "text": html}),
            false,
        )
        .await?;
        return Ok(
            json!({"url": url, "title": current["title"], "id": id, "revision": saved["revision"], "state": "updated"}),
        );
    }
    let made = crate::workflow::execute(
        core,
        owner,
        "create_brief",
        json!({"title": title, "summary": "Imported from claude.ai.", "text": html}),
        false,
    )
    .await?;
    let id = made["id"]
        .as_str()
        .context("The import saved no artifact")?
        .to_owned();
    core.state
        .store
        .lock()
        .set_brief_claude_url(owner, &id, url)?;
    let linked = link(core, owner, &id, &sha256, url).await;
    Ok(json!({"url": url, "title": title, "id": id, "state": "imported", "linked": linked}))
}

/// Links artifact `id` to its claude.ai page as a live share, when Claude
/// Code publishes artifacts; whether it did.
async fn link(core: &Core, owner: &str, id: &str, sha256: &str, url: &str) -> bool {
    if !share_claude::enabled(core) {
        return false;
    }
    share_claude::imported(sha256, url);
    let input = json!({
        "provider": share_claude::PROVIDER_ID,
        "targetKind": crate::artifact_shares::ShareTargetKind::Brief.as_str(),
        "targetRef": id,
        "threadId": owner,
        "liveSync": true,
    });
    match crate::artifact_shares::share_create_workflow(
        core,
        owner,
        &input,
        crate::artifact_shares::ShareCaller::LocalUser,
    )
    .await
    {
        Ok(_) => true,
        Err(error) => {
            debug!(%url, error = %format!("{error:#}"), "linking an imported artifact to claude.ai");
            false
        }
    }
}

/// The whole page at `url`, one self-contained HTML document.
async fn read_page(claude: &ClaudeAiShareProvider, url: &str) -> Result<String> {
    let folder = run_folder()?;
    let prompt = format!(
        "Read the user's artifact {url} with the Artifact tool, action \"read\". If its answer lists files besides the page (a multi-file artifact), read each of those files too (action \"read\" with that url and the file's path). Do nothing else: don't publish, change or delete anything, and use no other tool. Then reply with only a JSON object naming the saved files the tool's answers name, exactly as they name them: {{\"page\": \"the saved file that holds the whole page\", \"files\": {{\"a file's path in the artifact\": \"the saved file that holds it\"}}}}. Leave out any it names no saved file for."
    );
    let run = claude.run(folder.path(), &prompt).await?;
    ensure!(
        !run.failed,
        "Claude Code didn't read it: {}",
        clip(run.result.as_deref().unwrap_or_default())
    );
    let roots = saved_roots(folder.path());
    let named = named_paths(&run);
    let reply = reply_object(run.result.as_deref().unwrap_or_default());
    // The file the reply points at, else any the tool named that holds a page
    // (Claude Code keeps an answer too long to show in a file of its own).
    let page = reply["page"]
        .as_str()
        .map(str::to_owned)
        .into_iter()
        .chain(named.iter().cloned())
        .find_map(|path| saved_page(&named, &path, &roots))
        .or_else(|| page_in_answers(&run))
        .context(
            "Claude Code didn't hand over the whole page. Open it on claude.ai to check it's yours.",
        )?;
    let files: BTreeMap<String, Vec<u8>> = reply["files"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(name, saved)| {
            let name = artifact_path(name)?;
            let bytes = saved_file(&named, saved.as_str()?, &roots, MAX_BRIEF_BYTES)?;
            Some((name, bytes))
        })
        .collect();
    if files.is_empty() {
        return Ok(page);
    }
    // A multi-file artifact: its files in a folder of their own, then one page.
    let site = run_folder()?;
    for (name, bytes) in &files {
        crate::private_file::write_in_folder(&site.path().join(name), bytes, "an artifact's file")?;
    }
    let entry = site.path().join("index.html");
    if !files.contains_key("index.html") {
        std::fs::write(&entry, &page)?;
    }
    let bundled = bundle(&entry, &Guard::default()).context("Its files didn't all come over")?;
    Ok(bundled.html)
}

/// A temporary folder of River Pilot's own for one run.
fn run_folder() -> Result<tempfile::TempDir> {
    tempfile::Builder::new()
        .prefix("river-pilot-claude-")
        .tempdir()
        .context("Making a folder for Claude Code")
}

/// Where Claude Code saves what its tools read: the run's folder, its own
/// configuration folder, and the system's temporary folder.
fn saved_roots(folder: &Path) -> Vec<PathBuf> {
    let mut roots = vec![folder.to_path_buf(), std::env::temp_dir()];
    if let Some(config) = std::env::var_os("CLAUDE_CONFIG_DIR") {
        roots.push(PathBuf::from(config));
    } else {
        roots.push(PathBuf::from(crate::machine::expand_home("~/.claude")));
    }
    roots
        .into_iter()
        .filter_map(|root| std::fs::canonicalize(root).ok())
        .collect()
}

/// The JSON object in the model's reply, or `null`.
fn reply_object(reply: &str) -> Value {
    reply
        .find('{')
        .zip(reply.rfind('}'))
        .and_then(|(start, end)| serde_json::from_str(&reply[start..=end]).ok())
        .unwrap_or(Value::Null)
}

/// The absolute paths the tools' answers name, outside any page they hold.
fn named_paths(run: &Run) -> Vec<String> {
    let mut named: Vec<String> = Vec::new();
    for answer in &run.outputs {
        let head = &answer[..page_start(answer).unwrap_or(answer.len())];
        for found in SAVED_PATH.find_iter(head) {
            let path = found.as_str().trim_end_matches(['.', ',', ';', ':', ')']);
            if !named.iter().any(|seen| seen == path) {
                named.push(path.to_owned());
            }
        }
    }
    named
}

/// The contents of the saved file `path`, at most `limit` bytes, when a tool
/// named it, it sits in one of `roots`, and it is a plain file.
fn saved_file(named: &[String], path: &str, roots: &[PathBuf], limit: usize) -> Option<Vec<u8>> {
    let path = path.trim().trim_matches(['`', '"', '\'']);
    if !named.iter().any(|seen| seen == path)
        || !Path::new(path).is_absolute()
        || path.to_ascii_lowercase().contains("credential")
    {
        return None;
    }
    let canonical = std::fs::canonicalize(path).ok()?;
    if !roots.iter().any(|root| canonical.starts_with(root)) {
        return None;
    }
    let (file, metadata) = crate::files::open_canonical_file(&canonical, "Saved file").ok()?;
    if !metadata.is_file() || metadata.len() > limit as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= limit).then_some(bytes)
}

/// The page in the saved file `path`: the file itself when it is a page, or
/// the whole page a saved answer holds.
fn saved_page(named: &[String], path: &str, roots: &[PathBuf]) -> Option<String> {
    let bytes = saved_file(named, path, roots, 2 * MAX_BRIEF_BYTES)?;
    let text = String::from_utf8(bytes).ok()?;
    let page = if page_start(&text) == Some(0) {
        text
    } else {
        whole_page(&text)?
    };
    (page.len() <= MAX_BRIEF_BYTES).then_some(page)
}

/// Where an HTML page starts in `text`, ignoring leading space and a BOM.
fn page_start(text: &str) -> Option<usize> {
    let lower = text.to_ascii_lowercase();
    let start = [lower.find("<!doctype html"), lower.find("<html")]
        .into_iter()
        .flatten()
        .min()?;
    let before = &text[..start];
    Some(if before.trim_start_matches('\u{feff}').trim().is_empty() {
        0
    } else {
        start
    })
}

/// The whole page the read itself answered with, when an answer holds one.
fn page_in_answers(run: &Run) -> Option<String> {
    run.outputs.iter().find_map(|answer| whole_page(answer))
}

/// The page in `text`, from its start to its last `</html>`.
fn whole_page(text: &str) -> Option<String> {
    let lower = text.to_ascii_lowercase();
    let start = [lower.find("<!doctype html"), lower.find("<html")]
        .into_iter()
        .flatten()
        .min()?;
    let end = lower.rfind("</html>")? + "</html>".len();
    (end > start).then(|| text[start..end].to_owned())
}

/// A file's path inside an artifact, as a relative path with no way out.
fn artifact_path(name: &str) -> Option<String> {
    let name = name.trim().trim_start_matches("./");
    let path = Path::new(name);
    let parts: Vec<&str> = path
        .components()
        .map(|part| match part {
            Component::Normal(part) => part.to_str(),
            _ => None,
        })
        .collect::<Option<_>>()?;
    (!parts.is_empty() && parts.iter().all(|part| !part.eq_ignore_ascii_case(".git")))
        .then(|| parts.join("/"))
}

fn one_line(text: &str) -> String {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    text.chars().take(MAX_TITLE).collect()
}

fn clip(text: &str) -> String {
    let text = text.trim();
    if text.chars().count() > 300 {
        format!("{}…", text.chars().take(300).collect::<String>())
    } else {
        text.to_owned()
    }
}

/// The picks of a `claude_artifacts_import` call.
pub fn picks(params: &Value) -> Result<Vec<Pick>> {
    let picks = params
        .get("artifacts")
        .cloned()
        .context("Name the artifacts to import")?;
    let picks: Vec<Pick> = serde_json::from_value(picks).context("Invalid artifacts to import")?;
    let mut seen = HashSet::new();
    let mut unique = Vec::with_capacity(picks.len());
    for pick in picks {
        if seen.insert(pick.url.trim().to_owned()) {
            unique.push(pick);
        }
    }
    if unique.is_empty() {
        bail!("Pick an artifact to import");
    }
    Ok(unique)
}
