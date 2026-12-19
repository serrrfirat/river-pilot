//! Comments on a thread's plans and artifacts: the user's notes on the
//! whole document or on a passage of it, and the agent's replies. A comment
//! quotes its passage the way a W3C Web Annotation `TextQuoteSelector` does
//! (`exact` with a little `prefix` and `suffix`), so it finds its place again
//! after the document changes, or says that it no longer can.
//!
//! The user comments on their threads' documents; an agent comments on any
//! document this host keeps, as a reviewer would, and replies and resolves.
//! Comments live in `artifact_comments` on the host owning the document and
//! are read through it; they never bump the document's revision.

use anyhow::{Context, Result, bail};
use rusqlite::params;
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    records::required,
    store::{Store, rows},
};

/// Longest comment, in bytes.
const MAX_TEXT: usize = 8 * 1024;
/// Longest quoted passage, in bytes.
const MAX_EXACT: usize = 4 * 1024;
/// Longest context kept on each side of a quoted passage, in bytes.
const MAX_CONTEXT: usize = 256;
/// Most comments one document keeps.
const MAX_COMMENTS: i64 = 500;

/// Who wrote a comment.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Author {
    User,
    Agent,
}

impl Author {
    fn name(self) -> &'static str {
        match self {
            Author::User => "user",
            Author::Agent => "agent",
        }
    }
}

#[derive(Deserialize, JsonSchema)]
pub struct ReadComments {
    /// The plan or artifact (brief), by its full id.
    pub id: String,
}

#[derive(Deserialize, JsonSchema)]
pub struct AddComment {
    /// The plan or artifact (brief), by its full id.
    pub id: String,
    /// The comment, in plain words.
    pub text: String,
    /// The passage the comment is on, copied exactly from the document's visible text; omit to comment on the whole document.
    pub quote: Option<String>,
    /// The comment this one answers; omit to start a conversation.
    pub reply_to: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
pub struct ResolveComment {
    /// The plan or artifact this thread owns.
    pub id: String,
    /// The comment to resolve.
    pub comment: String,
    /// False reopens a resolved comment.
    #[serde(default = "resolved_default")]
    pub resolved: bool,
}

fn resolved_default() -> bool {
    true
}

/// The quoted passage of a new comment, checked and trimmed to size.
fn anchor_of(input: &Value) -> Result<Option<Value>> {
    let quoted;
    let anchor = match (input.get("anchor"), input.get("quote")) {
        (Some(anchor), _) if !anchor.is_null() => anchor,
        (_, Some(Value::String(quote))) if !quote.trim().is_empty() => {
            quoted = json!({"exact": quote.trim()});
            &quoted
        }
        _ => return Ok(None),
    };
    let exact = anchor["exact"]
        .as_str()
        .filter(|exact| !exact.trim().is_empty())
        .context("A quoted passage needs its text")?;
    if exact.len() > MAX_EXACT {
        bail!("Quote at most {MAX_EXACT} bytes of the document in one comment");
    }
    let side = |key: &str, keep_end: bool| -> Value {
        let Some(text) = anchor[key].as_str().filter(|text| !text.is_empty()) else {
            return Value::Null;
        };
        if text.len() <= MAX_CONTEXT {
            return json!(text);
        }
        // The context nearest the passage is the part worth keeping.
        let mut at = if keep_end {
            text.len() - MAX_CONTEXT
        } else {
            MAX_CONTEXT
        };
        while !text.is_char_boundary(at) {
            at = if keep_end { at + 1 } else { at - 1 };
        }
        json!(if keep_end { &text[at..] } else { &text[..at] })
    };
    let mut kept = json!({"exact": exact});
    for (key, keep_end) in [("prefix", true), ("suffix", false)] {
        let value = side(key, keep_end);
        if !value.is_null() {
            kept[key] = value;
        }
    }
    Ok(Some(kept))
}

/// `text` without white space or markup, as a reader sees a page's words.
fn readable(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_tag = false;
    for character in text.chars() {
        match character {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if in_tag || character.is_whitespace() => {}
            _ => out.push(character),
        }
    }
    for (entity, character) in [
        ("&nbsp;", ""),
        ("&lt;", "<"),
        ("&gt;", ">"),
        ("&quot;", "\""),
        ("&#39;", "'"),
        ("&amp;", "&"),
    ] {
        out = out.replace(entity, character);
    }
    out
}

/// Whether `quote` is among the words of `document`, its Markdown or its page.
fn quotes(document: &Value, quote: &str) -> bool {
    let wanted: String = quote.chars().filter(|c| !c.is_whitespace()).collect();
    let markdown = readable(document["text"].as_str().unwrap_or_default());
    let page = readable(document["html"].as_str().unwrap_or_default());
    markdown.contains(&wanted) || page.contains(&wanted)
}

impl Store {
    /// Document `id`, which an agent may comment on from any thread of this
    /// host: only the host owning the document keeps its comments.
    fn any_document(&self, id: &str) -> Result<Value> {
        let document = rows(&self.conn, "SELECT body FROM artifacts WHERE id=?1", [id])?
            .pop()
            .context("No plan or artifact has that id")?;
        self.writable(required(&document, "threadId")?)
            .context("That document belongs to another host; comment there")?;
        Ok(document)
    }

    /// The document `id` of thread `owner`, which comments are on.
    fn commented(&self, owner: &str, id: &str) -> Result<Value> {
        self.owned("artifacts", owner, &json!({"id": id}))?
            .context("Document not found in this thread")
    }

    fn comment(&self, id: &str, comment: &str) -> Result<Value> {
        rows(
            &self.conn,
            "SELECT body FROM artifact_comments WHERE id=?1 AND comment=?2",
            params![id, comment],
        )?
        .pop()
        .context("That comment is not on this document")
    }

    fn write_comment(&mut self, comment: &Value) -> Result<()> {
        self.conn.execute(
            "INSERT INTO artifact_comments VALUES(?1,?2,?3) ON CONFLICT(id,comment) DO UPDATE SET body=excluded.body",
            params![
                required(comment, "artifactId")?,
                required(comment, "id")?,
                comment.to_string()
            ],
        )?;
        Ok(())
    }

    /// Every comment on document `id` of thread `owner` (any thread, for
    /// `reader` the agent), replies included, oldest first.
    pub fn artifact_comments(&self, owner: &str, id: &str, reader: Author) -> Result<Vec<Value>> {
        if reader == Author::Agent {
            self.any_document(id)?;
        } else {
            self.commented(owner, id)?;
        }
        rows(
            &self.conn,
            "SELECT body FROM artifact_comments WHERE id=?1 ORDER BY rowid",
            [id],
        )
    }

    /// Adds a comment by `author`, writing in thread `owner`, to document
    /// `input.id`: on a passage it quotes (`anchor`, or an agent's `quote`),
    /// on the whole document, or in reply to another (`reply_to`). The user
    /// comments on `owner`'s documents; an agent on any this host keeps.
    pub fn comment_artifact(
        &mut self,
        owner: &str,
        input: &Value,
        author: Author,
    ) -> Result<Value> {
        self.writable(owner)?;
        let id = required(input, "id")?;
        let document = match author {
            Author::User => self.commented(owner, id)?,
            Author::Agent => self.any_document(id)?,
        };
        let text = required(input, "text")?.trim();
        if text.is_empty() {
            bail!("Write the comment first");
        }
        if text.len() > MAX_TEXT {
            bail!("A comment holds at most {MAX_TEXT} bytes");
        }
        let count: i64 = self.conn.query_row(
            "SELECT count(*) FROM artifact_comments WHERE id=?1",
            [id],
            |row| row.get(0),
        )?;
        if count >= MAX_COMMENTS {
            bail!("This document already has {MAX_COMMENTS} comments; delete some first");
        }
        let reply_to = input["reply_to"].as_str().filter(|reply| !reply.is_empty());
        let mut comment = json!({
            "id": Uuid::new_v4().to_string(),
            "artifactId": id,
            "threadId": required(&document, "threadId")?,
            "revision": document["revision"],
            "author": author.name(),
            "text": text,
            "at": self.now()?,
        });
        if let Some(parent) = reply_to {
            let parent = self.comment(id, parent)?;
            // Replies answer the comment that starts a conversation, never another reply.
            let root = parent["replyTo"]
                .as_str()
                .unwrap_or(required(&parent, "id")?);
            comment["replyTo"] = json!(root);
        } else {
            comment["resolved"] = json!(false);
            if let Some(anchor) = anchor_of(input)? {
                // The user selected the passage; an agent copied it, so it is checked.
                if author == Author::Agent && !quotes(&document, required(&anchor, "exact")?) {
                    bail!(
                        "That passage is not in the document; quote its visible text exactly, or omit quote"
                    );
                }
                comment["anchor"] = anchor;
            }
        }
        if author == Author::Agent {
            comment["byThread"] = json!(owner);
        }
        self.write_comment(&comment)?;
        Ok(comment)
    }

    /// Resolves, or with `resolved: false` reopens, a comment and its replies.
    pub fn resolve_artifact_comment(
        &mut self,
        owner: &str,
        input: &Value,
        by: Author,
    ) -> Result<Value> {
        self.writable(owner)?;
        let id = required(input, "id")?;
        self.commented(owner, id)?;
        let mut comment = self.comment(id, required(input, "comment")?)?;
        if let Some(root) = comment["replyTo"].as_str() {
            comment = self.comment(id, root)?;
        }
        let resolved = input["resolved"].as_bool().unwrap_or(true);
        if comment["resolved"].as_bool() == Some(resolved) {
            return Ok(comment);
        }
        comment["resolved"] = json!(resolved);
        if resolved {
            comment["resolvedAt"] = json!(self.now()?);
            comment["resolvedBy"] = json!(by.name());
        } else if let Some(fields) = comment.as_object_mut() {
            fields.remove("resolvedAt");
            fields.remove("resolvedBy");
        }
        self.write_comment(&comment)?;
        Ok(comment)
    }

    /// Deletes one of the user's comments, with its replies when it starts a conversation.
    pub fn delete_artifact_comment(&mut self, owner: &str, input: &Value) -> Result<Value> {
        self.writable(owner)?;
        let id = required(input, "id")?;
        self.commented(owner, id)?;
        let comment = self.comment(id, required(input, "comment")?)?;
        if comment["author"] != "user" {
            bail!("Only the user's own comments can be deleted");
        }
        let target = required(&comment, "id")?;
        let deleted = self.conn.execute(
            "DELETE FROM artifact_comments WHERE id=?1 AND (comment=?2 OR json_extract(body,'$.replyTo')=?2)",
            params![id, target],
        )?;
        Ok(json!({"deleted": deleted}))
    }

    /// Marks comments as sent to the thread's agent in a message, at the time it was sent.
    pub fn sent_artifact_comments(&mut self, owner: &str, input: &Value) -> Result<Value> {
        self.writable(owner)?;
        let id = required(input, "id")?;
        self.commented(owner, id)?;
        let at = self.now()?;
        let mut sent = Vec::new();
        for comment in input["comments"]
            .as_array()
            .context("Name the comments sent")?
        {
            let mut comment =
                self.comment(id, comment.as_str().context("A comment id is text")?)?;
            if comment.get("sentAt").is_none() {
                comment["sentAt"] = json!(at);
                self.write_comment(&comment)?;
            }
            sent.push(comment);
        }
        Ok(json!(sent))
    }
}
