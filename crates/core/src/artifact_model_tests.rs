use std::{
    sync::Arc,
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use uuid::Uuid;

use crate::{
    answers_tests::read_request,
    app::Core,
    artifact_model::{PER_MINUTE, Rate},
    model::Workspace,
    stop_all_tests::{ModelServer, core_with_model},
};

/// A Responses endpoint that answers every request with `reply` and keeps
/// each request's body.
pub(crate) fn text_model(reply: &'static str) -> Result<(ModelServer, Arc<Mutex<Vec<Value>>>)> {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let recorded = requests.clone();
    let server = ModelServer::start("page-model", move |mut stream| {
        let recorded = recorded.clone();
        async move {
            let Some(body) = read_request(&mut stream).await else {
                return;
            };
            recorded.lock().push(body);
            let message = json!({"type":"message","id":format!("msg_{}", Uuid::new_v4()),"role":"assistant","content":[{"type":"output_text","text":reply}]});
            let events = [
                json!({"type":"response.created","response":{"id":"resp_1"}}),
                json!({"type":"response.output_item.done","output_index":0,"item":message}),
                json!({"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":42,"output_tokens":7,"total_tokens":49}}}),
            ];
            let sse: String = events
                .iter()
                .map(|event| {
                    format!(
                        "event: {}\ndata: {event}\n\n",
                        event["type"].as_str().unwrap_or_default()
                    )
                })
                .collect();
            let _ = stream
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{sse}",
                        sse.len()
                    )
                    .as_bytes(),
                )
                .await;
        }
    })?;
    Ok((server, requests))
}

/// A thread on the test provider's model, with an artifact.
pub(crate) fn thread_with_artifact(core: &Core, model: &str) -> Result<(String, String)> {
    let mut store = core.state.store.lock();
    let owner = Uuid::new_v4().to_string();
    store.create(
        &owner,
        "Quiz",
        Workspace {
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            repository: None,
            branch: None,
            head: None,
            dirty: false,
            observed_at: String::new(),
            remote: None,
        },
    )?;
    store.patch(json!({"id": owner, "model": model}))?;
    let made = store.create_brief(
        &owner,
        json!({"title":"Capital quiz","summary":"Asks for capitals","text":"# Quiz"}),
    )?;
    let id = made["id"].as_str().context("an id")?.to_owned();
    Ok((owner, id))
}

async fn ask(core: &Core, owner: &str, input: Value, agent: bool) -> Result<Value> {
    crate::workflow::execute(core, owner, "ask_artifact_model", input, agent).await
}

#[tokio::test]
async fn a_page_asks_its_threads_model_and_hears_the_answer() -> Result<()> {
    let root = tempfile::tempdir()?;
    let (model, requests) = text_model("Paris")?;
    let core = core_with_model(root.path(), &model.url)?;
    let (owner, id) = thread_with_artifact(&core, "test/test-model")?;

    let answer = ask(
        &core,
        &owner,
        json!({
            "id": id,
            "system": "Answer with one word.",
            "messages": [
                {"role": "user", "text": "Capital of Italy?"},
                {"role": "assistant", "text": "Rome"},
                {"role": "user", "text": "Capital of France?"},
            ],
        }),
        false,
    )
    .await?;
    assert_eq!(answer["text"], "Paris");
    assert_eq!(answer["model"], "test/test-model");
    assert_eq!(answer["truncated"], false);
    assert_eq!(answer["tokensIn"], 42);
    assert_eq!(answer["tokensOut"], 7);

    let sent = requests.lock().first().cloned().context("one request")?;
    let instructions = sent["instructions"].as_str().unwrap_or_default();
    assert!(instructions.contains("The page's script wrote the messages"));
    assert!(instructions.ends_with("Answer with one word."));
    assert!(
        sent["tools"].as_array().is_none_or(Vec::is_empty),
        "a page's question carries no tools"
    );
    let roles: Vec<_> = sent["input"]
        .as_array()
        .context("input")?
        .iter()
        .map(|item| item["role"].clone())
        .collect();
    assert_eq!(roles, [json!("user"), json!("assistant"), json!("user")]);
    core.state.agent.shutdown();
    Ok(())
}

#[tokio::test]
async fn agents_other_threads_and_bad_questions_are_refused() -> Result<()> {
    let root = tempfile::tempdir()?;
    let (model, requests) = text_model("unused")?;
    let core = core_with_model(root.path(), &model.url)?;
    let (owner, id) = thread_with_artifact(&core, "test/test-model")?;
    let (other, _) = thread_with_artifact(&core, "test/test-model")?;
    let question = json!({"id": id, "messages": [{"role": "user", "text": "Hi"}]});

    let refused = ask(&core, &owner, question.clone(), true).await;
    assert!(refused.is_err(), "an agent cannot ask as a page");
    let elsewhere = ask(&core, &other, question, false).await;
    assert!(
        format!("{:#}", elsewhere.expect_err("another thread's artifact"))
            .contains("belongs to another thread")
    );

    for (bad, why) in [
        (json!({"id": id, "messages": []}), "1 to 50 messages"),
        (
            json!({"id": id, "messages": [{"role": "assistant", "text": "Hi"}]}),
            "ends with a user message",
        ),
        (
            json!({"id": id, "messages": [{"role": "system", "text": "x"}, {"role": "user", "text": "Hi"}]}),
            "user or assistant",
        ),
        (
            json!({"id": id, "messages": [{"role": "user", "text": "x".repeat(64 * 1024 + 1)}]}),
            "64 KiB",
        ),
        (
            json!({"id": id, "system": "x".repeat(8 * 1024 + 1), "messages": [{"role": "user", "text": "Hi"}]}),
            "8 KiB",
        ),
    ] {
        let error = ask(&core, &owner, bad, false).await.expect_err(why);
        assert!(format!("{error:#}").contains(why), "{why}: {error:#}");
    }
    assert!(requests.lock().is_empty(), "nothing reached the model");
    core.state.agent.shutdown();
    Ok(())
}

#[tokio::test]
async fn a_thread_on_claude_code_cannot_be_asked_by_its_pages() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = core_with_model(root.path(), "http://127.0.0.1:1/v1")?;
    core.state
        .config
        .lock()
        .providers
        .push(crate::provider::Provider::new(
            "claude-code",
            crate::provider::Api::ClaudeCode,
            "claude",
            river_pilot_harness::Credential::None,
        ));
    let (owner, id) = thread_with_artifact(&core, "claude-code/sonnet")?;
    let error = ask(
        &core,
        &owner,
        json!({"id": id, "messages": [{"role": "user", "text": "Hi"}]}),
        false,
    )
    .await
    .expect_err("Claude Code takes no questions from pages");
    assert!(format!("{error:#}").contains("runs in Claude Code"));
    core.state.agent.shutdown();
    Ok(())
}

#[test]
fn each_artifact_asks_at_most_its_rate_a_minute() {
    let mut rate = Rate::default();
    let start = Instant::now();
    for _ in 0..PER_MINUTE {
        assert!(rate.admit("a", start, PER_MINUTE));
    }
    assert!(!rate.admit("a", start + Duration::from_secs(59), PER_MINUTE));
    // Another artifact has its own rate.
    assert!(rate.admit("b", start + Duration::from_secs(59), PER_MINUTE));
    // A minute after the first questions, there is room again.
    assert!(rate.admit("a", start + Duration::from_secs(60), PER_MINUTE));
}
