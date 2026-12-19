use std::{path::Path, sync::Arc};

use anyhow::{Context, Result};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    app::{Core, Events, Install, NoopPlatform, State},
    artifact_comments::Author,
    config::Config,
    model::Workspace,
    store::Store,
    workflow::execute,
};

fn thread(store: &mut Store, title: &str) -> Result<String> {
    let id = Uuid::new_v4().to_string();
    store.create(
        &id,
        title,
        Workspace {
            cwd: "/workspace".into(),
            repository: None,
            branch: None,
            head: None,
            dirty: false,
            observed_at: String::new(),
            remote: None,
        },
    )?;
    Ok(id)
}

struct Quiet;

impl Events for Quiet {
    fn emit(&self, _: &str, _: Value) -> Result<()> {
        Ok(())
    }
}

fn core(root: &Path) -> Result<Core> {
    let state = Arc::new(State::new(
        Install {
            root: root.to_path_buf(),
            resource_dir: root.to_path_buf(),
            system_config_dir: root.to_path_buf(),
            version: "test".into(),
        },
        Store::open(root)?,
        Config::default(),
        None,
    )?);
    Ok(Core::new(state, Arc::new(Quiet), Arc::new(NoopPlatform)))
}

fn brief(store: &mut Store, owner: &str) -> Result<String> {
    let made = store.create_brief(
        owner,
        json!({"title":"Deploys","summary":"This week","text":"# Deploys\n\nCheckout failed 9 times."}),
    )?;
    Ok(made["id"].as_str().context("an id")?.to_owned())
}

#[test]
fn comments_quote_a_passage_take_replies_and_resolve_without_a_new_revision() -> Result<()> {
    let data = tempfile::tempdir()?;
    let mut store = Store::open(data.path())?;
    let owner = thread(&mut store, "Writer")?;
    let id = brief(&mut store, &owner)?;

    let long_prefix = format!("{}é before", "x".repeat(400));
    let comment = store.comment_artifact(
        &owner,
        &json!({"id": id, "text": "  Is this the weekly number?  ", "anchor": {"exact": "9 times", "prefix": long_prefix, "suffix": "."}}),
        Author::User,
    )?;
    let first = comment["id"].as_str().context("an id")?.to_owned();
    assert_eq!(comment["text"], "Is this the weekly number?");
    assert_eq!(comment["author"], "user");
    assert_eq!(comment["revision"], 1);
    assert_eq!(comment["resolved"], false);
    assert_eq!(comment["anchor"]["exact"], "9 times");
    let prefix = comment["anchor"]["prefix"].as_str().context("a prefix")?;
    assert!(
        prefix.len() <= 256 && prefix.ends_with("é before"),
        "the context nearest the passage is kept: {prefix}"
    );
    store.comment_artifact(
        &owner,
        &json!({"id": id, "text": "Make the page darker."}),
        Author::User,
    )?;

    let reply = store.comment_artifact(
        &owner,
        &json!({"id": id, "reply_to": first, "text": "Yes, the last 7 days."}),
        Author::Agent,
    )?;
    assert_eq!(reply["author"], "agent");
    assert_eq!(reply["replyTo"], first.as_str());
    assert!(
        reply.get("resolved").is_none(),
        "a reply is not resolved on its own"
    );
    // A reply to a reply joins the conversation it is in.
    let nested = store.comment_artifact(
        &owner,
        &json!({"id": id, "reply_to": reply["id"], "text": "Thanks"}),
        Author::User,
    )?;
    assert_eq!(nested["replyTo"], first.as_str());

    // Resolving through a reply resolves the comment it answers.
    let resolved = store.resolve_artifact_comment(
        &owner,
        &json!({"id": id, "comment": reply["id"]}),
        Author::Agent,
    )?;
    assert_eq!(resolved["id"], first.as_str());
    assert_eq!(resolved["resolved"], true);
    assert_eq!(resolved["resolvedBy"], "agent");
    let reopened = store.resolve_artifact_comment(
        &owner,
        &json!({"id": id, "comment": first, "resolved": false}),
        Author::User,
    )?;
    assert_eq!(reopened["resolved"], false);
    assert!(reopened.get("resolvedAt").is_none());

    let sent = store.sent_artifact_comments(&owner, &json!({"id": id, "comments": [first]}))?;
    let at = sent[0]["sentAt"].clone();
    assert!(at.is_string());
    let again = store.sent_artifact_comments(&owner, &json!({"id": id, "comments": [first]}))?;
    assert_eq!(again[0]["sentAt"], at, "the first send is the one kept");

    let all = store.artifact_comments(&owner, &id, Author::User)?;
    assert_eq!(all.len(), 4);
    assert!(
        all.iter()
            .all(|comment| comment["threadId"] == owner.as_str())
    );
    assert_eq!(all[0]["id"], first.as_str(), "oldest first");
    assert_eq!(
        store.plan(&id)?["revision"],
        1,
        "comments never bump the document"
    );

    let other = thread(&mut store, "Other")?;
    assert!(
        store
            .artifact_comments(&other, &id, Author::User)
            .unwrap_err()
            .to_string()
            .contains("another thread")
    );

    assert!(
        store
            .delete_artifact_comment(&owner, &json!({"id": id, "comment": reply["id"]}))
            .unwrap_err()
            .to_string()
            .contains("user's own")
    );
    let deleted = store.delete_artifact_comment(&owner, &json!({"id": id, "comment": first}))?;
    assert_eq!(deleted["deleted"], 3, "a comment goes with its replies");
    assert_eq!(store.artifact_comments(&owner, &id, Author::User)?.len(), 1);

    // A deleted thread takes its documents' comments with it.
    crate::records::delete_thread_rows(&store.conn, &owner)?;
    let left: i64 = store
        .conn
        .query_row("SELECT count(*) FROM artifact_comments", [], |row| {
            row.get(0)
        })?;
    assert_eq!(left, 0);
    Ok(())
}

#[tokio::test]
async fn the_agent_reads_replies_and_resolves_but_never_deletes() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = core(root.path())?;
    let owner = thread(&mut core.state.store.lock(), "Writer")?;
    let id = brief(&mut core.state.store.lock(), &owner)?;
    let comment = execute(
        &core,
        &owner,
        "comment_artifact",
        json!({"id": id, "text": "Shorter title", "anchor": {"exact": "Deploys"}}),
        false,
    )
    .await?;
    assert_eq!(comment["author"], "user");
    {
        // The agent calls tools in a turn.
        let store = core.state.store.lock();
        let mut turn = store.thread(&owner)?;
        turn.active_turn = true;
        store.save_thread(&turn)?;
    }

    let read = execute(&core, &owner, "artifact_comments", json!({"id": id}), true).await?;
    assert_eq!(read.as_array().map(Vec::len), Some(1));
    let reply = execute(
        &core,
        &owner,
        "comment_artifact",
        json!({"id": id, "reply_to": comment["id"], "text": "Renamed it."}),
        true,
    )
    .await?;
    assert_eq!(reply["author"], "agent");
    let resolved = execute(
        &core,
        &owner,
        "resolve_artifact_comment",
        json!({"id": id, "comment": comment["id"]}),
        true,
    )
    .await?;
    assert_eq!(resolved["resolvedBy"], "agent");
    for operation in ["delete_artifact_comment", "sent_artifact_comments"] {
        let refused = execute(
            &core,
            &owner,
            operation,
            json!({"id": id, "comment": comment["id"], "comments": [comment["id"]]}),
            true,
        )
        .await;
        assert!(refused.is_err(), "{operation} is the user's");
    }
    core.state.agent.shutdown();
    Ok(())
}

#[test]
fn an_agent_reviews_another_threads_document_quoting_only_what_it_says() -> Result<()> {
    let data = tempfile::tempdir()?;
    let mut store = Store::open(data.path())?;
    let owner = thread(&mut store, "Writer")?;
    let reviewer = thread(&mut store, "Reviewer")?;
    let id = brief(&mut store, &owner)?;
    let page = store.create_brief(
        &owner,
        json!({"title":"Page","summary":"A page","text":"<!DOCTYPE html><html><body><p>Fails &amp; recovers in <b>9 minutes</b></p></body></html>"}),
    )?;

    let refused = store
        .comment_artifact(
            &reviewer,
            &json!({"id": id, "text": "Source?", "quote": "12 times"}),
            Author::Agent,
        )
        .unwrap_err();
    assert!(
        refused.to_string().contains("not in the document"),
        "{refused}"
    );

    let review = store.comment_artifact(
        &reviewer,
        &json!({"id": id, "text": "Source for this?", "quote": "Checkout failed  9\ntimes"}),
        Author::Agent,
    )?;
    assert_eq!(review["author"], "agent");
    assert_eq!(
        review["threadId"],
        owner.as_str(),
        "comments belong to the document's thread"
    );
    assert_eq!(review["byThread"], reviewer.as_str());
    assert_eq!(review["anchor"]["exact"], "Checkout failed  9\ntimes");
    let general = store.comment_artifact(
        &reviewer,
        &json!({"id": page["id"], "text": "Reads well", "quote": "Fails & recovers in 9 minutes"}),
        Author::Agent,
    )?;
    assert_eq!(
        general["anchor"]["exact"], "Fails & recovers in 9 minutes",
        "a page is read without its markup"
    );

    // The reviewer reads them from its own thread; the user only through the owner's.
    assert_eq!(
        store
            .artifact_comments(&reviewer, &id, Author::Agent)?
            .len(),
        1
    );
    assert!(
        store
            .artifact_comments(&reviewer, &id, Author::User)
            .is_err()
    );
    // Resolving stays the owner's.
    assert!(
        store
            .resolve_artifact_comment(
                &reviewer,
                &json!({"id": id, "comment": review["id"]}),
                Author::Agent
            )
            .is_err()
    );
    Ok(())
}
