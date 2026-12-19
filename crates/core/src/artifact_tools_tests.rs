use std::sync::Arc;

use anyhow::Result;
use parking_lot::Mutex;
use river_pilot_harness::{Class, Spec, tools::BoxFuture};
use serde_json::{Value, json};

use crate::{
    artifact_model_tests::thread_with_artifact,
    artifact_tools::run,
    modules::{ToolContext, ToolPlugin},
    stop_all_tests::core_with_model,
};

/// A connector tool that answers with what it was asked, and keeps the
/// thread each call ran for.
struct Fake {
    name: &'static str,
    class: Class,
    threads: Arc<Mutex<Vec<String>>>,
}

impl ToolPlugin for Fake {
    fn spec(&self) -> Spec {
        Spec {
            name: self.name.to_owned(),
            description: String::new(),
            parameters: json!({"type": "object"}),
            class: self.class,
        }
    }

    fn execute<'a>(
        &'a self,
        ctx: ToolContext<'a>,
        arguments: Value,
    ) -> BoxFuture<'a, Result<Value>> {
        self.threads.lock().push(ctx.thread_id.to_owned());
        Box::pin(async move { Ok(json!({"read": arguments})) })
    }
}

fn lookup(
    class: Class,
    threads: &Arc<Mutex<Vec<String>>>,
) -> impl Fn(&str) -> Option<Arc<dyn ToolPlugin>> {
    let threads = threads.clone();
    move |name| {
        let name = match name {
            "connectors" => "connectors",
            "connector_read" => "connector_read",
            _ => return None,
        };
        Some(Arc::new(Fake {
            name,
            class,
            threads: threads.clone(),
        }) as Arc<dyn ToolPlugin>)
    }
}

#[tokio::test]
async fn a_page_reads_through_connectors_for_its_own_thread_only() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = core_with_model(root.path(), "http://127.0.0.1:1/v1")?;
    let (owner, id) = thread_with_artifact(&core, "test/test-model")?;
    let (other, _) = thread_with_artifact(&core, "test/test-model")?;
    let threads = Arc::new(Mutex::new(Vec::new()));
    let read = |input: Value, thread: String| {
        let threads = threads.clone();
        let core = core.clone();
        async move { run(&core, &thread, &input, lookup(Class::Read, &threads)).await }
    };

    let answer = read(
        json!({"id": id, "tool": "connector_read", "arguments": {"connector": "linear", "tool": "list_issues"}}),
        owner.clone(),
    )
    .await?;
    assert_eq!(
        answer,
        json!({"read": {"connector": "linear", "tool": "list_issues"}})
    );
    assert_eq!(
        read(json!({"id": id, "tool": "connectors"}), owner.clone()).await?,
        json!({"read": {}})
    );
    assert_eq!(*threads.lock(), [owner.clone(), owner.clone()]);

    for (input, thread, why) in [
        (
            json!({"id": id, "tool": "connector_call", "arguments": {}}),
            owner.clone(),
            "not connector_call",
        ),
        (
            json!({"id": id, "tool": "connectors", "arguments": []}),
            owner.clone(),
            "arguments must be an object",
        ),
        (
            json!({"id": id, "tool": "connectors"}),
            other.clone(),
            "belongs to another thread",
        ),
    ] {
        let error = read(input, thread).await.expect_err(why);
        assert!(format!("{error:#}").contains(why), "{why}: {error:#}");
    }

    // A tool that may change something is never a page's, whatever its name.
    let changing = run(
        &core,
        &owner,
        &json!({"id": id, "tool": "connector_read"}),
        lookup(Class::External, &threads),
    )
    .await
    .expect_err("only read tools");
    assert!(format!("{changing:#}").contains("Settings → Connectors"));
    // So is a host without connectors.
    let missing = run(
        &core,
        &owner,
        &json!({"id": id, "tool": "connectors"}),
        |_| None,
    )
    .await
    .expect_err("no connectors here");
    assert!(format!("{missing:#}").contains("not set up on this computer"));
    assert_eq!(threads.lock().len(), 2, "nothing refused ran");

    // An agent reads with its own tools, not as a page.
    let agent = crate::workflow::execute(
        &core,
        &owner,
        "artifact_tool",
        json!({"id": id, "tool": "connectors"}),
        true,
    )
    .await
    .expect_err("agents are refused");
    assert!(!format!("{agent:#}").is_empty());
    core.state.agent.shutdown();
    Ok(())
}
