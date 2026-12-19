//! Files an artifact keeps: what the user picks in its page (a spreadsheet
//! to chart, a photo to annotate), stored with the artifact so the page shows
//! it again and agents can read it. The page writes and reads them through
//! the page bridge's `tools/call`; agents read them with a tool.
//!
//! Files live in `artifact_files` on the host owning the artifact, bytes and
//! all, are never replicated, and go with the artifact when it or its thread
//! is deleted.

use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{OptionalExtension, params};
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::store::{Store, rows};

/// Largest file, in bytes.
pub const MAX_FILE: usize = 10 * 1024 * 1024;
/// Most bytes of files one artifact keeps.
pub const MAX_TOTAL: i64 = 50 * 1024 * 1024;
/// Most files one artifact keeps.
const MAX_FILES: i64 = 200;
/// Longest file name, in bytes.
const MAX_NAME: usize = 200;
/// Largest text an agent reads at once, in bytes.
const MAX_AGENT_TEXT: usize = 256 * 1024;

#[derive(Deserialize, JsonSchema)]
pub struct ReadArtifactFile {
    /// The artifact (brief), by its full id.
    pub id: String,
    /// The file to read; omit to list every file the artifact keeps.
    pub name: Option<String>,
}

#[derive(Deserialize)]
struct WriteFile {
    id: String,
    name: String,
    #[serde(rename = "mimeType")]
    mime_type: Option<String>,
    /// The file's bytes as base64; null deletes the file.
    data: Option<String>,
}

fn file_name(name: &str) -> Result<&str> {
    ensure!(
        !name.trim().is_empty()
            && name.len() <= MAX_NAME
            && !name.contains(['/', '\\'])
            && !name.chars().any(char::is_control),
        "A file name is 1 to 200 bytes with no '/', '\\' or control characters"
    );
    Ok(name)
}

/// Whether a file of type `mime` reads as text.
fn textual(mime: &str) -> bool {
    let mime = mime.split(';').next().unwrap_or_default().trim();
    mime.starts_with("text/")
        || matches!(
            mime,
            "application/json" | "application/xml" | "image/svg+xml" | "application/csv"
        )
}

impl Store {
    /// Artifact `id` of thread `owner`, whose files its page keeps.
    fn filed(&self, owner: &str, id: &str) -> Result<Value> {
        self.owned("artifacts", owner, &json!({"id": id}))?
            .context("Artifact not found in this thread")
    }

    /// The files artifact `id` keeps, without their bytes, by name.
    fn file_list(&self, id: &str) -> Result<Vec<Value>> {
        rows(
            &self.conn,
            "SELECT body FROM artifact_files WHERE id=?1 ORDER BY name",
            [id],
        )
    }

    fn file(&self, id: &str, name: &str) -> Result<(Value, Vec<u8>)> {
        self.conn
            .query_row(
                "SELECT body, data FROM artifact_files WHERE id=?1 AND name=?2",
                params![id, name],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, Vec<u8>>(1)?)),
            )
            .optional()?
            .map(|(body, data)| Ok((serde_json::from_str(&body)?, data)))
            .context("The artifact keeps no file by that name")?
    }

    /// For the page of artifact `input.id` in thread `owner`: every file
    /// (`list`), or one with its bytes as base64 (`name`).
    pub fn artifact_files(&self, owner: &str, input: &Value) -> Result<Value> {
        let id = crate::records::required(input, "id")?;
        self.filed(owner, id)?;
        match input["name"].as_str() {
            Some(name) => {
                let (mut file, data) = self.file(id, name)?;
                file["data"] = json!(STANDARD.encode(data));
                Ok(file)
            }
            None => Ok(json!({ "files": self.file_list(id)? })),
        }
    }

    /// Stores, replaces or deletes (`data` null) a file the page of artifact
    /// `input.id` in thread `owner` keeps, within the artifact's limits.
    pub fn write_artifact_file(&mut self, owner: &str, input: &Value) -> Result<Value> {
        let write: WriteFile = serde_json::from_value(input.clone())?;
        self.filed(owner, &write.id)?;
        let name = file_name(&write.name)?;
        let Some(data) = write.data else {
            let deleted = self.conn.execute(
                "DELETE FROM artifact_files WHERE id=?1 AND name=?2",
                params![write.id, name],
            )?;
            return Ok(json!({ "name": name, "deleted": deleted > 0 }));
        };
        let bytes = STANDARD
            .decode(data.as_bytes())
            .context("The file's data is not base64")?;
        ensure!(
            bytes.len() <= MAX_FILE,
            "A file is at most 10 MiB; this one is {} bytes",
            bytes.len()
        );
        let (count, total): (i64, i64) = self.conn.query_row(
            "SELECT COUNT(*), COALESCE(SUM(length(data)), 0) FROM artifact_files WHERE id=?1 AND name<>?2",
            params![write.id, name],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        ensure!(
            count < MAX_FILES,
            "An artifact keeps at most {MAX_FILES} files; delete some first"
        );
        ensure!(
            total + bytes.len() as i64 <= MAX_TOTAL,
            "An artifact keeps at most 50 MiB of files; delete some first"
        );
        let file = json!({
            "name": name,
            "mimeType": write.mime_type.as_deref().unwrap_or("application/octet-stream"),
            "bytes": bytes.len(),
            "sha256": hex::encode(Sha256::digest(&bytes)),
            "at": self.now()?,
        });
        self.conn.execute(
            "INSERT INTO artifact_files VALUES(?1,?2,?3,?4)
             ON CONFLICT(id,name) DO UPDATE SET body=excluded.body, data=excluded.data",
            params![write.id, name, file.to_string(), bytes],
        )?;
        Ok(file)
    }

    /// For an agent in thread `owner`: the files of any artifact this host
    /// keeps (`input.id`), or one file's text when it is text.
    pub fn read_artifact_file(&self, input: &Value) -> Result<Value> {
        let read: ReadArtifactFile = serde_json::from_value(input.clone())?;
        let document = rows(
            &self.conn,
            "SELECT body FROM artifacts WHERE id=?1",
            [&read.id],
        )?
        .pop()
        .context("No artifact has that id")?;
        self.writable(crate::records::required(&document, "threadId")?)
            .context("That artifact belongs to another host; read its files there")?;
        let Some(name) = read.name else {
            return Ok(json!({ "files": self.file_list(&read.id)? }));
        };
        let (mut file, data) = self.file(&read.id, &name)?;
        let mime = file["mimeType"].as_str().unwrap_or_default().to_owned();
        if !textual(&mime) {
            file["note"] = json!("Not a text file: only its name, type and size are shown");
            return Ok(file);
        }
        let text = String::from_utf8_lossy(&data);
        let mut end = text.len().min(MAX_AGENT_TEXT);
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        file["text"] = json!(&text[..end]);
        if end < text.len() {
            file["truncated"] = json!(true);
        }
        Ok(file)
    }
}

/// The files of thread `thread`'s artifacts, for its archive: each with its
/// artifact and its bytes as base64.
pub(crate) fn archived_files(conn: &rusqlite::Connection, thread: &str) -> Result<Vec<Value>> {
    let mut query = conn.prepare(
        "SELECT id, body, data FROM artifact_files
         WHERE id IN (SELECT id FROM artifacts WHERE thread_id=?1) ORDER BY id, name",
    )?;
    query
        .query_map([thread], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Vec<u8>>(2)?,
            ))
        })?
        .map(|row| {
            let (id, body, data) = row?;
            Ok(json!({
                "artifactId": id,
                "file": serde_json::from_str::<Value>(&body)?,
                "data": STANDARD.encode(data),
            }))
        })
        .collect()
}

/// Puts back one file of an archive (`archived_files`).
pub(crate) fn restore_file(conn: &rusqlite::Connection, value: &Value) -> Result<()> {
    let file = &value["file"];
    let data = STANDARD
        .decode(crate::records::required(value, "data")?)
        .context("Archive file data is not base64")?;
    conn.execute(
        "INSERT INTO artifact_files VALUES(?1,?2,?3,?4)",
        params![
            crate::records::required(value, "artifactId")?,
            file_name(crate::records::required(file, "name")?)?,
            file.to_string(),
            data
        ],
    )?;
    Ok(())
}
