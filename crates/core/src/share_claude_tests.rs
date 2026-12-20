//! `share_claude` against a stand-in `claude`: a shell script that records
//! how it was run and answers as Claude Code does in stream-json.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use anyhow::Result;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    app::{Core, Events, Install, NoopPlatform, State},
    artifact_shares::{
        ShareAudienceKind, ShareProvider, ShareProviderStatus, ShareRevoke, ShareTargetKind,
        ShareUpload,
    },
    config::Config,
    model::Workspace,
    share_claude::{ClaudeAiShareProvider, PROVIDER_ID, publish_new},
    store::Store,
};

const URL: &str = "https://claude.ai/code/artifact/5fbea6f3-0000-4000-8000-000000000001";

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

/// A `claude` that answers `auth status --json` as signed in (or out, when
/// the `signed-out` file exists), and any `--print` run by recording its
/// arguments, its artifact switch and the file it was handed, then replying
/// as the `mode` file says: `publish` (the default), `no-tool`, `signed-out`
/// or `refuse`.
struct Fake {
    dir: tempfile::TempDir,
    program: PathBuf,
}

impl Fake {
    fn new() -> Self {
        let dir = tempfile::TempDir::new().unwrap();
        let program = dir.path().join("claude");
        let d = dir.path().display();
        let script = format!(
            r#"#!/bin/sh
if [ "$1" = auth ]; then
  if [ -e '{d}/signed-out' ]; then echo '{{"loggedIn": false, "authMethod": "none"}}'; exit 1; fi
  echo '{{"loggedIn": true, "authMethod": "claude.ai"}}'; exit 0
fi
printf '%s\n' "$@" > '{d}/args'
printf '%s|%s|%s\n' "$CLAUDE_CODE_ARTIFACT" "$CLAUDE_CODE_ARTIFACT_AUTO_OPEN" "$CLAUDE_CODE_ARTIFACT_PUBLISH_EDITS" > '{d}/env'
[ -e artifact.html ] && cp artifact.html '{d}/published.html'
mode=publish; [ -e '{d}/mode' ] && mode=$(cat '{d}/mode')
case "$mode" in
  no-tool) echo '{{"type":"system","subtype":"init","tools":["Bash","Read"]}}'
           echo '{{"type":"result","subtype":"success","is_error":false,"result":"I wrote it to artifact.html."}}' ;;
  signed-out) echo '{{"type":"system","subtype":"init","tools":["Bash"]}}'
              echo '{{"type":"assistant","message":{{"content":[{{"type":"text","text":"Not logged in"}}]}},"error":"authentication_failed"}}'
              echo '{{"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login"}}' ;;
  refuse) echo '{{"type":"system","subtype":"init","tools":["Artifact"]}}'
          echo '{{"type":"result","subtype":"success","is_error":false,"result":"NOT DELETED the person must confirm deletes"}}' ;;
  *) echo '{{"type":"system","subtype":"init","tools":["Artifact","Read"]}}'
     echo '{{"type":"assistant","message":{{"content":[{{"type":"tool_use","id":"t1","name":"Artifact","input":{{}}}}]}}}}'
     echo '{{"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"t1","content":[{{"type":"text","text":"Published version 2 at {URL}."}}]}}]}}}}'
     case "$2" in
       *"Delete it"*) echo '{{"type":"result","subtype":"success","is_error":false,"result":"DELETED"}}' ;;
       *) echo '{{"type":"result","subtype":"success","is_error":false,"result":"{URL}"}}' ;;
     esac ;;
esac
"#
        );
        std::fs::write(&program, script).unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        Self { dir, program }
    }

    fn provider(&self) -> ClaudeAiShareProvider {
        ClaudeAiShareProvider::with_program(self.program.clone())
    }

    fn set(&self, mode: &str) {
        std::fs::write(self.dir.path().join("mode"), mode).unwrap();
    }

    fn read(&self, name: &str) -> String {
        std::fs::read_to_string(self.dir.path().join(name)).unwrap_or_default()
    }
}

fn upload(text: &str, remote_id: Option<&str>) -> ShareUpload {
    ShareUpload {
        share_id: "share-1".to_owned(),
        remote_id: remote_id.map(str::to_owned),
        source_key: "brief:b1".to_owned(),
        target_kind: ShareTargetKind::Brief,
        title: "Station \"readings\"\nlast 30 days".to_owned(),
        filename: "station-readings.html".to_owned(),
        content_type: "text/html; charset=utf-8".to_owned(),
        bytes: text.as_bytes().to_vec(),
        sha256: String::new(),
        audience_kind: ShareAudienceKind::Custom,
        audience_emails: Vec::new(),
        live_sync: true,
        revision: 3,
        upload_started_at_ms: 0,
        workspace_path: None,
    }
}

const PAGE: &str = "<!DOCTYPE html><html><body><h1>Stations</h1></body></html>";

#[tokio::test]
async fn an_artifact_is_published_as_it_is_by_claude_code_with_only_its_artifact_tool() -> Result<()>
{
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;
    let fake = Fake::new();
    let published = fake.provider().publish(&core, upload(PAGE, None)).await?;
    assert_eq!(published.url, URL);
    assert_eq!(published.remote_id, URL);
    assert_eq!(fake.read("published.html"), PAGE);
    assert_eq!(fake.read("env").trim(), "1|0|0");
    let args = fake.read("args");
    let args: Vec<&str> = args.lines().collect();
    assert_eq!(args[0], "--print");
    assert!(args[1].contains("as a new artifact titled \"Station ”readings” last 30 days\""));
    for pair in [
        ["--allowedTools", "Artifact"],
        ["--permission-mode", "dontAsk"],
        ["--model", "haiku"],
        ["--output-format", "stream-json"],
    ] {
        assert!(args.windows(2).any(|w| w == pair), "{pair:?} in {args:?}");
    }
    assert!(args.contains(&"--no-session-persistence"));
    Ok(())
}

#[tokio::test]
async fn an_update_publishes_a_new_version_of_the_same_page() -> Result<()> {
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;
    let fake = Fake::new();
    let updated = fake
        .provider()
        .update(&core, upload(PAGE, Some(URL)))
        .await?;
    assert_eq!(updated.url, URL);
    assert!(
        fake.read("args")
            .contains(&format!("new version of the existing artifact {URL}"))
    );
    // With no page to update there is nothing to send.
    let missing = fake.provider().update(&core, upload(PAGE, None)).await;
    assert!(missing.is_err());
    Ok(())
}

#[tokio::test]
async fn text_that_is_not_a_page_is_published_in_a_plain_page_of_its_own() -> Result<()> {
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;
    let fake = Fake::new();
    let mut markdown = upload("# Notes\n\n<b>1 < 2</b>", None);
    markdown.content_type = "text/markdown".to_owned();
    fake.provider().publish(&core, markdown).await?;
    let page = fake.read("published.html");
    assert!(page.starts_with("<!DOCTYPE html>"));
    assert!(page.contains("<pre># Notes\n\n&lt;b&gt;1 &lt; 2&lt;/b&gt;</pre>"));
    Ok(())
}

#[tokio::test]
async fn a_claude_code_that_cannot_publish_says_why() -> Result<()> {
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;
    let fake = Fake::new();

    fake.set("no-tool");
    let error = fake
        .provider()
        .publish(&core, upload(PAGE, None))
        .await
        .unwrap_err();
    assert!(
        format!("{error:#}")
            .contains("takes a claude.ai sign-in on a Pro, Max, Team or Enterprise plan")
    );

    fake.set("signed-out");
    let error = fake
        .provider()
        .publish(&core, upload(PAGE, None))
        .await
        .unwrap_err();
    assert!(format!("{error:#}").contains("Sign in with Claude"));
    // Only the user can fix that: a Needs-you card asks them to.
    assert!(
        core.state
            .notices
            .lock()
            .iter()
            .any(|notice| notice.title == crate::share_claude::SIGN_IN_TITLE)
    );

    let missing = ClaudeAiShareProvider::with_program(root.path().join("no-claude"));
    let error = missing
        .publish(&core, upload(PAGE, None))
        .await
        .unwrap_err();
    assert!(format!("{error:#}").contains("Install Claude Code"));
    Ok(())
}

#[tokio::test]
async fn a_revoke_deletes_the_page_and_fails_when_claude_code_did_not() -> Result<()> {
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;
    let fake = Fake::new();
    let revoke = |remote_id: Option<&str>| ShareRevoke {
        share_id: "share-1".to_owned(),
        remote_id: remote_id.map(str::to_owned),
        source_key: "brief:b1".to_owned(),
        revoked_at_ms: 0,
        workspace_path: None,
    };
    fake.provider().revoke(&core, revoke(Some(URL))).await?;
    assert!(
        fake.read("args")
            .contains(&format!("delete their artifact {URL}"))
    );
    // Never published: nothing to delete, and Claude Code is not run.
    std::fs::remove_file(fake.dir.path().join("args"))?;
    fake.provider().revoke(&core, revoke(None)).await?;
    assert_eq!(fake.read("args"), "");

    fake.set("refuse");
    let error = fake
        .provider()
        .revoke(&core, revoke(Some(URL)))
        .await
        .unwrap_err();
    let error = format!("{error:#}");
    assert!(error.contains("the person must confirm deletes"), "{error}");
    assert!(error.contains("Delete it there"), "{error}");
    Ok(())
}

/// A page an earlier River Pilot brought over from claude.ai, linked as a
/// share then: it is only looked at now, so an edit of that copy is never
/// published over it, and unlinking never deletes it.
#[tokio::test]
async fn a_page_brought_over_from_claude_ai_is_never_written_to_or_deleted() -> Result<()> {
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;
    let fake = Fake::new();
    crate::artifact_shares::mutate_provider_state(&core, PROVIDER_ID, |state| {
        *state = Some(json!({ "adopted": [URL] }).to_string());
        Ok(())
    })?;
    let updated = fake
        .provider()
        .update(&core, upload(PAGE, Some(&format!("{URL}#top"))))
        .await?;
    assert_eq!(updated.url, format!("{URL}#top"));
    assert_eq!(fake.read("args"), "", "Claude Code was run");

    fake.provider()
        .revoke(
            &core,
            ShareRevoke {
                share_id: "share-1".to_owned(),
                remote_id: Some(URL.to_owned()),
                source_key: "brief:b1".to_owned(),
                revoked_at_ms: 0,
                workspace_path: None,
            },
        )
        .await?;
    assert_eq!(fake.read("args"), "", "Claude Code was run");
    Ok(())
}

#[tokio::test]
async fn its_status_follows_claude_code_s_own_sign_in() -> Result<()> {
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;
    let fake = Fake::new();
    assert_eq!(
        fake.provider().status(&core).await,
        ShareProviderStatus::Ready
    );
    std::fs::write(fake.dir.path().join("signed-out"), "")?;
    assert!(matches!(
        fake.provider().status(&core).await,
        ShareProviderStatus::Unconfigured { hint } if hint.contains("Sign in with Claude")
    ));
    Ok(())
}

#[tokio::test]
async fn claude_ai_is_offered_first_only_while_claude_code_publishes_there() -> Result<()> {
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;
    let ids = |core: &Core| -> Vec<String> {
        crate::artifact_shares::providers(core)
            .iter()
            .map(|provider| provider.id().to_owned())
            .collect()
    };
    assert!(!ids(&core).contains(&PROVIDER_ID.to_owned()));
    core.state.config.lock().claude_artifacts.publish = true;
    assert_eq!(ids(&core).first().map(String::as_str), Some(PROVIDER_ID));
    Ok(())
}

#[tokio::test]
async fn a_new_page_an_agent_writes_is_published_and_kept_current_once_turned_on() -> Result<()> {
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;
    let fake = Fake::new();
    core.state
        .shares
        .set_test_providers(vec![Arc::new(fake.provider())]);
    let thread = Uuid::new_v4().to_string();
    let cwd = root.path().join("work");
    std::fs::create_dir_all(&cwd)?;
    core.state.store.lock().create(
        &thread,
        "Stations",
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
    let brief = core.state.store.lock().create_brief(
        &thread,
        json!({"title": "Stations", "summary": "Readings", "text": PAGE}),
    )?;

    // Off: nothing is published.
    publish_new(&core, &thread, &brief);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(fake.read("args"), "");

    core.state.config.lock().claude_artifacts.publish = true;
    publish_new(&core, &thread, &brief);
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    let share = loop {
        let shares = crate::artifact_shares::share_list_workflow(
            &core,
            &thread,
            &json!({"threadId": thread}),
            crate::artifact_shares::ShareCaller::LocalUser,
            None,
        )
        .await?;
        if let Some(share) = shares["shares"]
            .as_array()
            .and_then(|shares| shares.first())
            .filter(|share| share["url"] == URL)
        {
            break share.clone();
        }
        assert!(
            std::time::Instant::now() < deadline,
            "never published: {shares}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(share["provider"], PROVIDER_ID);
    assert_eq!(share["liveSync"], true);
    assert_eq!(fake.read("published.html"), PAGE);
    Ok(())
}
