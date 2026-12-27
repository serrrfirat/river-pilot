//! Render Sandboxes (render.com/docs/sandboxes), in public beta: a Linux
//! machine that suspends itself while no command runs, and resumes with the
//! next one. Commands and files go to the machine's own address with a
//! short-lived token the API gives for each.
//!
//! Only commands count as work there, never what runs in the background, so
//! River Pilot holds one open while a thread works (`Provider::hold`).

use std::time::Duration;

use anyhow::{Context, Result, bail};
use futures_util::{SinkExt, StreamExt};
use reqwest::{Method, RequestBuilder};
use river_pilot_harness::tools::BoxFuture;
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::{
    Message, client::IntoClientRequest, http::HeaderValue, http::header,
};

use crate::{
    http::{CALL, send},
    provider::{Account, Order, Output, Provider, Size, State, Trouble, encode, trouble},
};

const NAME: &str = "Render";
/// How long a sandbox with no command running stays awake.
const IDLE_SECONDS: u32 = 300;
/// The longest River Pilot lets one command run there.
const RUN: Duration = Duration::from_secs(600);
/// How long a new sandbox may take to start.
const START: Duration = Duration::from_secs(120);
const SESSION: &str = "render.sandbox-exec.v1";

pub struct Render {
    http: reqwest::Client,
    base: String,
    key: String,
    owner: String,
    /// How long between looks at a sandbox that starts.
    pace: Duration,
}

/// One command's or file's own address.
struct Door {
    uri: String,
    method: Method,
    token: String,
}

pub async fn accounts(http: &reqwest::Client, base: &str, key: &str) -> Result<Vec<Account>> {
    let owners: Value = send(NAME, false, || {
        http.get(format!("{base}/owners?limit=100"))
            .bearer_auth(key)
            .timeout(CALL)
    })
    .await?
    .json()
    .await
    .context("Render answered with something else than a list of workspaces")?;
    let accounts: Vec<Account> = owners
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let owner = &item["owner"];
            Some(Account {
                id: owner["id"].as_str()?.to_owned(),
                name: owner["name"].as_str().unwrap_or("Workspace").to_owned(),
            })
        })
        .collect();
    if accounts.is_empty() {
        bail!(Trouble::Other(
            "This key reaches no Render workspace".into()
        ));
    }
    Ok(accounts)
}

fn plan(size: Size) -> String {
    format!("{}c-{}g", size.cpus(), size.memory_gb())
}

fn state(sandbox: &Value) -> State {
    match sandbox["status"].as_str().unwrap_or_default() {
        "running" => State::Awake,
        "suspending" | "suspended" => State::Asleep,
        "terminated" => State::Gone,
        "errored" => State::Failed,
        _ => State::Starting,
    }
}

impl Render {
    pub fn new(http: reqwest::Client, base: String, key: String, owner: String) -> Self {
        Self {
            http,
            base,
            key,
            owner,
            pace: Duration::from_secs(1),
        }
    }

    fn call(&self, method: Method, path: &str) -> RequestBuilder {
        self.http
            .request(method, format!("{}{path}", self.base))
            .bearer_auth(&self.key)
            .timeout(CALL)
    }

    /// A path under one sandbox, in this workspace.
    fn path(&self, id: &str, rest: &str) -> String {
        format!(
            "/sandboxes/{}{rest}?ownerId={}",
            encode(id),
            encode(&self.owner)
        )
    }

    async fn get(&self, id: &str) -> Result<Value> {
        let path = self.path(id, "");
        Ok(send(NAME, false, || self.call(Method::GET, &path))
            .await?
            .json()
            .await?)
    }

    async fn make(&self, order: Order) -> Result<String> {
        let body = json!({
            "ownerId": self.owner,
            "name": order.name,
            "plan": plan(order.size),
            // Left at its default, Render deletes the files after a day.
            "timeoutSeconds": 0,
            "idleTimeoutSeconds": IDLE_SECONDS,
        });
        let made = send(NAME, true, || {
            self.call(Method::POST, "/sandboxes").json(&body)
        })
        .await;
        let id = match made {
            Ok(response) => response.json::<Value>().await?["id"]
                .as_str()
                .context("Render started a sandbox without saying which")?
                .to_owned(),
            // It may have been made all the same; the name is its own.
            Err(error) if matches!(trouble(&error), Some(Trouble::Unreachable(_))) => {
                match self.find(&order.name).await? {
                    Some(id) => id,
                    None => return Err(error),
                }
            }
            Err(error) => return Err(error),
        };
        if let Err(error) = self.started(&id).await {
            self.delete(&id).await.with_context(|| {
                format!("Render's sandbox {} did not start and could not be deleted. Delete it in the Render dashboard", order.name)
            })?;
            return Err(error);
        }
        Ok(id)
    }

    async fn started(&self, id: &str) -> Result<()> {
        let ready = async {
            loop {
                match state(&self.get(id).await?) {
                    State::Awake => return Ok(()),
                    State::Starting => tokio::time::sleep(self.pace).await,
                    _ => bail!(Trouble::Other("Render could not start the sandbox".into())),
                }
            }
        };
        tokio::time::timeout(START, ready)
            .await
            .map_err(|_| Trouble::Other("Render took too long to start the sandbox".into()))?
    }

    async fn door(&self, id: &str, rest: &str, query: &str) -> Result<Door> {
        let path = format!("{}{query}", self.path(id, rest));
        let door: Value = send(NAME, false, || self.call(Method::POST, &path))
            .await?
            .json()
            .await?;
        let text = |key: &str| {
            door[key]
                .as_str()
                .map(str::to_owned)
                .with_context(|| format!("Render's answer has no {key}"))
        };
        Ok(Door {
            uri: text("uri")?,
            method: text("method")?.parse()?,
            token: text("token")?,
        })
    }

    async fn exec(&self, id: &str, script: &str) -> Result<Output> {
        let door = self.door(id, "/runs/stream/token", "").await?;
        let response = send(NAME, true, || {
            self.http
                .request(door.method.clone(), &door.uri)
                .bearer_auth(&door.token)
                .header("accept", "text/event-stream")
                .json(&json!({"command": script}))
                .timeout(RUN)
        })
        .await?;
        let text = response
            .text()
            .await
            .map_err(|_| Trouble::Unreachable(NAME.to_owned()))?;
        ended(&text)
    }

    /// Runs `script` in a session, which goes on without this computer. Only
    /// a clean close ends it early, so this never sends one.
    async fn session(&self, id: &str, script: &str) -> Result<()> {
        let door = self.door(id, "/runs/session/token", "").await?;
        let uri = door.uri.replacen("http", "ws", 1);
        let mut request = uri.into_client_request()?;
        let headers = request.headers_mut();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {}", door.token))?,
        );
        headers.insert(
            header::SEC_WEBSOCKET_PROTOCOL,
            HeaderValue::from_static(SESSION),
        );
        let (mut socket, _) = tokio_tungstenite::connect_async(request)
            .await
            .map_err(|error| {
                tracing::debug!(%error, "a Render session did not open");
                Trouble::Unreachable(NAME.to_owned())
            })?;
        socket
            .send(Message::text(
                json!({"type": "start", "command": script}).to_string(),
            ))
            .await?;
        while let Some(message) = socket.next().await {
            let Message::Text(text) = message? else {
                continue;
            };
            let event: Value = serde_json::from_str(&text)?;
            match event["type"].as_str() {
                Some("exit") => return Ok(()),
                Some("error") => bail!(
                    "Render could not run it: {}",
                    event["message"].as_str().unwrap_or("no reason given")
                ),
                _ => {}
            }
        }
        bail!(Trouble::Unreachable(NAME.to_owned()))
    }
}

/// The end of a command, from the events Render answered with.
fn ended(events: &str) -> Result<Output> {
    let mut output = Output::default();
    for event in events.replace("\r\n", "\n").split("\n\n") {
        let field = |name: &str| {
            event
                .lines()
                .filter_map(|line| line.strip_prefix(name)?.strip_prefix(':'))
                .map(|value| value.strip_prefix(' ').unwrap_or(value))
                .collect::<Vec<_>>()
                .join("\n")
        };
        let data = || serde_json::from_str::<Value>(&field("data"));
        match field("event").as_str() {
            "output" => {
                let data = data()?;
                let text = data["data"].as_str().unwrap_or_default();
                if data["stream"] == "stderr" {
                    output.stderr.push_str(text);
                } else {
                    output.stdout.push_str(text);
                }
            }
            "exit" => {
                output.code = data()?["exit_code"].as_i64().unwrap_or(-1);
                return Ok(output);
            }
            "error" => {
                let data = data()?;
                let said = data["message"].as_str().unwrap_or("no reason given");
                bail!(Trouble::Other(format!("Render could not run it: {said}")));
            }
            _ => {}
        }
    }
    bail!(Trouble::Unreachable(NAME.to_owned()))
}

impl Provider for Render {
    fn create(&self, order: Order) -> BoxFuture<'_, Result<String>> {
        Box::pin(self.make(order))
    }

    fn find<'a>(&'a self, name: &'a str) -> BoxFuture<'a, Result<Option<String>>> {
        Box::pin(async move {
            let path = format!(
                "/sandboxes?ownerId={}&name={}",
                encode(&self.owner),
                encode(name)
            );
            let list: Value = send(NAME, false, || self.call(Method::GET, &path))
                .await?
                .json()
                .await?;
            Ok(list
                .as_array()
                .into_iter()
                .flatten()
                .map(|item| &item["sandbox"])
                .find(|sandbox| sandbox["name"] == name)
                .and_then(|sandbox| sandbox["id"].as_str())
                .map(str::to_owned))
        })
    }

    fn state<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Result<State>> {
        Box::pin(async move {
            match self.get(id).await {
                Ok(sandbox) => Ok(state(&sandbox)),
                Err(error) if trouble(&error) == Some(&Trouble::Missing) => Ok(State::Gone),
                Err(error) => Err(error),
            }
        })
    }

    fn run<'a>(&'a self, id: &'a str, script: &'a str) -> BoxFuture<'a, Result<Output>> {
        Box::pin(self.exec(id, script))
    }

    fn put<'a>(&'a self, id: &'a str, path: &'a str, bytes: Vec<u8>) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            let query = format!("&path={}", encode(path));
            let door = self.door(id, "/files/upload/token", &query).await?;
            send(NAME, false, || {
                self.http
                    .request(door.method.clone(), &door.uri)
                    .bearer_auth(&door.token)
                    .header("content-type", "application/octet-stream")
                    .body(bytes.clone())
                    .timeout(Duration::from_secs(300))
            })
            .await?;
            Ok(())
        })
    }

    fn sleep<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            let path = self.path(id, "/suspend");
            send(NAME, false, || self.call(Method::POST, &path)).await?;
            Ok(())
        })
    }

    fn delete<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            let path = self.path(id, "/terminate");
            match send(NAME, false, || self.call(Method::POST, &path)).await {
                Err(error) if trouble(&error) != Some(&Trouble::Missing) => Err(error),
                _ => Ok(()),
            }
        })
    }

    fn needs_holding(&self) -> bool {
        true
    }

    fn hold<'a>(&'a self, id: &'a str, script: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(self.session(id, script))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_ends_with_its_code_or_a_reason() {
        let output = ended(concat!(
            "event: output\ndata: {\"stream\":\"stdout\",\"data\":\"one\\n\"}\n\n",
            "event: output\ndata: {\"stream\":\"stderr\",\"data\":\"oh\"}\n\n",
            "event: output\ndata: {\"stream\":\"stdout\",\"data\":\"two\"}\n\n",
            "event: exit\ndata: {\"exit_code\":0}\n\n",
        ))
        .unwrap();
        assert_eq!(output.code, 0);
        assert_eq!(output.stdout, "one\ntwo");
        assert_eq!(output.stderr, "oh");
        assert_eq!(
            ended("event: error\ndata: {\"status\":500,\"message\":\"gone\"}\n\n")
                .unwrap_err()
                .to_string(),
            "Render could not run it: gone"
        );
        // An answer cut short is not a success.
        assert!(ended("event: output\ndata: {\"stream\":\"stdout\",\"data\":\"x\"}\n\n").is_err());
    }

    #[test]
    fn sizes_are_plans() {
        assert_eq!(Size::ALL.map(plan), ["2c-4g", "4c-8g", "8c-16g"]);
    }
}
