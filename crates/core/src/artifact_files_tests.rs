use anyhow::{Context, Result};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::json;
use uuid::Uuid;

use crate::{artifact_files::MAX_FILE, model::Workspace, store::Store};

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

fn brief(store: &mut Store, owner: &str) -> Result<String> {
    let made = store.create_brief(
        owner,
        json!({"title":"Sales chart","summary":"From a CSV","text":"# Sales chart"}),
    )?;
    Ok(made["id"].as_str().context("an id")?.to_owned())
}

#[test]
fn a_page_keeps_the_files_picked_in_it_and_agents_read_their_text() -> Result<()> {
    let data = tempfile::tempdir()?;
    let mut store = Store::open(data.path())?;
    let owner = thread(&mut store, "Charts")?;
    let id = brief(&mut store, &owner)?;
    let csv = "month,sales\nJan,10\nFeb,12\n";

    let saved = store.write_artifact_file(
        &owner,
        &json!({"id": id, "name": "sales.csv", "mimeType": "text/csv", "data": STANDARD.encode(csv)}),
    )?;
    assert_eq!(saved["bytes"], csv.len());
    assert_eq!(saved["sha256"].as_str().map(str::len), Some(64));
    store.write_artifact_file(
        &owner,
        &json!({"id": id, "name": "logo.png", "mimeType": "image/png", "data": STANDARD.encode([0x89, b'P', b'N', b'G'])}),
    )?;

    let listed = store.artifact_files(&owner, &json!({"id": id}))?;
    let names: Vec<_> = listed["files"]
        .as_array()
        .context("files")?
        .iter()
        .map(|file| file["name"].clone())
        .collect();
    assert_eq!(names, [json!("logo.png"), json!("sales.csv")]);
    assert!(
        listed["files"][0].get("data").is_none(),
        "a list carries no bytes"
    );
    let one = store.artifact_files(&owner, &json!({"id": id, "name": "sales.csv"}))?;
    assert_eq!(
        STANDARD.decode(one["data"].as_str().context("data")?)?,
        csv.as_bytes()
    );

    // Agents read text, and only the name and size of anything else, from any thread.
    let other = thread(&mut store, "Reviewer")?;
    let text = store.read_artifact_file(&json!({"id": id, "name": "sales.csv"}))?;
    assert_eq!(text["text"], csv);
    let image = store.read_artifact_file(&json!({"id": id, "name": "logo.png"}))?;
    assert!(image.get("text").is_none());
    assert!(store.artifact_files(&other, &json!({"id": id})).is_err());

    // Names and sizes are checked; null deletes.
    for bad in [
        json!({"id": id, "name": "../escape", "data": ""}),
        json!({"id": id, "name": "big.bin", "data": STANDARD.encode(vec![0u8; MAX_FILE + 1])}),
        json!({"id": id, "name": "bad.bin", "data": "%%%"}),
    ] {
        assert!(
            store.write_artifact_file(&owner, &bad).is_err(),
            "{}",
            bad["name"]
        );
    }
    let deleted =
        store.write_artifact_file(&owner, &json!({"id": id, "name": "logo.png", "data": null}))?;
    assert_eq!(deleted["deleted"], true);

    // The archive carries the files' bytes, and deleting the thread takes them.
    let archive = store.manifest(&owner)?;
    assert_eq!(archive["artifactFiles"].as_array().map(Vec::len), Some(1));
    let elsewhere = tempfile::tempdir()?;
    let mut moved = Store::open(elsewhere.path())?;
    moved.import_thread(&archive, "peer", "Peer")?;
    let kept = moved.artifact_files(&owner, &json!({"id": id, "name": "sales.csv"}))?;
    assert_eq!(
        STANDARD.decode(kept["data"].as_str().context("data")?)?,
        csv.as_bytes()
    );
    crate::records::delete_thread_rows(&store.conn, &owner)?;
    let left: i64 = store
        .conn
        .query_row("SELECT COUNT(*) FROM artifact_files", [], |row| row.get(0))?;
    assert_eq!(left, 0);
    Ok(())
}
