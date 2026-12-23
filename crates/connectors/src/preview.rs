//! What a link in a chat leads to, in a few facts, for the card the window
//! shows when the pointer rests on it: a Basecamp card, a Linear issue or a
//! Notion page read through the connector the user signed in to, a GitHub
//! issue, pull request, commit or repository read with their `gh`, and any
//! other page by the title and description it gives itself (`page.rs`).
//!
//! It only reads: a connector's tool is used only when its server marks it
//! read-only. A link that cannot be read says so with `state`, never with an
//! error, and the window then shows where it goes.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use reqwest::Url;
use river_pilot_core::app::Core;
use river_pilot_core::credentials::Operation;
use river_pilot_harness::Class;
use serde::Serialize;
use serde_json::{Value, json};

use crate::catalog;
use crate::mcp;
use crate::page;
use crate::registry::{Linked, NeedsSignIn, Registry, ToolInfo};

/// How long a card waits for a connector or GitHub.
const WAIT: Duration = Duration::from_secs(20);

/// Longest text of what a link leads to that the window gets, in characters:
/// the card shows only its first sentences.
const MAX_BODY: usize = 4_000;

/// The same for a Markdown file, whose card can be scrolled.
const MAX_DOCUMENT: usize = 12_000;

/// Whether there is something to show.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Ready,
    /// Nothing could be read: the card shows only where the link goes.
    None,
    /// A web page, which is read only when the pointer rests on its link.
    Later,
    /// A work tool River Pilot has a connector for, which is not set up.
    Connect,
    /// Its connector needs the user to sign in.
    SignIn,
}

/// What a link leads to. A field it has nothing for stays out.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub state: State,
    /// Where it was read, such as "Basecamp".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// The source's logo, one SVG path on a 24×24 grid.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<&'static str>,
    /// What it is, such as "Card".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Its short name, such as "ENG-12".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Where it stands, such as "In review".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// The project, team or repository it is in.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub place: Option<String>,
    /// Who it is assigned to.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub people: Vec<String>,
    /// Who made it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub due: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comments: Option<u64>,
    /// How many cards a column or board holds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cards: Option<u64>,
    /// Its own text: Markdown, or plain paragraphs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    /// `body` is a Markdown file, to be read as one.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub document: bool,
}

impl Preview {
    pub fn of(state: State) -> Self {
        Self {
            state,
            source: None,
            icon: None,
            kind: None,
            label: None,
            title: None,
            status: None,
            place: None,
            people: Vec::new(),
            by: None,
            due: None,
            updated_at: None,
            comments: None,
            cards: None,
            body: None,
            document: false,
        }
    }

    fn from(mut self, source: &str, icon: Option<&'static str>) -> Self {
        self.source = Some(source.to_owned());
        self.icon = icon;
        self
    }
}

/// What the link `params.url` leads to. With `params.ahead`, nothing has been
/// pointed at yet, so a web page is left alone.
pub async fn link_preview(core: &Core, params: &Value) -> Result<Value> {
    let url = params["url"].as_str().context("Name a link")?;
    let url = Url::parse(url).context("Not a web address")?;
    ensure!(
        matches!(url.scheme(), "http" | "https") && url.host_str().is_some(),
        "Not a web address"
    );
    let ahead = params["ahead"] == true;
    let preview = match read(core, &url, ahead).await {
        Ok(preview) => preview,
        Err(error) => {
            tracing::debug!(
                host = url.host_str().unwrap_or_default(),
                error = %format!("{error:#}"),
                "no preview for a link"
            );
            Preview::of(State::None)
        }
    };
    Ok(serde_json::to_value(preview)?)
}

async fn read(core: &Core, url: &Url, ahead: bool) -> Result<Preview> {
    if let Some(wanted) = github(url) {
        let read = tokio::time::timeout(WAIT, read_github(core, &wanted));
        let icon = catalog::preset("github").map(|preset| preset.icon);
        return Ok(read
            .await
            .context("GitHub did not answer in time")??
            .from("GitHub", icon));
    }
    let registry = Registry::of(core);
    let host = url.host_str().unwrap_or_default();
    if let Some(linked) = registry.linked(host) {
        let icon = linked
            .preset
            .as_deref()
            .and_then(catalog::preset)
            .map(|preset| preset.icon);
        let read = tokio::time::timeout(WAIT, read_connector(&registry, &linked, url));
        return match read.await.context("The connector did not answer in time")? {
            Ok(preview) => Ok(preview.from(&linked.name, icon)),
            Err(error) if error.downcast_ref::<NeedsSignIn>().is_some() => {
                Ok(Preview::of(State::SignIn).from(&linked.name, icon))
            }
            Err(error) => {
                tracing::debug!(connector = linked.id, error = %format!("{error:#}"), "no preview from a connector");
                Ok(Preview::of(State::None).from(&linked.name, icon))
            }
        };
    }
    if let Some(preset) = catalog::PRESETS
        .iter()
        .find(|preset| preset.id != "github" && serves(preset.id, host))
    {
        return Ok(Preview::of(State::Connect).from(preset.name, Some(preset.icon)));
    }
    if ahead {
        return Ok(Preview::of(State::Later));
    }
    // An agent wrote the address, and reading it tells its server so. Where
    // the user approves what agents do outside, that waits for a click.
    let asks = core
        .state
        .config
        .lock()
        .policy
        .needs_approval(Class::External);
    if asks || !page::harmless(url) {
        return Ok(Preview::of(State::None));
    }
    page::read(url).await
}

/// Whether the work tool `preset` keeps its pages on `host`.
pub fn serves(preset: &str, host: &str) -> bool {
    let domains: &[&str] = match preset {
        "linear" => &["linear.app"],
        "notion" => &["notion.so", "notion.com", "notion.site"],
        "basecamp" => &["basecamp.com"],
        "atlassian" => &["atlassian.net"],
        "sentry" => &["sentry.io"],
        _ => &[],
    };
    let host = host.to_ascii_lowercase();
    domains.iter().any(|domain| {
        host.strip_suffix(domain)
            .is_some_and(|rest| rest.is_empty() || rest.ends_with('.'))
    })
}

// Connectors.

async fn read_connector(registry: &Arc<Registry>, linked: &Linked, url: &Url) -> Result<Preview> {
    let tools = registry.tools_of(&linked.id).await?;
    let (tool, arguments) = reader(&tools, url).context("It has no tool that reads a link")?;
    let result = registry
        .rpc(
            &linked.id,
            "tools/call",
            json!({"name": tool, "arguments": arguments}),
        )
        .await?;
    let text = mcp::tool_text(&result);
    if result["isError"].as_bool() == Some(true) {
        bail!("{}", text.chars().take(300).collect::<String>());
    }
    let answer = match result.get("structuredContent") {
        Some(structured) if structured.is_object() => structured.clone(),
        _ => serde_json::from_str(&text).context("Its answer is not a record")?,
    };
    preview_of(&answer).context("Its answer names nothing")
}

/// The read-only tool that opens `url`, and what to call it with: one these
/// servers are known to have, else any that needs nothing but a link.
pub fn reader(tools: &[ToolInfo], url: &Url) -> Option<(String, Value)> {
    let link = url.as_str();
    let segments: Vec<&str> = url
        .path_segments()
        .map(|parts| parts.filter(|part| !part.is_empty()).collect())
        .unwrap_or_default();
    // Linear's `/<workspace>/<type>/<id>/…`.
    let (kind, id) = (segments.get(1).copied(), segments.get(2).copied());
    let read = || tools.iter().filter(|tool| tool.read_only);
    let linear = url.host_str().is_some_and(|host| serves("linear", host));
    for tool in read() {
        match tool.name.as_str() {
            "get_by_url" => return Some((tool.name.clone(), json!({"url": link}))),
            "notion-fetch" => return Some((tool.name.clone(), json!({"id": link}))),
            "get_issue" if linear && kind == Some("issue") => {
                return Some((tool.name.clone(), json!({"id": id?})));
            }
            "RetrieveEntities" | "retrieve_entities" if linear => {
                let (entity, fields) = match kind? {
                    "issue" => (
                        "Issue",
                        json!({"title": true, "identifier": true, "status": true, "assignee": true,
                            "team": true, "updatedAt": true, "description": {"limit": 40}}),
                    ),
                    "project" => ("Project", Value::Null),
                    "document" => ("Document", Value::Null),
                    "initiative" => ("Initiative", Value::Null),
                    _ => return None,
                };
                let mut arguments = json!({"entities": [{"type": entity, "id": link}]});
                if !fields.is_null() {
                    arguments["selectByType"] = json!({entity: fields});
                }
                return Some((tool.name.clone(), arguments));
            }
            _ => {}
        }
    }
    read().find_map(|tool| {
        let required = tool.schema["required"].as_array()?;
        let [only] = required.as_slice() else {
            return None;
        };
        let name = only.as_str()?;
        name.to_ascii_lowercase()
            .ends_with("url")
            .then(|| (tool.name.clone(), json!({name: link})))
    })
}

/// The facts of a connector's answer. The servers differ in their names for
/// the same things, so each fact is looked for under the names they use.
pub fn preview_of(answer: &Value) -> Option<Preview> {
    let record = ["record", "issue", "result", "data"]
        .iter()
        .map(|key| &answer[*key])
        .find(|value| value.is_object())
        .or_else(|| answer["entities"].get(0))
        .unwrap_or(answer);
    let title = text(record, &["title", "name", "subject", "summary"])?;
    let raw_kind = text(record, &["type", "entityName"])
        .or_else(|| text(&record["metadata"], &["type"]))
        .or_else(|| text(answer, &["kind"]));
    let parent = &record["parent"];
    let column = parent["type"] == "Kanban::Column";
    let status = if record["completed"] == true {
        Some("Done".to_owned())
    } else if column {
        text(parent, &["title"])
    } else {
        // `active` is Basecamp's for anything not in the trash.
        named(&record["status"])
            .or_else(|| named(&record["state"]))
            .filter(|status| status != "active")
    };
    let mut people: Vec<String> = record["assignees"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(named)
        .collect();
    if people.is_empty() {
        people.extend(named(&record["assignee"]));
    }
    let boards = record["lists"].as_array().map(|lists| {
        lists
            .iter()
            .filter_map(|list| list["cards_count"].as_u64())
            .sum()
    });
    let body = ["content", "description", "text", "body"]
        .iter()
        .filter_map(|key| record[*key].as_str())
        .map(plain)
        .find(|body| !body.is_empty());
    let mut preview = Preview::of(State::Ready);
    preview.kind = raw_kind.as_deref().map(kind_words);
    preview.label = text(record, &["identifier", "shortId"]);
    preview.place = named(&record["bucket"])
        .or_else(|| named(&record["team"]))
        .or_else(|| named(&record["project"]))
        // A project is its own place.
        .filter(|place| *place != title);
    preview.title = Some(title);
    preview.status = status;
    preview.people = people;
    preview.by = named(&record["creator"]);
    preview.due = text(record, &["due_on", "dueDate"]);
    preview.updated_at = text(record, &["updated_at", "updatedAt", "page_last_edited_at"]);
    preview.comments = record["comments_count"].as_u64().filter(|count| *count > 0);
    preview.cards = record["cards_count"].as_u64().or(boards);
    preview.body = body;
    Some(preview)
}

fn text(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .filter_map(|key| value[*key].as_str())
        .map(str::trim)
        .find(|text| !text.is_empty())
        .map(|text| text.chars().take(300).collect())
}

/// A name given as text, or as an object that has one.
fn named(value: &Value) -> Option<String> {
    match value {
        Value::String(name) if !name.trim().is_empty() => Some(name.trim().to_owned()),
        Value::Object(_) => text(value, &["name", "displayName", "title", "login"]),
        _ => None,
    }
}

/// A record's type as the user would say it: `Kanban::Card` is a card.
fn kind_words(kind: &str) -> String {
    match kind {
        "Kanban::Board" | "CardTable" => return "Card table".to_owned(),
        "Todo" => return "To-do".to_owned(),
        "Todolist" => return "To-do list".to_owned(),
        "Schedule::Entry" => return "Event".to_owned(),
        "Vault" => return "Folder".to_owned(),
        _ => {}
    }
    let last = kind.rsplit("::").next().unwrap_or(kind);
    let mut words = String::new();
    for (index, letter) in last.chars().enumerate() {
        if index == 0 {
            words.extend(letter.to_uppercase());
        } else if letter == '_' || letter == '-' {
            words.push(' ');
        } else if letter.is_uppercase() {
            words.push(' ');
            words.extend(letter.to_lowercase());
        } else {
            words.push(letter);
        }
    }
    words
}

/// A record's text as Markdown or plain paragraphs, its HTML taken out.
/// Headings are dropped, as are paragraphs that are one in bold, so a card
/// leads with a sentence. So is what Notion folds or links as a page of its
/// own.
pub fn plain(source: &str) -> String {
    let source = source
        .split_once("<content>")
        .map_or(source, |(_, content)| {
            content
                .rsplit_once("</content>")
                .map_or(content, |(c, _)| c)
        });
    let html = source.trim_start().starts_with('<') && source.contains("</p>")
        || source.contains("</div>");
    let mut out = String::new();
    // The paragraph being read, and how much of it is not in bold.
    let mut block = String::new();
    let mut light = 0usize;
    let mut bold = 0usize;
    let mut skipping: Option<String> = None;
    let mut rest = source;
    let end = |out: &mut String, block: &mut String, light: &mut usize| {
        if *light > 0 && !block.trim().is_empty() {
            if !out.is_empty() {
                out.push_str("\n\n");
            }
            out.push_str(block.trim());
        }
        block.clear();
        *light = 0;
    };
    while !rest.is_empty() && out.len() < MAX_BODY * 4 {
        let tag = rest.starts_with('<').then(|| rest.find('>')).flatten();
        let starts_tag = rest.strip_prefix('<').is_some_and(|inner| {
            inner.starts_with(|c: char| c.is_ascii_alphabetic() || c == '/' || c == '!')
        });
        if let (Some(close), true) = (tag, starts_tag) {
            let inner = &rest[1..close];
            rest = &rest[close + 1..];
            let closing = inner.starts_with('/');
            let empty = inner.ends_with('/');
            let name: String = inner
                .trim_start_matches('/')
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
                .collect::<String>()
                .to_ascii_lowercase();
            if let Some(until) = &skipping {
                if closing && *until == name {
                    skipping = None;
                }
                continue;
            }
            match name.as_str() {
                "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "pre" | "script" | "style" | "figure"
                | "toggle" | "table" | "page" | "database"
                    if !closing && !empty =>
                {
                    end(&mut out, &mut block, &mut light);
                    skipping = Some(name);
                }
                "strong" | "b" if closing => bold = bold.saturating_sub(1),
                "strong" | "b" => bold += 1,
                "br" if html => block.push(' '),
                "p" | "div" | "li" | "ul" | "ol" | "blockquote" | "callout" | "column"
                | "columns" => end(&mut out, &mut block, &mut light),
                _ => {}
            }
            continue;
        }
        let first = rest.chars().next().map_or(1, char::len_utf8);
        let next = rest[first..].find('<').map_or(rest.len(), |at| at + first);
        let words = &rest[..next];
        rest = &rest[next..];
        if skipping.is_some() {
            continue;
        }
        if html {
            let words = page::decode(words).replace(['\n', '\r', '\u{a0}'], " ");
            if bold == 0 {
                light += words.trim().chars().count();
            }
            block.push_str(&words);
        } else {
            light += words.trim().chars().count();
            block.push_str(words);
        }
    }
    end(&mut out, &mut block, &mut light);
    out.chars().take(MAX_BODY).collect()
}

// GitHub.

/// What a GitHub link names.
#[derive(Debug, PartialEq, Eq)]
pub enum GitHub {
    /// An issue or a pull request, which share their numbers.
    Issue(String, u64),
    Commit(String, String),
    Repository(String),
    /// A Markdown file: its repository, branch and path, as in the address.
    Document(String, String, String),
}

/// The issue, pull request, commit, repository or Markdown file `url` is of;
/// none for any other page, other files included.
pub fn github(url: &Url) -> Option<GitHub> {
    if !matches!(url.host_str(), Some("github.com" | "www.github.com")) {
        return None;
    }
    let parts: Vec<&str> = url
        .path_segments()?
        .filter(|part| !part.is_empty())
        .collect();
    let (owner, name) = (parts.first()?, parts.get(1)?);
    let repository = format!("{owner}/{name}");
    river_pilot_core::github_commits::repository(&repository).ok()?;
    match parts.get(2..)? {
        [] => Some(GitHub::Repository(repository)),
        ["issues" | "pull", number, ..] => Some(GitHub::Issue(repository, number.parse().ok()?)),
        ["commit", sha] => {
            river_pilot_core::github_commits::sha(sha).ok()?;
            Some(GitHub::Commit(repository, (*sha).to_owned()))
        }
        ["blob", branch, path @ ..] => {
            let file = path.last()?.to_ascii_lowercase();
            (file.ends_with(".md") || file.ends_with(".markdown"))
                .then(|| GitHub::Document(repository, (*branch).to_owned(), path.join("/")))
        }
        _ => None,
    }
}

async fn read_github(core: &Core, wanted: &GitHub) -> Result<Preview> {
    let cwd = core.state.root.to_string_lossy().into_owned();
    let operation = Operation::new();
    let ask = async |args: &[&str]| {
        river_pilot_core::workflow::gh_at(&operation, Some("github.com"), &cwd, args).await
    };
    // Only what the card shows: a commit's answer also has its whole diff.
    let (path, only) = match wanted {
        GitHub::Issue(repository, number) => (
            format!("repos/{repository}/issues/{number}"),
            "{title,body,state,state_reason,draft,comments,updated_at,by:.user.login,people:[.assignees[]?.login],pull:(.pull_request!=null),merged:(.pull_request.merged_at!=null)}",
        ),
        GitHub::Commit(repository, sha) => (
            format!("repos/{repository}/commits/{sha}"),
            "{message:.commit.message,by:.commit.author.name,updated_at:.commit.author.date}",
        ),
        GitHub::Repository(repository) => (
            format!("repos/{repository}"),
            "{full_name,description,private,archived,updated_at:.pushed_at}",
        ),
        GitHub::Document(repository, branch, path) => {
            let address = format!("repos/{repository}/contents/{path}?ref={branch}");
            let raw = "Accept: application/vnd.github.raw+json";
            let text = ask(&["api", &address, "-H", raw]).await?;
            let mut preview = Preview::of(State::Ready);
            preview.kind = Some("Document".to_owned());
            preview.place = Some(repository.clone());
            preview.body = Some(text.chars().take(MAX_DOCUMENT).collect());
            preview.document = true;
            return Ok(preview);
        }
    };
    let output = ask(&["api", &path, "--jq", only]).await?;
    let answer: Value = serde_json::from_str(&output).context("GitHub's answer")?;
    github_preview(wanted, &answer).context("GitHub's answer names nothing")
}

pub fn github_preview(wanted: &GitHub, answer: &Value) -> Option<Preview> {
    let mut preview = Preview::of(State::Ready);
    preview.by = text(answer, &["by"]);
    preview.updated_at = text(answer, &["updated_at"]);
    let body = |text: &str| {
        let text: String = text.trim().chars().take(MAX_BODY).collect();
        (!text.is_empty()).then_some(text)
    };
    match wanted {
        GitHub::Issue(repository, number) => {
            let pull = answer["pull"] == true;
            preview.title = Some(text(answer, &["title"])?);
            preview.kind = Some(if pull { "Pull request" } else { "Issue" }.to_owned());
            preview.label = Some(format!("#{number}"));
            preview.place = Some(repository.clone());
            preview.status = Some(
                match (answer["state"].as_str()?, answer["state_reason"].as_str()) {
                    _ if answer["merged"] == true => "Merged",
                    ("open", _) if answer["draft"] == true => "Draft",
                    ("open", _) => "Open",
                    (_, Some("not_planned")) => "Not planned",
                    (_, Some("completed")) => "Done",
                    _ => "Closed",
                }
                .to_owned(),
            );
            preview.people = answer["people"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(named)
                .collect();
            preview.comments = answer["comments"].as_u64().filter(|count| *count > 0);
            preview.body = answer["body"].as_str().and_then(body);
        }
        GitHub::Commit(repository, sha) => {
            let message = answer["message"].as_str()?.trim();
            let (headline, rest) = message.split_once('\n').unwrap_or((message, ""));
            preview.title = Some(headline.trim().to_owned());
            preview.kind = Some("Commit".to_owned());
            preview.label = Some(sha.chars().take(7).collect());
            preview.place = Some(repository.clone());
            preview.body = body(rest);
        }
        GitHub::Repository(_) => {
            preview.title = Some(text(answer, &["full_name"])?);
            preview.kind = Some("Repository".to_owned());
            preview.status = (answer["archived"] == true)
                .then_some("Archived")
                .or((answer["private"] == true).then_some("Private"))
                .map(str::to_owned);
            preview.body = answer["description"].as_str().and_then(body);
        }
        GitHub::Document(..) => return None,
    }
    Some(preview)
}
