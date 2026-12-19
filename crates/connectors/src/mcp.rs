//! The client half of MCP's Streamable HTTP transport: JSON-RPC requests
//! POSTed to one URL, each answered with JSON or with an event stream that
//! carries the answer. A connection initializes itself on first use and
//! again when the server forgets its session.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Context, anyhow};
use futures_util::StreamExt;
use reqwest::{StatusCode, Url, header};
use serde_json::{Value, json};

/// The protocol version this client speaks first. A server may answer with
/// an older one it prefers, which the connection then sends back.
pub const PROTOCOL: &str = "2025-06-18";

/// How long one request may take, tool calls included.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

/// Longest answer read from a server, so a runaway stream cannot fill memory.
const MAX_ANSWER: usize = 16 * 1024 * 1024;

/// How a request failed.
#[derive(Debug)]
pub enum Failure {
    /// The server wants a (new) token: its `WWW-Authenticate` header, if any.
    Unauthorized(Option<String>),
    Other(anyhow::Error),
}

impl From<anyhow::Error> for Failure {
    fn from(error: anyhow::Error) -> Self {
        Failure::Other(error)
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Failure::Unauthorized(_) => f.write_str("The server asked to sign in again"),
            Failure::Other(error) => write!(f, "{error:#}"),
        }
    }
}

#[derive(Clone, Debug)]
struct Session {
    id: Option<String>,
    version: String,
}

/// One server's connection.
pub struct Connection {
    url: Url,
    http: reqwest::Client,
    session: tokio::sync::Mutex<Option<Session>>,
    next_id: AtomicU64,
}

impl Connection {
    pub fn new(url: Url, http: reqwest::Client) -> Self {
        Self {
            url,
            http,
            session: tokio::sync::Mutex::new(None),
            next_id: AtomicU64::new(1),
        }
    }

    /// Forgets the session, so the next request initializes again (after a
    /// new sign-in, say).
    pub async fn reset(&self) {
        *self.session.lock().await = None;
    }

    /// Sends `method` with `params` and returns its result.
    pub async fn request(
        &self,
        token: Option<&str>,
        method: &str,
        params: Value,
    ) -> Result<Value, Failure> {
        let mut retried = false;
        loop {
            let session = {
                let mut held = self.session.lock().await;
                match held.as_ref() {
                    Some(session) => session.clone(),
                    None => {
                        let session = self.initialize(token).await?;
                        *held = Some(session.clone());
                        session
                    }
                }
            };
            let id = self.next_id.fetch_add(1, Ordering::Relaxed);
            let body = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
            match self.post(token, Some(&session), &body, Some(id)).await {
                // A server that restarted or expired the session answers
                // 404 to its id: start a new one, once.
                Err(Failure::Other(error))
                    if !retried
                        && session.id.is_some()
                        && error.downcast_ref::<Expired>().is_some() =>
                {
                    retried = true;
                    let mut held = self.session.lock().await;
                    if held.as_ref().and_then(|s| s.id.as_ref()) == session.id.as_ref() {
                        *held = None;
                    }
                }
                Err(failure) => return Err(failure),
                Ok(answer) => return Ok(answer.0),
            }
        }
    }

    async fn initialize(&self, token: Option<&str>) -> Result<Session, Failure> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let body = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "initialize",
            "params": {
                "protocolVersion": PROTOCOL,
                "capabilities": {},
                "clientInfo": {"name": "River Pilot", "version": env!("CARGO_PKG_VERSION")},
            },
        });
        let (result, session_id) = self.post(token, None, &body, Some(id)).await?;
        let version = result["protocolVersion"]
            .as_str()
            .unwrap_or(PROTOCOL)
            .to_owned();
        let session = Session {
            id: session_id,
            version,
        };
        let initialized = json!({"jsonrpc": "2.0", "method": "notifications/initialized"});
        self.post(token, Some(&session), &initialized, None).await?;
        Ok(session)
    }

    /// POSTs one message. With `expect`, waits for the answer with that id
    /// and returns its result and the session id the server named.
    async fn post(
        &self,
        token: Option<&str>,
        session: Option<&Session>,
        body: &Value,
        expect: Option<u64>,
    ) -> Result<(Value, Option<String>), Failure> {
        let mut request = self
            .http
            .post(self.url.clone())
            .header(header::ACCEPT, "application/json, text/event-stream")
            .json(body);
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        if let Some(session) = session {
            request = request.header("MCP-Protocol-Version", &session.version);
            if let Some(id) = &session.id {
                request = request.header("Mcp-Session-Id", id);
            }
        }
        let send = async {
            let response = request
                .send()
                .await
                .map_err(|error| anyhow!("Could not reach {}: {error}", host(&self.url)))?;
            let status = response.status();
            if status == StatusCode::UNAUTHORIZED
                || (status == StatusCode::FORBIDDEN && insufficient_scope(&response))
            {
                return Err(Failure::Unauthorized(challenge(&response)));
            }
            if status == StatusCode::NOT_FOUND && session.is_some_and(|s| s.id.is_some()) {
                return Err(Failure::Other(anyhow::Error::new(Expired)));
            }
            if !status.is_success() {
                let text = response.text().await.unwrap_or_default();
                return Err(Failure::Other(anyhow!(
                    "{} answered {status}{}",
                    host(&self.url),
                    brief(&text)
                )));
            }
            let session_id = response
                .headers()
                .get("mcp-session-id")
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned);
            let Some(expect) = expect else {
                return Ok((Value::Null, session_id));
            };
            let streamed = response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .is_some_and(|kind| kind.starts_with("text/event-stream"));
            let message = if streamed {
                read_stream(response, expect).await?
            } else {
                let bytes = response.bytes().await.context("Read the server's answer")?;
                if bytes.len() > MAX_ANSWER {
                    return Err(anyhow!("The server's answer was too large").into());
                }
                let value: Value =
                    serde_json::from_slice(&bytes).context("The server sent invalid JSON")?;
                find_answer(value, expect)
                    .context("The server's answer did not answer the request")?
            };
            Ok((answer(message)?, session_id))
        };
        tokio::time::timeout(REQUEST_TIMEOUT, send)
            .await
            .unwrap_or_else(|_| Err(anyhow!("{} did not answer in time", host(&self.url)).into()))
    }
}

/// A server answered 404 to a request in a session it no longer has.
#[derive(Debug)]
struct Expired;

impl std::fmt::Display for Expired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("The server ended the session")
    }
}

impl std::error::Error for Expired {}

/// Sends an `initialize` with no token and returns the server's
/// `WWW-Authenticate` challenge when it refuses: `Ok(None)` when it needs
/// no sign-in at all.
pub async fn probe(http: &reqwest::Client, url: &Url) -> Result<Option<String>, anyhow::Error> {
    let connection = Connection::new(url.clone(), http.clone());
    match connection.initialize(None).await {
        Ok(_) => Ok(None),
        Err(Failure::Unauthorized(challenge)) => Ok(Some(challenge.unwrap_or_default())),
        Err(Failure::Other(error)) => Err(error),
    }
}

fn challenge(response: &reqwest::Response) -> Option<String> {
    response
        .headers()
        .get_all(header::WWW_AUTHENTICATE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .find(|value| {
            value
                .trim_start()
                .to_ascii_lowercase()
                .starts_with("bearer")
        })
        .map(str::to_owned)
}

fn insufficient_scope(response: &reqwest::Response) -> bool {
    challenge(response).is_some_and(|value| value.contains("insufficient_scope"))
}

fn host(url: &Url) -> String {
    url.host_str().unwrap_or("The server").to_owned()
}

fn brief(text: &str) -> String {
    let text = text.trim();
    if text.is_empty() {
        return String::new();
    }
    let short: String = text.chars().take(300).collect();
    format!(": {short}")
}

/// The JSON-RPC response with id `expect` in `value`, a message or a batch.
fn find_answer(value: Value, expect: u64) -> Option<Value> {
    match value {
        Value::Array(items) => items.into_iter().find(|item| is_answer(item, expect)),
        item if is_answer(&item, expect) => Some(item),
        _ => None,
    }
}

fn is_answer(item: &Value, expect: u64) -> bool {
    item.get("id").and_then(Value::as_u64) == Some(expect)
        && (item.get("result").is_some() || item.get("error").is_some())
}

/// A response's result, or its error.
fn answer(message: Value) -> Result<Value, Failure> {
    if let Some(error) = message.get("error") {
        let text = error["message"]
            .as_str()
            .unwrap_or("The server refused the request");
        let code = error["code"].as_i64().unwrap_or(0);
        return Err(anyhow!("{text} ({code})").into());
    }
    Ok(message.get("result").cloned().unwrap_or(Value::Null))
}

/// Reads server-sent events until the answer with id `expect` arrives.
async fn read_stream(response: reqwest::Response, expect: u64) -> Result<Value, Failure> {
    let mut stream = response.bytes_stream();
    let mut buffer = String::new();
    let mut read = 0usize;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.context("The server's event stream broke off")?;
        read += chunk.len();
        if read > MAX_ANSWER {
            return Err(anyhow!("The server's answer was too large").into());
        }
        buffer.push_str(&String::from_utf8_lossy(&chunk));
        if buffer.contains('\r') {
            buffer = buffer.replace("\r\n", "\n").replace('\r', "\n");
        }
        while let Some(end) = buffer.find("\n\n") {
            let event: String = buffer.drain(..end + 2).collect();
            if let Some(message) = event_data(&event)
                .and_then(|data| serde_json::from_str::<Value>(&data).ok())
                .and_then(|value| find_answer(value, expect))
            {
                return Ok(message);
            }
        }
    }
    if let Some(message) = event_data(&buffer)
        .and_then(|data| serde_json::from_str::<Value>(&data).ok())
        .and_then(|value| find_answer(value, expect))
    {
        return Ok(message);
    }
    Err(anyhow!("The server's event stream ended without an answer").into())
}

/// The `data` of one event, its lines joined.
fn event_data(event: &str) -> Option<String> {
    let lines: Vec<&str> = event
        .lines()
        .filter_map(|line| line.strip_prefix("data:"))
        .map(|data| data.strip_prefix(' ').unwrap_or(data))
        .collect();
    (!lines.is_empty()).then(|| lines.join("\n"))
}

/// What a tool call returned, as text for a model: its text parts, a note
/// for each part it cannot read, and its structured content when it gave
/// no text.
pub fn tool_text(result: &Value) -> String {
    let mut parts = Vec::new();
    for part in result["content"].as_array().into_iter().flatten() {
        match part["type"].as_str() {
            Some("text") => parts.push(part["text"].as_str().unwrap_or_default().to_owned()),
            Some("resource") => {
                let resource = &part["resource"];
                match resource["text"].as_str() {
                    Some(text) => parts.push(text.to_owned()),
                    None => parts.push(format!(
                        "[resource {}]",
                        resource["uri"].as_str().unwrap_or("without a URI")
                    )),
                }
            }
            Some("resource_link") => parts.push(format!(
                "[link {} {}]",
                part["name"].as_str().unwrap_or_default(),
                part["uri"].as_str().unwrap_or_default()
            )),
            Some(kind) => parts.push(format!("[{kind} content not shown]")),
            None => {}
        }
    }
    if parts.is_empty()
        && let Some(structured) = result.get("structuredContent")
    {
        return structured.to_string();
    }
    parts.join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_event_data() {
        assert_eq!(
            event_data("event: message\ndata: {\"a\":1}\n\n").as_deref(),
            Some("{\"a\":1}")
        );
        assert_eq!(event_data(": ping\n\n"), None);
        assert_eq!(
            event_data("data: one\ndata: two\n").as_deref(),
            Some("one\ntwo")
        );
    }

    #[test]
    fn finds_the_answer_in_a_batch() {
        let batch = json!([
            {"jsonrpc": "2.0", "method": "notifications/progress"},
            {"jsonrpc": "2.0", "id": 7, "result": {"ok": true}},
        ]);
        let found = find_answer(batch, 7).unwrap();
        assert_eq!(found["result"]["ok"], true);
        assert!(find_answer(json!({"jsonrpc": "2.0", "id": 8, "result": {}}), 7).is_none());
    }

    #[test]
    fn tool_text_keeps_text_and_notes_the_rest() {
        let result = json!({"content": [
            {"type": "text", "text": "ENG-12 Fix login"},
            {"type": "image", "data": "...", "mimeType": "image/png"},
        ]});
        assert_eq!(
            tool_text(&result),
            "ENG-12 Fix login\n\n[image content not shown]"
        );
        let structured = json!({"content": [], "structuredContent": {"n": 2}});
        assert_eq!(tool_text(&structured), "{\"n\":2}");
    }
}
