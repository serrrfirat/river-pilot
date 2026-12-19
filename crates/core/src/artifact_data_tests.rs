use std::{path::Path, sync::Arc};

use anyhow::{Context, Result};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    app::{Core, Events, Install, NoopPlatform, State},
    artifact_data::{MAX_VALUE, Writer},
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
        json!({"title":"Lunch poll","summary":"Where we eat","text":"# Lunch poll"}),
    )?;
    Ok(made["id"].as_str().context("an id")?.to_owned())
}

fn keys(read: &Value) -> Vec<String> {
    read["records"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|record| {
            format!(
                "{}/{}",
                record["collection"].as_str().unwrap_or_default(),
                record["key"].as_str().unwrap_or_default()
            )
        })
        .collect()
}

#[test]
fn a_page_keeps_records_with_revisions_and_reads_them_back_in_pages() -> Result<()> {
    let data = tempfile::tempdir()?;
    let mut store = Store::open(data.path())?;
    let owner = thread(&mut store, "Lunch")?;
    let id = brief(&mut store, &owner)?;

    let vote = store.write_artifact_data(
        &owner,
        &json!({"id": id, "collection": "votes", "key": "ana", "value": {"place": "Thai"}}),
        Writer::Page,
    )?;
    assert_eq!(vote["revision"], 1);
    assert_eq!(vote["by"], "page");
    // A write that read revision 1 lands; one that did not is refused.
    let changed = store.write_artifact_data(
        &owner,
        &json!({"id": id, "collection": "votes", "key": "ana", "value": {"place": "Pho"}, "revision": 1}),
        Writer::Page,
    )?;
    assert_eq!(changed["revision"], 2);
    let stale = store.write_artifact_data(
        &owner,
        &json!({"id": id, "collection": "votes", "key": "ana", "value": {"place": "Tacos"}, "revision": 1}),
        Writer::Page,
    );
    assert!(stale.unwrap_err().to_string().contains("revision 2"));
    let taken = store.write_artifact_data(
        &owner,
        &json!({"id": id, "collection": "votes", "key": "ana", "value": 1, "revision": 0}),
        Writer::Page,
    );
    assert!(taken.is_err(), "revision 0 writes only a new record");
    // No key: a new record under a key of its own.
    let added = store.write_artifact_data(
        &owner,
        &json!({"id": id, "collection": "places", "value": "Thai"}),
        Writer::Page,
    )?;
    assert_eq!(added["key"].as_str().map(str::len), Some(36));
    for name in ["bo", "cy", "di"] {
        store.write_artifact_data(
            &owner,
            &json!({"id": id, "collection": "votes", "key": name, "value": {"place": "Thai"}}),
            Writer::Page,
        )?;
    }

    let one = store.artifact_data(
        &owner,
        &json!({"id": id, "collection": "votes", "key": "ana"}),
        Writer::Page,
    )?;
    assert_eq!(one["record"]["value"], json!({"place": "Pho"}));
    let all = store.artifact_data(&owner, &json!({"id": id}), Writer::Page)?;
    assert_eq!(
        all["collections"],
        json!([{"name": "places", "records": 1}, {"name": "votes", "records": 4}])
    );
    assert_eq!(all["records"].as_array().map(Vec::len), Some(5));
    // Pages of two, continued from each answer's `next`.
    let first = store.artifact_data(
        &owner,
        &json!({"id": id, "collection": "votes", "limit": 2}),
        Writer::Page,
    )?;
    assert_eq!(keys(&first), ["votes/ana", "votes/bo"]);
    let second = store.artifact_data(
        &owner,
        &json!({"id": id, "collection": "votes", "limit": 2, "after": first["next"]}),
        Writer::Page,
    )?;
    assert_eq!(keys(&second), ["votes/cy", "votes/di"]);
    assert!(second.get("next").is_none());
    let prefixed = store.artifact_data(
        &owner,
        &json!({"id": id, "collection": "votes", "prefix": "b"}),
        Writer::Page,
    )?;
    assert_eq!(keys(&prefixed), ["votes/bo"]);

    let deleted = store.write_artifact_data(
        &owner,
        &json!({"id": id, "collection": "votes", "key": "di", "value": null}),
        Writer::Page,
    )?;
    assert_eq!(deleted["deleted"], true);

    // Names, sizes and other threads' artifacts are checked.
    for bad in [
        json!({"id": id, "collection": "no spaces", "key": "a", "value": 1}),
        json!({"id": id, "collection": "votes", "key": "", "value": 1}),
        json!({"id": id, "collection": "votes", "key": "big", "value": "x".repeat(MAX_VALUE)}),
    ] {
        assert!(
            store
                .write_artifact_data(&owner, &bad, Writer::Page)
                .is_err(),
            "{bad}"
        );
    }
    let other = thread(&mut store, "Other")?;
    assert!(
        store
            .write_artifact_data(
                &other,
                &json!({"id": id, "collection": "votes", "key": "eve", "value": 1}),
                Writer::Page,
            )
            .is_err()
    );
    assert!(
        store
            .artifact_data(&other, &json!({"id": id}), Writer::Page)
            .is_err()
    );
    // Another thread's agent may read it, not write it.
    assert!(
        store
            .artifact_data(&other, &json!({"id": id}), Writer::Agent)
            .is_ok()
    );
    assert!(
        store
            .write_artifact_data(
                &other,
                &json!({"id": id, "collection": "votes", "key": "eve", "value": 1}),
                Writer::Agent,
            )
            .is_err()
    );

    // The archive carries the records, and deleting the thread takes them.
    let archive = store.manifest(&owner)?;
    assert_eq!(archive["artifactData"].as_array().map(Vec::len), Some(4));
    let elsewhere = tempfile::tempdir()?;
    let mut moved = Store::open(elsewhere.path())?;
    moved.import_thread(&archive, "peer", "Peer")?;
    let kept = moved.artifact_data(
        &owner,
        &json!({"id": id, "collection": "votes"}),
        Writer::Page,
    )?;
    assert_eq!(keys(&kept), ["votes/ana", "votes/bo", "votes/cy"]);
    crate::records::delete_thread_rows(&store.conn, &owner)?;
    let left: i64 = store
        .conn
        .query_row("SELECT COUNT(*) FROM artifact_data", [], |row| row.get(0))?;
    assert_eq!(left, 0);
    Ok(())
}

#[tokio::test]
async fn the_agent_reads_and_edits_a_pages_records_with_tools() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = core(root.path())?;
    let owner = thread(&mut core.state.store.lock(), "Lunch")?;
    let id = brief(&mut core.state.store.lock(), &owner)?;
    execute(
        &core,
        &owner,
        "write_artifact_data",
        json!({"id": id, "collection": "votes", "key": "ana", "value": {"place": "Thai"}}),
        false,
    )
    .await?;
    {
        // The agent calls tools in a turn.
        let store = core.state.store.lock();
        let mut turn = store.thread(&owner)?;
        turn.active_turn = true;
        store.save_thread(&turn)?;
    }
    let read = execute(&core, &owner, "artifact_data", json!({"id": id}), true).await?;
    assert_eq!(keys(&read), ["votes/ana"]);
    let written = execute(
        &core,
        &owner,
        "write_artifact_data",
        json!({"id": id, "collection": "places", "key": "thai", "value": {"name": "Thai Garden"}}),
        true,
    )
    .await?;
    assert_eq!(written["by"], "agent");
    core.state.agent.shutdown();
    Ok(())
}
