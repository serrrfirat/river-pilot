//! The user's own claude.ai artifacts, listed through their Claude Code
//! signed in to their Claude account, as `share_claude` publishes: River
//! Pilot never holds that sign-in.
//!
//! The list is only for looking: each one opens on claude.ai, where every kind
//! of artifact (a page, a design, a doc, a deck) shows as it should. Nothing
//! is read or copied into River Pilot's own artifacts. The copies an earlier
//! River Pilot made are found by [`copies`], so the user can archive them.
//!
//! Only what Claude Code's Artifact tool itself answered is trusted: an
//! address the model reports is kept only when that tool's answer holds it.

use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

use crate::{
    app::Core,
    share_claude::{self, ARTIFACT_URL, ClaudeAiShareProvider, Run, same_page},
};

/// The most artifacts one listing asks for.
const LIST_LIMIT: usize = 100;
/// The longest title kept.
const MAX_TITLE: usize = 200;

/// Lists the user's own claude.ai artifacts, most recently changed first.
/// Signed out, a Needs-you card asks the user to sign in with Claude again.
pub async fn list(core: &Core, claude: &ClaudeAiShareProvider) -> Result<Value> {
    let folder = tempfile::Builder::new()
        .prefix("river-pilot-claude-")
        .tempdir()
        .context("Making a folder for Claude Code")?;
    let prompt = format!(
        "List the user's own claude.ai artifacts with the Artifact tool: action \"list\", scope \"mine\", limit {LIST_LIMIT}. Do nothing else: don't read, publish, change or delete anything, and use no other tool. Then reply with only a JSON array, one object per artifact listed, in the order listed: {{\"title\": \"its title\", \"url\": \"its claude.ai URL\", \"updated\": \"when it last changed: an ISO 8601 date-time when the listing gives a date, else exactly as listed\"}}. Reply [] if none are listed."
    );
    let run = claude
        .run(folder.path(), &prompt)
        .await
        .inspect_err(|error| share_claude::signed_out(core, error))?;
    ensure!(
        !run.failed,
        "Claude Code didn't list the artifacts: {}",
        clip(run.result.as_deref().unwrap_or_default())
    );
    let artifacts: Vec<Value> = listed(&run)
        .into_iter()
        .map(|(url, title, updated)| json!({"url": url, "title": title, "updated": updated}))
        .collect();
    Ok(json!({ "artifacts": artifacts }))
}

/// The copies of claude.ai artifacts an earlier River Pilot made here that are
/// not archived yet: each one's id, thread and claude.ai address.
pub fn copies(core: &Core) -> Result<Value> {
    let copies: Vec<Value> = core
        .state
        .reader
        .lock()
        .claude_copies()?
        .into_iter()
        .map(|(id, thread, url)| json!({"id": id, "threadId": thread, "url": url}))
        .collect();
    Ok(json!({ "copies": copies }))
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
