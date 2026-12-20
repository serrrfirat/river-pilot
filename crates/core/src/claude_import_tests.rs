//! `claude_import` against a stand-in `claude`: a shell script that answers a
//! listing or a read as Claude Code's Artifact tool does in stream-json, from
//! answers each test writes for it.

use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use anyhow::Result;
use parking_lot::Mutex;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    app::{Core, Events, Install, NoopPlatform, State},
    artifact_shares::ShareCaller,
    claude_import::{EVENT, Pick, import, list, picks, start_with},
    config::Config,
    model::Workspace,
    share_claude::{ClaudeAiShareProvider, PROVIDER_ID},
    store::Store,
};

fn url(n: u32) -> String {
    format!("https://claude.ai/code/artifact/5fbea6f3-0000-4000-8000-{n:012}")
}

const PAGE: &str = "<!DOCTYPE html><html><head><title>Stations</title></head><body><h1>Stations</h1></body></html>";

#[derive(Default)]
struct Heard(Mutex<Vec<(String, Value)>>);

impl Events for Heard {
    fn emit(&self, name: &str, payload: Value) -> Result<()> {
        self.0.lock().push((name.to_owned(), payload));
        Ok(())
    }
}

struct Setup {
    _root: tempfile::TempDir,
    core: Core,
    heard: Arc<Heard>,
    thread: String,
}

fn setup() -> Result<Setup> {
    let root = tempfile::TempDir::new()?;
    let store = Store::open(root.path())?;
    let install = Install {
        root: root.path().to_path_buf(),
        resource_dir: root.path().to_path_buf(),
        system_config_dir: root.path().to_path_buf(),
        version: "test".to_owned(),
    };
    let state = State::new(install, store, Config::default(), None)?;
    let heard = Arc::new(Heard::default());
    let core = Core::new(Arc::new(state), heard.clone(), Arc::new(NoopPlatform));
    let thread = Uuid::new_v4().to_string();
    let cwd = root.path().join("work");
    std::fs::create_dir_all(&cwd)?;
    core.state.store.lock().create(
        &thread,
        "Chief of Staff",
        Workspace {
            cwd: cwd.display().to_string(),
            repository: None,
            branch: None,
            head: None,
            dirty: false,
            observed_at: String::new(),
            remote: None,
        },
    )?;
    Ok(Setup {
        _root: root,
        core,
        heard,
        thread,
    })
}

/// A `claude` that records each prompt, answers a listing with `list.jsonl`
/// and a read of artifact `<id>` with `read-<id>.jsonl` after copying
/// `files-<id>` into `saved/` in its folder; `@PWD@` in an answer is that
/// folder.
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
here=$(pwd)
case "$2" in
  *'action "list"'*) sed "s|@PWD@|$here|g" '{d}/list.jsonl' ;;
  *) id=$(printf '%s' "$2" | sed -n 's|.*claude\.ai/code/artifact/\([0-9a-f-]*\).*|\1|p')
     if [ -d '{d}/files-'"$id" ]; then mkdir -p saved && cp -R '{d}/files-'"$id"/. saved/; fi
     sed "s|@PWD@|$here|g" '{d}/read-'"$id"'.jsonl' ;;
esac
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

    fn answer_list(&self, outputs: &[&str], reply: &str) {
        std::fs::write(self.dir.path().join("list.jsonl"), stream(outputs, reply)).unwrap();
    }

    /// Answers a read of page `n` with `outputs` and `reply`, its tool
    /// having saved `files` (name, contents).
    fn answer_read(&self, n: u32, outputs: &[&str], reply: &str, files: &[(&str, &str)]) {
        let id = url(n).rsplit('/').next().unwrap().to_owned();
        let folder = self.dir.path().join(format!("files-{id}"));
        let _ = std::fs::remove_dir_all(&folder);
        for (name, contents) in files {
            let path = folder.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, contents).unwrap();
        }
        std::fs::write(
            self.dir.path().join(format!("read-{id}.jsonl")),
            stream(outputs, reply),
        )
        .unwrap();
    }

    fn prompts(&self) -> String {
        std::fs::read_to_string(self.dir.path().join("prompts")).unwrap_or_default()
    }
}

/// Claude Code's stream-json for a run whose Artifact tool answered
/// `outputs` and whose model replied `reply`.
fn stream(outputs: &[&str], reply: &str) -> String {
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
        json!({"type": "result", "subtype": "success", "is_error": false, "result": reply})
            .to_string(),
    );
    lines.join("\n") + "\n"
}

/// A read whose answer names the saved file holding the whole page, as a
/// page the user can edit has, followed by the start of the page.
fn read_saved(fake: &Fake, n: u32, page: &str) {
    let output = format!(
        "{} · writer · version 3\nThe full page is saved at @PWD@/saved/index.html.\n\n{}",
        url(n),
        &page[..page.len().min(40)]
    );
    fake.answer_read(
        n,
        &[&output],
        r#"{"page": "@PWD@/saved/index.html"}"#,
        &[("index.html", page)],
    );
}

fn pick(n: u32, title: &str) -> Pick {
    Pick {
        url: url(n),
        title: title.to_owned(),
    }
}

fn brief(core: &Core, id: &Value) -> Value {
    core.state.reader.lock().plan(id.as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn a_listing_keeps_only_the_pages_the_artifact_tool_listed() -> Result<()> {
    let setup = setup()?;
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
    fake.answer_list(&[&tool], &format!("Here they are:\n{reply}"));
    let listed = list(&setup.core, &fake.provider()).await?;
    let artifacts = listed["artifacts"].as_array().unwrap();
    assert_eq!(artifacts.len(), 2, "{listed}");
    assert_eq!(artifacts[0]["url"], url(1));
    assert_eq!(artifacts[0]["title"], "Station readings");
    assert_eq!(artifacts[0]["updated"], "2 hours ago");
    assert_eq!(artifacts[0]["imported"], Value::Null);
    assert_eq!(artifacts[1]["title"], "Budget 2026");
    assert!(fake.prompts().contains("scope \"mine\""));

    // Once one is brought over, the listing says which artifact it became.
    read_saved(&fake, 1, PAGE);
    let results = import(
        &setup.core,
        &fake.provider(),
        &setup.thread,
        vec![pick(1, "Station readings")],
    )
    .await;
    let listed = list(&setup.core, &fake.provider()).await?;
    assert_eq!(listed["artifacts"][0]["imported"], results[0]["id"]);
    assert_eq!(listed["artifacts"][1]["imported"], Value::Null);

    // Nothing listed is an empty list, not an error.
    fake.answer_list(&["No artifacts yet."], "[]");
    let listed = list(&setup.core, &fake.provider()).await?;
    assert_eq!(listed["artifacts"], json!([]));
    Ok(())
}

#[tokio::test]
async fn an_artifact_comes_over_from_the_file_its_read_saved() -> Result<()> {
    let setup = setup()?;
    let fake = Fake::new();
    read_saved(&fake, 1, PAGE);
    let results = import(
        &setup.core,
        &fake.provider(),
        &setup.thread,
        vec![pick(1, "Station readings")],
    )
    .await;
    assert_eq!(results[0]["state"], "imported", "{results:?}");
    assert_eq!(results[0]["linked"], false);
    let saved = brief(&setup.core, &results[0]["id"]);
    assert_eq!(saved["html"], PAGE);
    assert_eq!(saved["title"], "Station readings");
    assert_eq!(saved["claudeUrl"], url(1));
    let prompts = fake.prompts();
    assert!(prompts.contains(&format!("Read the user's artifact {}", url(1))));
    assert!(prompts.contains("don't publish, change or delete anything"));
    Ok(())
}

#[tokio::test]
async fn a_page_shown_whole_in_the_answer_comes_over_without_a_saved_file() -> Result<()> {
    let setup = setup()?;
    let fake = Fake::new();
    let output = format!("{} · reader\n\n{PAGE}\n", url(3));
    fake.answer_read(3, &[&output], "{}", &[]);
    let results = import(
        &setup.core,
        &fake.provider(),
        &setup.thread,
        vec![pick(3, "")],
    )
    .await;
    assert_eq!(results[0]["state"], "imported", "{results:?}");
    let saved = brief(&setup.core, &results[0]["id"]);
    assert_eq!(saved["html"], PAGE);
    assert_eq!(saved["title"], "Imported artifact");
    Ok(())
}

#[tokio::test]
async fn an_answer_too_long_to_show_is_read_from_the_file_claude_code_kept_it_in() -> Result<()> {
    let setup = setup()?;
    let fake = Fake::new();
    let output = "Output too large (2.1 MB). Full output saved to: @PWD@/saved/tool-output.txt\n\nPreview: header only";
    let kept = format!("{} · writer\n\n{PAGE}\n", url(4));
    fake.answer_read(4, &[output], "{}", &[("tool-output.txt", &kept)]);
    let results = import(
        &setup.core,
        &fake.provider(),
        &setup.thread,
        vec![pick(4, "Big")],
    )
    .await;
    assert_eq!(results[0]["state"], "imported", "{results:?}");
    assert_eq!(brief(&setup.core, &results[0]["id"])["html"], PAGE);
    Ok(())
}

#[tokio::test]
async fn a_multi_file_artifact_comes_over_as_one_page() -> Result<()> {
    let setup = setup()?;
    let fake = Fake::new();
    let index = "<!DOCTYPE html><html><head><link rel=\"stylesheet\" href=\"style.css\"></head><body><img src=\"img/logo.svg\"><script src=\"app.js\"></script></body></html>";
    let outputs = [
        format!(
            "{} · writer\nFiles: index.html, style.css, app.js, img/logo.svg\nThe full page is saved at @PWD@/saved/index.html.\n\n{index}",
            url(2)
        ),
        "style.css saved at @PWD@/saved/style.css".to_owned(),
        "app.js saved at @PWD@/saved/app.js".to_owned(),
        "img/logo.svg saved at @PWD@/saved/img/logo.svg".to_owned(),
    ];
    let outputs: Vec<&str> = outputs.iter().map(String::as_str).collect();
    let reply = json!({
        "page": "@PWD@/saved/index.html",
        "files": {
            "style.css": "@PWD@/saved/style.css",
            "app.js": "@PWD@/saved/app.js",
            "img/logo.svg": "@PWD@/saved/img/logo.svg",
            // A way out of the artifact's folder is never followed.
            "../escape.css": "@PWD@/saved/style.css",
        }
    })
    .to_string();
    fake.answer_read(
        2,
        &outputs,
        &reply,
        &[
            ("index.html", index),
            ("style.css", "h1 { color: rebeccapurple; }"),
            ("app.js", "document.title = 'Budget';"),
            (
                "img/logo.svg",
                "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"4\" height=\"4\"></svg>",
            ),
        ],
    );
    let results = import(
        &setup.core,
        &fake.provider(),
        &setup.thread,
        vec![pick(2, "Budget")],
    )
    .await;
    assert_eq!(results[0]["state"], "imported", "{results:?}");
    let html = brief(&setup.core, &results[0]["id"])["html"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(html.contains("rebeccapurple"), "{html}");
    assert!(html.contains("document.title = 'Budget';"), "{html}");
    assert!(html.contains("data:image/svg+xml"), "{html}");
    assert!(!html.contains("href=\"style.css\""), "{html}");
    Ok(())
}

#[tokio::test]
async fn only_files_the_tool_named_in_folders_claude_code_writes_to_are_read() -> Result<()> {
    let setup = setup()?;
    let fake = Fake::new();
    // The model points at a page the tool never named: not read.
    let stray = tempfile::NamedTempFile::new()?;
    std::fs::write(
        stray.path(),
        "<!DOCTYPE html><html><body>not this</body></html>",
    )?;
    let output = format!("{} · writer\n\n{PAGE}", url(5));
    let reply = json!({
        "page": stray.path().display().to_string(),
        // Named by the page's own words only, and outside every folder Claude Code writes to.
        "files": {"notes.txt": "/etc/passwd"},
    })
    .to_string();
    fake.answer_read(5, &[&output], &reply, &[]);
    let results = import(
        &setup.core,
        &fake.provider(),
        &setup.thread,
        vec![pick(5, "Notes")],
    )
    .await;
    assert_eq!(results[0]["state"], "imported", "{results:?}");
    assert_eq!(brief(&setup.core, &results[0]["id"])["html"], PAGE);

    // Named by the tool, but outside those folders: still not read.
    let output = format!(
        "{} · writer\nSaved at /etc/passwd\n\n<!DOCTYPE html><html><body>",
        url(6)
    );
    fake.answer_read(
        6,
        &[&output],
        r#"{"page": "/etc/passwd", "files": {"a.txt": "/etc/passwd"}}"#,
        &[],
    );
    let results = import(
        &setup.core,
        &fake.provider(),
        &setup.thread,
        vec![pick(6, "Passwords")],
    )
    .await;
    assert_eq!(results[0]["state"], "failed", "{results:?}");
    assert!(
        results[0]["reason"]
            .as_str()
            .unwrap()
            .contains("didn't hand over the whole page")
    );
    Ok(())
}

#[tokio::test]
async fn importing_again_brings_the_newest_version_over_instead_of_a_copy() -> Result<()> {
    let setup = setup()?;
    let fake = Fake::new();
    read_saved(&fake, 1, PAGE);
    let first = import(
        &setup.core,
        &fake.provider(),
        &setup.thread,
        vec![pick(1, "Stations")],
    )
    .await;
    let again = import(
        &setup.core,
        &fake.provider(),
        &setup.thread,
        vec![pick(1, "Stations")],
    )
    .await;
    assert_eq!(again[0]["state"], "unchanged", "{again:?}");
    assert_eq!(again[0]["id"], first[0]["id"]);

    let first_revision = brief(&setup.core, &first[0]["id"])["revision"]
        .as_u64()
        .unwrap();
    let newer = PAGE.replace("<h1>Stations</h1>", "<h1>Stations, now with wind</h1>");
    read_saved(&fake, 1, &newer);
    let updated = import(
        &setup.core,
        &fake.provider(),
        &setup.thread,
        vec![pick(1, "Stations")],
    )
    .await;
    assert_eq!(updated[0]["state"], "updated", "{updated:?}");
    assert_eq!(updated[0]["id"], first[0]["id"]);
    let saved = brief(&setup.core, &first[0]["id"]);
    assert_eq!(saved["html"], newer);
    assert_eq!(saved["revision"], updated[0]["revision"]);
    assert_eq!(saved["revision"].as_u64(), Some(first_revision + 1));
    // It still knows where it came from.
    assert_eq!(saved["claudeUrl"], url(1));
    Ok(())
}

#[tokio::test]
async fn an_import_is_linked_to_its_page_without_publishing_and_unlinking_keeps_the_page()
-> Result<()> {
    let setup = setup()?;
    let fake = Fake::new();
    setup.core.state.config.lock().claude_artifacts.publish = true;
    setup
        .core
        .state
        .shares
        .set_test_providers(vec![Arc::new(fake.provider())]);
    read_saved(&fake, 1, PAGE);
    let results = import(
        &setup.core,
        &fake.provider(),
        &setup.thread,
        vec![pick(1, "Stations")],
    )
    .await;
    assert_eq!(results[0]["linked"], true, "{results:?}");
    let shares = crate::artifact_shares::share_list_workflow(
        &setup.core,
        &setup.thread,
        &json!({"threadId": setup.thread}),
        ShareCaller::LocalUser,
        None,
    )
    .await?;
    let share = &shares["shares"][0];
    assert_eq!(share["provider"], PROVIDER_ID);
    assert_eq!(share["url"], url(1));
    assert_eq!(share["liveSync"], true);
    // Claude Code was only asked to read it.
    let prompts = fake.prompts();
    assert!(!prompts.contains("Publish"), "{prompts}");

    crate::artifact_shares::share_revoke_workflow(
        &setup.core,
        &json!({"id": share["id"]}),
        ShareCaller::LocalUser,
    )
    .await?;
    let prompts = fake.prompts();
    assert!(
        !prompts
            .to_ascii_lowercase()
            .contains("delete their artifact"),
        "{prompts}"
    );
    Ok(())
}

#[tokio::test]
async fn an_import_runs_in_the_background_and_tells_the_window_how_it_went() -> Result<()> {
    let setup = setup()?;
    let fake = Fake::new();
    read_saved(&fake, 1, PAGE);
    fake.answer_read(7, &["Not found"], "It isn't there.", &[]);
    let started = start_with(
        &setup.core,
        fake.provider(),
        &setup.thread,
        vec![pick(1, "Stations"), pick(7, "Gone")],
    )?;
    assert_eq!(started, json!({"started": true, "total": 2}));
    let deadline = Instant::now() + Duration::from_secs(30);
    let finished = loop {
        let heard = setup.heard.0.lock().clone();
        if let Some((_, finished)) = heard
            .iter()
            .find(|(name, payload)| name == EVENT && payload["finished"] == true)
        {
            break (heard.clone(), finished.clone());
        }
        assert!(Instant::now() < deadline, "never finished: {heard:?}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    let (heard, finished) = finished;
    let progress: Vec<&Value> = heard
        .iter()
        .filter(|(name, payload)| name == EVENT && payload.get("finished").is_none())
        .map(|(_, payload)| payload)
        .collect();
    assert_eq!(progress[0]["title"], "Stations");
    assert_eq!(progress[1]["done"], 1);
    assert_eq!(finished["results"][0]["state"], "imported");
    assert_eq!(finished["results"][1]["state"], "failed");

    // Bad picks are refused before anything runs.
    for bad in [
        vec![],
        vec![Pick {
            url: "https://example.com/artifact/1".to_owned(),
            title: String::new(),
        }],
    ] {
        assert!(start_with(&setup.core, fake.provider(), &setup.thread, bad).is_err());
    }
    assert!(
        start_with(
            &setup.core,
            fake.provider(),
            "no-such-thread",
            vec![pick(1, "")]
        )
        .is_err()
    );
    Ok(())
}

#[test]
fn picks_are_read_once_each() {
    let read = picks(&json!({"artifacts": [
        {"url": url(1), "title": "One"},
        {"url": format!(" {} ", url(1)), "title": "One again"},
        {"url": url(2)},
    ]}))
    .unwrap();
    assert_eq!(read.len(), 2);
    assert_eq!(read[1].title, "");
    assert!(picks(&json!({"artifacts": []})).is_err());
    assert!(picks(&json!({})).is_err());
}
