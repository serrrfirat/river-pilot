use anyhow::Result;
use serde_json::{Value, json};

use crate::{
    app::Core,
    artifact_model_tests::{text_model, thread_with_artifact},
    stop_all_tests::core_with_model,
};

fn url() -> String {
    format!(
        "https://github.com/acme/rundown-test/pull/{}",
        uuid::Uuid::new_v4().as_u128() % 900_000 + 100_000
    )
}

fn publish(url: &str, body: &str) {
    let mut snapshot = crate::pr_tests::snapshot();
    snapshot.url = url.to_owned();
    snapshot.body = Some(body.into());
    crate::pr_poller::pollers().publish(url, snapshot, tokio::time::Instant::now());
}

async fn rundown(core: &Core, url: &str, agent: bool) -> Result<Value> {
    crate::workflow::execute(core, "", "pr_rundown", json!({"url": url}), agent).await
}

#[tokio::test]
async fn a_rundown_is_written_once_for_each_description() -> Result<()> {
    let root = tempfile::tempdir()?;
    let (model, requests) = text_model("Search now marks\n\nthe right words.")?;
    let core = core_with_model(root.path(), &model.url)?;
    let (chief, _) = thread_with_artifact(&core, "test/test-model")?;
    core.state.store.lock().set_delegate(&chief, true)?;
    let url = url();
    publish(&url, "## Summary\nHighlights were off by one.");

    for _ in 0..2 {
        let reply = rundown(&core, &url, false).await?;
        assert_eq!(reply["rundown"], "Search now marks the right words.");
        assert_eq!(reply["body"], "## Summary\nHighlights were off by one.");
    }
    assert_eq!(requests.lock().len(), 1, "the second is the one kept");
    let sent = requests.lock()[0].clone();
    assert!(sent["input"].to_string().contains("off by one"));
    assert!(sent["tools"].as_array().is_none_or(Vec::is_empty));

    publish(&url, "Highlights were off by two.");
    rundown(&core, &url, false).await?;
    assert_eq!(requests.lock().len(), 2, "a new description is read again");
    Ok(())
}

#[tokio::test]
async fn without_a_description_or_a_model_the_card_still_has_the_words() -> Result<()> {
    let root = tempfile::tempdir()?;
    let (model, requests) = text_model("Unused")?;
    let core = core_with_model(root.path(), &model.url)?;
    let empty = url();
    publish(&empty, "");
    assert_eq!(rundown(&core, &empty, false).await?["rundown"], Value::Null);
    assert!(requests.lock().is_empty());

    // No Chief of Staff, and no default model: the description comes back alone.
    core.state.config.lock().default_model = String::new();
    let plain = url();
    publish(&plain, "Highlights were off by one.");
    let reply = rundown(&core, &plain, false).await?;
    assert_eq!(reply["rundown"], Value::Null);
    assert_eq!(reply["body"], "Highlights were off by one.");
    Ok(())
}

#[tokio::test]
async fn an_agent_cannot_ask_for_one() -> Result<()> {
    let root = tempfile::tempdir()?;
    let (model, requests) = text_model("Unused")?;
    let core = core_with_model(root.path(), &model.url)?;
    let url = url();
    publish(&url, "Highlights were off by one.");
    assert!(rundown(&core, &url, true).await.is_err());
    assert!(requests.lock().is_empty());
    Ok(())
}
