//! `claude_gallery` against a stand-in `claude`: a shell script that answers
//! a listing as Claude Code's Artifact tool does in stream-json, from answers
//! each test writes for it.

use std::sync::Arc;

use anyhow::Result;
use serde_json::{Value, json};

use crate::{
    app::{Core, Events, Install, NoopPlatform, State},
    claude_gallery::list,
    config::Config,
    share_claude::{ClaudeAiShareProvider, SIGN_IN_TITLE},
    store::Store,
};

struct NoopEvents;
impl Events for NoopEvents {
    fn emit(&self, _name: &str, _payload: Value) -> Result<()> {
        Ok(())
    }
}

fn make_core(root: &std::path::Path) -> Result<Core> {
    let install = Install {
        root: root.to_path_buf(),
        resource_dir: root.to_path_buf(),
        system_config_dir: root.to_path_buf(),
        version: "test".to_owned(),
    };
    let state = State::new(install, Store::open(root)?, Config::default(), None)?;
    Ok(Core::new(
        Arc::new(state),
        Arc::new(NoopEvents),
        Arc::new(NoopPlatform),
    ))
}

fn url(n: u32) -> String {
    format!("https://claude.ai/code/artifact/5fbea6f3-0000-4000-8000-{n:012}")
}

/// A `claude` that records each prompt and answers with `answer.jsonl`.
struct Fake {
    dir: tempfile::TempDir,
}

impl Fake {
    fn new() -> Self {
        let dir = tempfile::TempDir::new().unwrap();
        let d = dir.path().display();
        let script = format!(
            r#"#!/bin/sh
if [ "$1" = auth ]; then echo '{{"loggedIn": true, "authMethod": "claude.ai"}}'; exit 0; fi
printf '%s\n' "$2" >> '{d}/prompts'
cat '{d}/answer.jsonl'
"#
        );
        let program = dir.path().join("claude");
        std::fs::write(&program, script).unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        Self { dir }
    }

    fn provider(&self) -> ClaudeAiShareProvider {
        ClaudeAiShareProvider::with_program(self.dir.path().join("claude"))
    }

    /// Answers the next run as one whose Claude Code isn't signed in.
    fn signed_out(&self) {
        let lines = [
            json!({"type": "system", "subtype": "init", "tools": ["Bash"]}),
            json!({"type": "assistant", "message": {"content": [{"type": "text", "text": "Not logged in"}]}, "error": "authentication_failed"}),
            json!({"type": "result", "subtype": "success", "is_error": true, "result": "Not logged in · Please run /login"}),
        ];
        let lines: Vec<String> = lines.iter().map(Value::to_string).collect();
        std::fs::write(
            self.dir.path().join("answer.jsonl"),
            lines.join("\n") + "\n",
        )
        .unwrap();
    }

    /// Answers the next run as one whose Artifact tool answered `outputs` and
    /// whose model replied `reply`.
    fn answer(&self, outputs: &[&str], reply: &str, failed: bool) {
        let mut lines =
            vec![json!({"type": "system", "subtype": "init", "tools": ["Artifact"]}).to_string()];
        for (n, output) in outputs.iter().enumerate() {
            lines.push(
                json!({"type": "assistant", "message": {"content": [
                    {"type": "tool_use", "id": format!("t{n}"), "name": "Artifact", "input": {}}
                ]}})
                .to_string(),
            );
            lines.push(
                json!({"type": "user", "message": {"content": [
                    {"type": "tool_result", "tool_use_id": format!("t{n}"), "content": [{"type": "text", "text": output}]}
                ]}})
                .to_string(),
            );
        }
        lines.push(
            json!({"type": "result", "subtype": "success", "is_error": failed, "result": reply})
                .to_string(),
        );
        std::fs::write(
            self.dir.path().join("answer.jsonl"),
            lines.join("\n") + "\n",
        )
        .unwrap();
    }

    fn prompts(&self) -> String {
        std::fs::read_to_string(self.dir.path().join("prompts")).unwrap_or_default()
    }
}

#[tokio::test]
async fn a_listing_keeps_only_the_pages_the_artifact_tool_listed() -> Result<()> {
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;
    let fake = Fake::new();
    let tool = format!(
        "2 artifacts, newest first:\n1. Station readings  {}  updated 2 hours ago\n2. Budget  {}  updated yesterday",
        url(1),
        url(2)
    );
    let reply = json!([
        {"title": "Station readings", "url": url(1), "updated": "2 hours ago"},
        {"title": "  Budget\n2026 ", "url": url(2), "updated": "yesterday"},
        // Never listed by the tool: the model made it up.
        {"title": "Made up", "url": url(9), "updated": "now"},
        // The same page again, and not a claude.ai page at all.
        {"title": "Station readings", "url": format!("{}#top", url(1))},
        {"title": "Elsewhere", "url": "https://example.com/artifact/1"},
    ])
    .to_string();
    fake.answer(&[&tool], &format!("Here they are:\n{reply}"), false);
    let listed = list(&core, &fake.provider()).await?;
    assert_eq!(
        listed,
        json!({"artifacts": [
            {"url": url(1), "title": "Station readings", "updated": "2 hours ago"},
            {"url": url(2), "title": "Budget 2026", "updated": "yesterday"},
        ]})
    );
    // Claude Code is asked only to list: nothing is read, changed or copied.
    let prompts = fake.prompts();
    assert!(
        prompts.contains("action \"list\", scope \"mine\""),
        "{prompts}"
    );
    assert!(prompts.contains("don't read, publish, change or delete anything"));

    // Nothing listed is an empty list, not an error.
    fake.answer(&["No artifacts yet."], "[]", false);
    assert_eq!(
        list(&core, &fake.provider()).await?,
        json!({"artifacts": []})
    );
    Ok(())
}

#[tokio::test]
async fn a_listing_that_fails_says_why() -> Result<()> {
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;
    let fake = Fake::new();
    fake.answer(&[], "The Artifact tool is busy, try again", true);
    let error = format!("{:#}", list(&core, &fake.provider()).await.unwrap_err());
    assert!(error.contains("didn't list the artifacts"), "{error}");
    assert!(error.contains("try again"), "{error}");
    assert!(core.state.notices.lock().is_empty());

    // Signed out, only the user can fix it: a Needs-you card asks them to.
    fake.signed_out();
    assert!(list(&core, &fake.provider()).await.is_err());
    assert!(
        core.state
            .notices
            .lock()
            .iter()
            .any(|notice| notice.title == SIGN_IN_TITLE)
    );
    Ok(())
}

#[tokio::test]
async fn the_copies_an_earlier_import_made_are_found_until_archived() -> Result<()> {
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;
    let thread = uuid::Uuid::new_v4().to_string();
    let cwd = root.path().join("work");
    std::fs::create_dir_all(&cwd)?;
    core.state.store.lock().create(
        &thread,
        "Chief of Staff",
        crate::model::Workspace {
            cwd: cwd.display().to_string(),
            repository: None,
            branch: None,
            head: None,
            dirty: false,
            observed_at: String::new(),
            remote: None,
        },
    )?;
    let mut ids = Vec::new();
    for title in ["Copied", "Made here"] {
        let made = crate::workflow::execute(
            &core,
            &thread,
            "create_brief",
            json!({"title": title, "summary": "A page.", "text": "<!DOCTYPE html><html><body>Hi</body></html>"}),
            false,
        )
        .await?;
        ids.push(made["id"].as_str().unwrap().to_owned());
    }
    // As an earlier import left it: the claude.ai address in the body.
    core.state.store.lock().conn.execute(
        "UPDATE artifacts SET body=json_set(body, '$.claudeUrl', ?1) WHERE id=?2",
        rusqlite::params![url(1), ids[0]],
    )?;
    let copies = crate::claude_gallery::copies(&core)?;
    assert_eq!(
        copies,
        json!({"copies": [{"id": ids[0], "threadId": thread, "url": url(1)}]})
    );

    core.state
        .store
        .lock()
        .set_brief_state(&thread, json!({"id": ids[0], "archived": true}))?;
    assert_eq!(crate::claude_gallery::copies(&core)?, json!({"copies": []}));
    Ok(())
}
