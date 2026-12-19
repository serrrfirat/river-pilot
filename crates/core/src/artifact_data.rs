//! Shared data for artifacts: collections of JSON records that an artifact's
//! page reads and writes (through the page bridge's `tools/call`), and that
//! agents read and edit with tools. A poll keeps its votes here, a tracker
//! its rows, a triage board its cards: far more than a page's own 64 KiB of
//! `localStorage`, and visible to the agent.
//!
//! Each record has a key within its collection and a revision that counts
//! its writes, so a writer can ask to change it only if no one else did
//! since (`revision`). Records live in `artifact_data` on the host owning
//! the artifact, are never replicated, and go with the artifact when it or
//! its thread is deleted.

use anyhow::{Context, Result, bail, ensure};
use rusqlite::params;
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::store::{Store, rows};

/// Largest record value, in bytes of JSON.
pub const MAX_VALUE: usize = 64 * 1024;
/// Most records one artifact keeps.
pub const MAX_RECORDS: i64 = 25_000;
/// Most bytes of records one artifact keeps.
pub const MAX_BYTES: i64 = 20 * 1024 * 1024;
/// Longest collection name, in bytes.
const MAX_COLLECTION: usize = 64;
/// Longest key, in bytes.
const MAX_KEY: usize = 256;
/// Records one read returns unless it asks for fewer, and most it may ask for.
const PAGE: u32 = 100;
const MAX_PAGE: u32 = 1000;

/// Who writes a record.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Writer {
    /// The artifact's page, for the user using it.
    Page,
    Agent,
}

impl Writer {
    fn name(self) -> &'static str {
        match self {
            Writer::Page => "page",
            Writer::Agent => "agent",
        }
    }
}

#[derive(Deserialize, JsonSchema)]
pub struct ReadData {
    /// The artifact (brief), by its full id.
    pub id: String,
    /// The collection to read; omit for every collection.
    pub collection: Option<String>,
    /// One record's key, to read just that record; needs `collection`.
    pub key: Option<String>,
    /// Only records whose key starts with this.
    pub prefix: Option<String>,
    /// Continue after this cursor, the `next` of the previous read.
    pub after: Option<String>,
    /// Most records to return (default 100, at most 1000).
    pub limit: Option<u32>,
}

#[derive(Deserialize, JsonSchema)]
pub struct WriteData {
    /// The artifact (brief), by its full id.
    pub id: String,
    /// The collection, such as "votes" or "rows": letters, digits, '-', '_' and '.'.
    pub collection: String,
    /// The record's key; omit to add a record under a new key.
    pub key: Option<String>,
    /// The record's new value, any JSON up to 64 KiB; null deletes the record.
    pub value: Value,
    /// Write only if the record is still at this revision (0: only if it does not exist yet).
    pub revision: Option<i64>,
}

fn collection_name(name: &str) -> Result<&str> {
    ensure!(
        !name.is_empty()
            && name.len() <= MAX_COLLECTION
            && name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.')),
        "A collection is named with 1 to 64 letters, digits, '-', '_' or '.'"
    );
    Ok(name)
}

fn record_key(key: &str) -> Result<&str> {
    ensure!(
        !key.is_empty() && key.len() <= MAX_KEY && !key.contains('\n'),
        "A key is 1 to 256 bytes on one line"
    );
    Ok(key)
}

/// Where a read continues: after `collection` and `key`.
fn cursor(after: &str) -> Result<(&str, &str)> {
    after
        .split_once('\n')
        .context("That cursor is not one a read returned")
}

impl Store {
    /// Artifact `id`, whose data `writer` in thread `owner` may read: the
    /// page its own thread's, an agent any this host keeps.
    fn data_document(&self, owner: &str, id: &str, writer: Writer, write: bool) -> Result<Value> {
        if writer == Writer::Agent && !write {
            let document = rows(&self.conn, "SELECT body FROM artifacts WHERE id=?1", [id])?
                .pop()
                .context("No artifact has that id")?;
            self.writable(crate::records::required(&document, "threadId")?)
                .context("That artifact belongs to another host; read its data there")?;
            return Ok(document);
        }
        self.owned("artifacts", owner, &json!({"id": id}))?
            .context("Artifact not found in this thread")
    }

    /// Records of artifact `input.id`, or one record (`key`), for `reader`
    /// in thread `owner`.
    pub fn artifact_data(&self, owner: &str, input: &Value, reader: Writer) -> Result<Value> {
        let read: ReadData = serde_json::from_value(input.clone())?;
        self.data_document(owner, &read.id, reader, false)?;
        if let Some(key) = &read.key {
            let collection = collection_name(
                read.collection
                    .as_deref()
                    .context("Reading one record needs its collection")?,
            )?;
            let record = rows(
                &self.conn,
                "SELECT body FROM artifact_data WHERE id=?1 AND collection=?2 AND key=?3",
                params![read.id, collection, key],
            )?
            .pop();
            return Ok(json!({ "record": record }));
        }
        let limit = read.limit.unwrap_or(PAGE).clamp(1, MAX_PAGE);
        let (after_collection, after_key) = match read.after.as_deref() {
            Some(after) => cursor(after)?,
            None => ("", ""),
        };
        if let Some(collection) = &read.collection {
            collection_name(collection)?;
        }
        // Keys that start with the prefix sort between it and it with U+10FFFF after.
        let prefix = read.prefix.clone().unwrap_or_default();
        let upper = format!("{prefix}\u{10FFFF}");
        let mut records = rows(
            &self.conn,
            "SELECT body FROM artifact_data WHERE id=?1
               AND (?2 IS NULL OR collection=?2)
               AND key >= ?3 AND key < ?4
               AND (collection > ?5 OR (collection = ?5 AND key > ?6))
             ORDER BY collection, key LIMIT ?7",
            params![
                read.id,
                read.collection,
                prefix,
                upper,
                after_collection,
                after_key,
                i64::from(limit) + 1
            ],
        )?;
        let more = records.len() > limit as usize;
        records.truncate(limit as usize);
        let next = more.then(|| records.last()).flatten().map(|last| {
            format!(
                "{}\n{}",
                last["collection"].as_str().unwrap_or_default(),
                last["key"].as_str().unwrap_or_default()
            )
        });
        let mut answer = json!({ "records": records });
        if let Some(next) = next {
            answer["next"] = json!(next);
        }
        if read.collection.is_none() && read.after.is_none() {
            answer["collections"] = json!(rows(
                &self.conn,
                "SELECT json_object('name', collection, 'records', COUNT(*)) FROM artifact_data
                 WHERE id=?1 GROUP BY collection ORDER BY collection",
                [&read.id],
            )?);
        }
        Ok(answer)
    }

    /// Writes or deletes (a null `value`) one record of artifact `input.id`
    /// for `writer` in thread `owner`, within the artifact's limits.
    pub fn write_artifact_data(
        &mut self,
        owner: &str,
        input: &Value,
        writer: Writer,
    ) -> Result<Value> {
        let write: WriteData = serde_json::from_value(input.clone())?;
        self.data_document(owner, &write.id, writer, true)?;
        let collection = collection_name(&write.collection)?;
        let key = match &write.key {
            Some(key) => record_key(key)?.to_owned(),
            None => {
                ensure!(!write.value.is_null(), "Deleting a record needs its key");
                Uuid::new_v4().to_string()
            }
        };
        let current = rows(
            &self.conn,
            "SELECT body FROM artifact_data WHERE id=?1 AND collection=?2 AND key=?3",
            params![write.id, collection, key],
        )?
        .pop();
        let revision = current
            .as_ref()
            .and_then(|record| record["revision"].as_i64())
            .unwrap_or(0);
        if let Some(expected) = write.revision
            && expected != revision
        {
            bail!(
                "That record changed since you read it: it is at revision {revision}, not {expected}; read it again"
            );
        }
        if write.value.is_null() {
            let deleted = self.conn.execute(
                "DELETE FROM artifact_data WHERE id=?1 AND collection=?2 AND key=?3",
                params![write.id, collection, key],
            )?;
            return Ok(json!({ "collection": collection, "key": key, "deleted": deleted > 0 }));
        }
        let value = serde_json::to_string(&write.value)?;
        ensure!(
            value.len() <= MAX_VALUE,
            "A record's value is at most 64 KiB of JSON; this one is {} bytes",
            value.len()
        );
        let record = json!({
            "collection": collection,
            "key": key,
            "value": write.value,
            "revision": revision + 1,
            "at": self.now()?,
            "by": writer.name(),
        });
        let body = record.to_string();
        let (count, bytes): (i64, i64) = self.conn.query_row(
            "SELECT COUNT(*), COALESCE(SUM(length(body)), 0) FROM artifact_data
             WHERE id=?1 AND NOT (collection=?2 AND key=?3)",
            params![write.id, collection, key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        ensure!(
            count < MAX_RECORDS,
            "This artifact keeps at most {MAX_RECORDS} records; delete some first"
        );
        ensure!(
            bytes + body.len() as i64 <= MAX_BYTES,
            "This artifact keeps at most 20 MiB of records; delete some first"
        );
        self.conn.execute(
            "INSERT INTO artifact_data VALUES(?1,?2,?3,?4)
             ON CONFLICT(id,collection,key) DO UPDATE SET body=excluded.body",
            params![write.id, collection, key, body],
        )?;
        Ok(record)
    }
}
