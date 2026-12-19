//! The calls that shaped a project, each with its reason: what an agent
//! decided under the user's orders (recorded with `record_decision`) and what
//! the user decided on a Needs-you card. A project's Decisions tab lists them
//! newest first, and an agent (the Chief of Staff) finds one with
//! `find_decisions` when the user asks why something was done.
//!
//! An agent's decision is a `decision` row in the thread's journal, so it is
//! kept, exported and purged with its thread. Its record is never rewritten:
//! undoing one is a later decision that names it in `undoes`. The user's
//! decisions are read from the resolved Needs-you cards they answered or
//! marked done; nothing is copied.

use std::collections::{HashMap, HashSet};

use anyhow::{Context, Result, bail, ensure};
use rusqlite::{OptionalExtension, params};
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::store::{DELETED_IDS, Store, rows};

/// Longest decision title, in characters.
const MAX_TITLE: usize = 200;
/// Longest reason, orders line or undo line, in characters.
const MAX_TEXT: usize = 1_000;
/// Most references one decision rests on, and most threads it is about.
const MAX_REFS: usize = 12;
/// Longest reference, in characters.
const MAX_REF: usize = 500;
/// Decisions an answer lists unless asked for fewer.
const DEFAULT_LIMIT: usize = 50;
/// Most decisions one answer lists.
const MAX_LIMIT: usize = 200;
/// Decisions of each kind read to search among.
const SEARCHED: i64 = 2_000;

#[derive(Deserialize, JsonSchema)]
pub struct RecordDecision {
    /// What was decided, in one short sentence the user would recognize, such as "Kept the fix in core, not in the daemon".
    pub title: String,
    /// Why, in one or two plain sentences: the evidence, constraint or trade-off it turned on.
    pub why: String,
    /// The order, rule or instruction it ran under, in the user's words where you have them, such as "Your orders let agents act for you. Merging into main stays yours." Omit when none applies.
    pub under: Option<String>,
    /// What it rests on: pull request URLs, commit SHAs, file paths or document links.
    #[serde(default)]
    pub refs: Vec<String>,
    /// What undoing it would do, in one sentence, such as "It asks before each command again". Only when this thread can undo it on request; omit otherwise.
    pub undo: Option<String>,
    /// The id of an earlier decision of this thread that this one undoes, when the user asked you to undo it.
    pub undoes: Option<String>,
    /// The threads it is about, by id, when they are not only this one: deciding for a project as its Chief of Staff, name one of the project's threads so the decision shows in that project's Decisions.
    #[serde(default)]
    pub about: Vec<String>,
    /// True when the user made this call in conversation with you and you are keeping it for them; false (the default) when you made it under their orders.
    #[serde(default)]
    pub by_user: bool,
}

#[derive(Deserialize, JsonSchema, Default)]
pub struct FindDecisions {
    /// Only the decisions of these threads, by id. Omit for every thread on this computer.
    pub threads: Option<Vec<String>>,
    /// Only these decisions, by their ids.
    pub ids: Option<Vec<String>>,
    /// Words to look for in what was decided, why, the orders it ran under, its thread and what it rests on. The best matches come first. Omit for the newest.
    pub query: Option<String>,
    /// At most this many (default 50, at most 200).
    pub limit: Option<usize>,
}

/// `text` trimmed, refused when longer than `max` characters.
fn bounded(text: &str, field: &str, max: usize) -> Result<String> {
    let text = text.trim();
    ensure!(
        text.chars().count() <= max,
        "{field} is longer than {max} characters"
    );
    Ok(text.to_owned())
}

/// `text` trimmed and bounded, or `None` when blank.
fn optional(text: Option<&str>, field: &str, max: usize) -> Result<Option<String>> {
    Ok(text
        .map(|text| bounded(text, field, max))
        .transpose()?
        .filter(|text| !text.is_empty()))
}

/// Words that say nothing about which decision is meant.
const STOP_WORDS: &str = "the and for why did does was were are you your our with that this \
    what who how when decide decided decision decisions into from not its has have had about \
    there they them";

/// The words of `query` worth matching, lowercased, each with the forms it
/// may take ("splits" also finds "split").
fn query_words(query: &str) -> Vec<Vec<String>> {
    let mut seen = HashSet::new();
    query
        .to_lowercase()
        .split(|c: char| !(c.is_alphanumeric() || c == '#'))
        .map(|word| word.trim_start_matches('#'))
        .filter(|word| {
            (word.chars().count() >= 3 || word.chars().all(|c| c.is_ascii_digit()))
                && !word.is_empty()
                && !STOP_WORDS.split_whitespace().any(|stop| stop == *word)
        })
        .filter(|word| seen.insert(word.to_string()))
        .map(|word| {
            let mut forms = vec![word.to_owned()];
            for suffix in ["ing", "ed", "es", "s"] {
                if let Some(stem) = word.strip_suffix(suffix)
                    && stem.chars().count() >= 3
                {
                    forms.push(stem.to_owned());
                    break;
                }
            }
            forms
        })
        .collect()
}

/// How many of `words` a decision names.
fn score(decision: &Value, words: &[Vec<String>]) -> usize {
    let mut haystack = String::new();
    for field in ["title", "why", "under", "result", "threadTitle", "undo"] {
        if let Some(text) = decision[field].as_str() {
            haystack.push_str(&text.to_lowercase());
            haystack.push('\n');
        }
    }
    for reference in decision["refs"].as_array().into_iter().flatten() {
        if let Some(text) = reference.as_str() {
            haystack.push_str(&text.to_lowercase());
            haystack.push('\n');
        }
    }
    words
        .iter()
        .filter(|forms| forms.iter().any(|form| haystack.contains(form.as_str())))
        .count()
}

/// The words a resolved card's answer chose: its selected options, or
/// "Done" for an action the user marked done.
fn result_of(need: &Value) -> Option<String> {
    if need["resolution"] == crate::needs_human::USER_COMPLETED {
        return Some("Done".into());
    }
    let answer = &need["answer"];
    if answer["skipped"] == true {
        return None;
    }
    let selected: Vec<&str> = answer["selected"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|label| !label.is_empty())
        .collect();
    if !selected.is_empty() {
        return Some(selected.join(", "));
    }
    answer["text"]
        .as_str()
        .filter(|text| !text.trim().is_empty())
        .map(|_| "Answered".into())
}

impl Store {
    /// Keeps a decision thread `owner` made under the user's orders, or one
    /// the user made in conversation with it, in its journal.
    pub fn record_decision(&mut self, owner: &str, input: &Value) -> Result<Value> {
        self.writable(owner)?;
        self.thread(owner)?;
        let input: RecordDecision =
            serde_json::from_value(input.clone()).context("Invalid record_decision request")?;
        let title = bounded(&input.title, "title", MAX_TITLE)?;
        ensure!(!title.is_empty(), "A decision needs a title");
        let why = bounded(&input.why, "why", MAX_TEXT)?;
        ensure!(!why.is_empty(), "A decision needs its reason (why)");
        let under = optional(input.under.as_deref(), "under", MAX_TEXT)?;
        let undo = optional(input.undo.as_deref(), "undo", MAX_TEXT)?;
        ensure!(
            input.refs.len() <= MAX_REFS,
            "A decision rests on at most {MAX_REFS} references"
        );
        let refs = input
            .refs
            .iter()
            .map(|reference| bounded(reference, "A reference", MAX_REF))
            .filter(|reference| reference.as_ref().map_or(true, |r| !r.is_empty()))
            .collect::<Result<Vec<_>>>()?;
        ensure!(
            input.about.len() <= MAX_REFS,
            "A decision is about at most {MAX_REFS} threads"
        );
        let mut about: Vec<String> = Vec::new();
        for thread in &input.about {
            let thread = thread.trim();
            if thread.is_empty() || thread == owner || about.iter().any(|seen| seen == thread) {
                continue;
            }
            ensure!(
                self.find_thread(thread)?.is_some(),
                "No thread {thread} for the decision to be about"
            );
            about.push(thread.to_owned());
        }
        let undoes = optional(input.undoes.as_deref(), "undoes", 64)?;
        if let Some(earlier) = &undoes {
            let decided_by: Option<String> = self
                .conn
                .query_row(
                    "SELECT thread_id FROM journal WHERE kind='decision' AND json_extract(data,'$.id')=?1",
                    [earlier],
                    |row| row.get(0),
                )
                .optional()?;
            match decided_by {
                None => bail!("No decision {earlier} to undo"),
                Some(thread) if thread != owner => {
                    bail!("Decision {earlier} is another thread's; that thread undoes it")
                }
                Some(_) => {}
            }
        }
        let mut decision = json!({
            "id": Uuid::new_v4().to_string(),
            "threadId": owner,
            "title": title,
            "why": why,
            "refs": refs,
        });
        for (field, value) in [("under", under), ("undo", undo), ("undoes", undoes)] {
            if let Some(value) = value {
                decision[field] = json!(value);
            }
        }
        if !about.is_empty() {
            decision["about"] = json!(about);
        }
        if input.by_user {
            decision["byUser"] = json!(true);
        }
        self.conn.execute(
            "INSERT INTO journal(thread_id,kind,text,data) VALUES(?1,'decision',?2,?3)",
            params![owner, title, decision.to_string()],
        )?;
        decision["at"] = json!(self.conn.query_row(
            "SELECT at FROM journal WHERE id=last_insert_rowid()",
            [],
            |row| row.get::<_, String>(0),
        )?);
        Ok(decision)
    }

    /// The decisions of `input.threads` (every thread when omitted), newest
    /// first, or the best matches for `input.query`: agents' decisions from
    /// the journal and the user's from the Needs-you cards they answered or
    /// marked done. Safe on a read-only connection.
    pub(crate) fn decisions(&self, input: &FindDecisions) -> Result<Value> {
        let limit = input.limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
        let words = input.query.as_deref().map(query_words).unwrap_or_default();
        let threads = input
            .threads
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let ids = input.ids.as_ref().map(serde_json::to_string).transpose()?;
        let read = if words.is_empty() {
            limit as i64
        } else {
            SEARCHED
        };
        let (threads, ids) = (threads.as_deref(), ids.as_deref());
        let mut decisions = self.agent_decisions(threads, ids, read)?;
        decisions.extend(self.user_decisions(threads, ids, read)?);
        decisions.sort_by(|a, b| {
            b["at"]
                .as_str()
                .unwrap_or_default()
                .cmp(a["at"].as_str().unwrap_or_default())
        });
        if !words.is_empty() {
            let mut scored: Vec<(usize, Value)> = decisions
                .into_iter()
                .map(|decision| (score(&decision, &words), decision))
                .filter(|(score, _)| *score > 0)
                .collect();
            // Stable: equal scores stay newest first.
            scored.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
            decisions = scored.into_iter().map(|(_, decision)| decision).collect();
        }
        decisions.truncate(limit);
        Ok(json!({ "decisions": decisions }))
    }

    fn agent_decisions(
        &self,
        threads: Option<&str>,
        ids: Option<&str>,
        read: i64,
    ) -> Result<Vec<Value>> {
        let mut decisions = rows(
            &self.conn,
            &format!(
                "SELECT json_set(j.data,'$.at',j.at,'$.threadId',j.thread_id,
                    '$.threadTitle',coalesce(json_extract(t.body,'$.title'),''))
                 FROM journal j JOIN threads t ON t.id=j.thread_id
                 WHERE j.kind='decision' AND j.thread_id NOT IN {DELETED_IDS}
                   AND (?1 IS NULL OR j.thread_id IN (SELECT value FROM json_each(?1))
                        OR EXISTS (SELECT 1 FROM json_each(j.data,'$.about') AS a
                                   WHERE a.value IN (SELECT value FROM json_each(?1))))
                   AND (?3 IS NULL OR json_extract(j.data,'$.id') IN (SELECT value FROM json_each(?3)))
                 ORDER BY j.id DESC LIMIT ?2"
            ),
            params![threads, read, ids],
        )?;
        // Which decisions a later one undid, wherever that later one is.
        let undone: HashMap<String, Value> = rows(
            &self.conn,
            "SELECT json_object('undoes',json_extract(data,'$.undoes'),'id',json_extract(data,'$.id'),'at',at)
             FROM journal WHERE kind='decision' AND json_extract(data,'$.undoes') IS NOT NULL",
            [],
        )?
        .into_iter()
        .filter_map(|undo| Some((undo["undoes"].as_str()?.to_owned(), undo)))
        .collect();
        for decision in &mut decisions {
            decision["by"] = json!(if decision["byUser"] == true {
                "you"
            } else {
                "agent"
            });
            if let Some(undo) = decision["id"].as_str().and_then(|id| undone.get(id)) {
                decision["undoneAt"] = undo["at"].clone();
                decision["undoneBy"] = undo["id"].clone();
            }
        }
        Ok(decisions)
    }

    fn user_decisions(
        &self,
        threads: Option<&str>,
        ids: Option<&str>,
        read: i64,
    ) -> Result<Vec<Value>> {
        let needs = rows(
            &self.conn,
            &format!(
                "SELECT json_set(d.body,'$.threadTitle',coalesce(json_extract(t.body,'$.title'),''))
                 FROM human_decisions d JOIN threads t ON t.id=d.thread_id
                 WHERE json_extract(d.body,'$.resolved')=1
                   AND json_extract(d.body,'$.resolution') IN ('answered',?3)
                   AND d.thread_id NOT IN {DELETED_IDS}
                   AND (?1 IS NULL OR d.thread_id IN (SELECT value FROM json_each(?1)))
                   AND (?4 IS NULL OR 'need:'||d.id IN (SELECT value FROM json_each(?4)))
                 ORDER BY json_extract(d.body,'$.resolvedAt') DESC LIMIT ?2"
            ),
            params![threads, read, crate::needs_human::USER_COMPLETED, ids],
        )?;
        let mut decisions = Vec::with_capacity(needs.len());
        for mut need in needs {
            self.attach_resolution_answer(&mut need)?;
            let Some(result) = result_of(&need) else {
                continue;
            };
            let question = need["question"]
                .as_str()
                .or_else(|| {
                    need.pointer("/declaration/question")
                        .and_then(Value::as_str)
                })
                .unwrap_or_default();
            let why = need["answer"]["text"]
                .as_str()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .unwrap_or(question);
            let mut decision = json!({
                "id": format!("need:{}", need["id"].as_str().unwrap_or_default()),
                "need": need["id"],
                "by": "you",
                "where": "needs",
                "at": need["resolvedAt"],
                "threadId": need["threadId"],
                "threadTitle": need["threadTitle"],
                "title": need["title"],
                "why": why,
                "result": result,
                "refs": [],
            });
            if let Some(url) = need["url"]
                .as_str()
                .filter(|url| crate::pr::parse_url(url).is_ok())
            {
                decision["refs"] = json!([url]);
            }
            decisions.push(decision);
        }
        Ok(decisions)
    }
}
