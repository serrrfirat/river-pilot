//! Fly Sprites (docs.fly.io/sprites), Sprites 2: a Linux machine that stops
//! by itself when idle and keeps its files. Its API is pinned to one dated
//! version, which Fly keeps answering the same way.

use std::time::Duration;

use anyhow::{Context, Result, bail};
use reqwest::{Method, RequestBuilder};
use river_pilot_harness::tools::BoxFuture;
use serde_json::{Value, json};

use crate::{
    http::{CALL, send},
    provider::{Account, Order, Output, Provider, State, Trouble, encode, trouble},
};

const NAME: &str = "Fly";
const VERSION: (&str, &str) = ("Sprites-Api-Version", "2026-12-01");
/// The label every machine River Pilot makes carries.
const LABEL: &str = "river-pilot";
/// How long a Sprite with nothing going on stays awake.
const IDLE: Duration = Duration::from_secs(120);
/// The longest a command may run there, which is the API's own longest.
const RUN: Duration = Duration::from_secs(600);

pub struct Fly {
    http: reqwest::Client,
    base: String,
    key: String,
}

fn call(
    http: &reqwest::Client,
    base: &str,
    key: &str,
    method: Method,
    path: &str,
) -> RequestBuilder {
    http.request(method, format!("{base}{path}"))
        .bearer_auth(key)
        .header(VERSION.0, VERSION.1)
        .timeout(CALL)
}

pub async fn accounts(http: &reqwest::Client, base: &str, key: &str) -> Result<Vec<Account>> {
    let list: Value = send(NAME, false, || {
        call(http, base, key, Method::GET, "/sprites?page_size=1")
    })
    .await?
    .json()
    .await
    .context("Fly answered with something else than a list of Sprites")?;
    let name = list["name"].as_str().unwrap_or("Fly").to_owned();
    Ok(vec![Account {
        id: name.clone(),
        name,
    }])
}

/// The Sprite's own settings for `order`. Idle, it stops its processes and
/// keeps its files; River Pilot starts its daemon again when it wakes it.
fn body(order: &Order) -> Value {
    json!({
        "name": order.name,
        "labels": [LABEL],
        "config": {
            "max_cpus": order.size.cpus(),
            "max_ram_gb": order.size.memory_gb(),
            "auto_idle": "warm",
            "idle_timeout_ms": u64::try_from(IDLE.as_millis()).unwrap_or(120_000),
        },
    })
}

impl Fly {
    pub fn new(http: reqwest::Client, base: String, key: String) -> Self {
        Self { http, base, key }
    }

    fn call(&self, method: Method, path: &str) -> RequestBuilder {
        call(&self.http, &self.base, &self.key, method, path)
    }

    async fn make(&self, order: Order) -> Result<String> {
        let body = body(&order);
        let made = send(NAME, true, || {
            self.call(Method::POST, "/sprites")
                .json(&body)
                // A new image may take minutes to arrive.
                .timeout(Duration::from_secs(300))
        })
        .await;
        match made {
            Ok(_) => {}
            // The name is this machine's alone, so no answer, or one that
            // it exists, is settled by asking for it.
            Err(error)
                if matches!(
                    trouble(&error),
                    Some(Trouble::Taken | Trouble::Unreachable(_))
                ) =>
            {
                if self.find(&order.name).await?.is_none() {
                    return Err(error);
                }
            }
            Err(error) => return Err(error),
        }
        if let Some(dollars) = order.limit {
            let limited = send(NAME, false, || {
                self.call(Method::PUT, &format!("/sprites/{}", order.name))
                    .json(&json!({"spend_limit": {"amount_cents": u64::from(dollars) * 100}}))
            })
            .await;
            // Never leave a machine running without the limit the user
            // asked for.
            if let Err(error) = limited {
                self.delete(&order.name).await.with_context(|| {
                    format!("Fly made {} without its spending limit, and it could not be deleted. Delete it at fly.io", order.name)
                })?;
                tracing::warn!(error = %format!("{error:#}"), "Fly took no spending limit");
                bail!(Trouble::Other(
                    "Fly did not take the monthly limit, so the machine was deleted again. Only a token for the whole organization may set one".into()
                ));
            }
        }
        Ok(order.name)
    }

    async fn exec(&self, id: &str, script: &str) -> Result<Output> {
        let response = send(NAME, true, || {
            self.call(Method::POST, &format!("/sprites/{}/exec", encode(id)))
                .json(&json!({
                    "argv": ["/bin/sh", "-c", script],
                    "stream": false,
                    "timeout_ms": u64::try_from(RUN.as_millis()).unwrap_or(600_000),
                }))
                .timeout(RUN + CALL)
        })
        .await?;
        let text = response
            .text()
            .await
            .map_err(|_| Trouble::Unreachable(NAME.to_owned()))?;
        ended(&text)
    }
}

/// The end of a command, from the lines Fly answered with.
fn ended(lines: &str) -> Result<Output> {
    for line in lines.lines().rev() {
        let Ok(event) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        match event["type"].as_str() {
            Some("exec") => {
                let text = |key: &str| event[key].as_str().unwrap_or_default().to_owned();
                return Ok(Output {
                    code: event["exit_status"].as_i64().unwrap_or(-1),
                    stdout: text("stdout"),
                    stderr: text("stderr"),
                });
            }
            Some("error") => {
                let said = event["error"]["message"]
                    .as_str()
                    .unwrap_or("no reason given");
                bail!(Trouble::Other(format!("Fly could not run it: {said}")));
            }
            _ => {}
        }
    }
    bail!(Trouble::Unreachable(NAME.to_owned()))
}

impl Provider for Fly {
    fn create(&self, order: Order) -> BoxFuture<'_, Result<String>> {
        Box::pin(self.make(order))
    }

    fn find<'a>(&'a self, name: &'a str) -> BoxFuture<'a, Result<Option<String>>> {
        Box::pin(
            async move { Ok((self.state(name).await? != State::Gone).then(|| name.to_owned())) },
        )
    }

    fn state<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Result<State>> {
        Box::pin(async move {
            let answer = send(NAME, false, || {
                self.call(Method::GET, &format!("/sprites/{}", encode(id)))
            })
            .await;
            let sprite: Value = match answer {
                Ok(response) => response.json().await?,
                Err(error) if trouble(&error) == Some(&Trouble::Missing) => return Ok(State::Gone),
                Err(error) => return Err(error),
            };
            Ok(match sprite["status"].as_str().unwrap_or_default() {
                "running" => State::Awake,
                "warm" | "suspended" | "cold" => State::Asleep,
                "deleting" => State::Gone,
                "error" => State::Failed,
                _ => State::Starting,
            })
        })
    }

    fn run<'a>(&'a self, id: &'a str, script: &'a str) -> BoxFuture<'a, Result<Output>> {
        Box::pin(self.exec(id, script))
    }

    fn put<'a>(&'a self, id: &'a str, path: &'a str, bytes: Vec<u8>) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            let url = format!("/sprites/{}/fs/write?path={}", encode(id), encode(path));
            send(NAME, false, || {
                self.call(Method::PUT, &url)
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
            send(NAME, false, || {
                self.call(Method::POST, &format!("/sprites/{}/stop", encode(id)))
            })
            .await?
            // It answers line by line until the machine has stopped.
            .text()
            .await?;
            Ok(())
        })
    }

    fn delete<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            let deleted = send(NAME, false, || {
                self.call(Method::DELETE, &format!("/sprites/{}", encode(id)))
            })
            .await;
            match deleted {
                Err(error) if trouble(&error) != Some(&Trouble::Missing) => Err(error),
                _ => Ok(()),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::Size;

    #[test]
    fn a_sprite_is_told_to_sleep_by_itself() {
        let body = body(&Order {
            name: "river-fly-1-ab12cd".into(),
            size: Size::Medium,
            limit: Some(20),
        });
        assert_eq!(body["config"]["auto_idle"], "warm");
        assert_eq!(body["config"]["max_cpus"], 4);
        assert_eq!(body["config"]["max_ram_gb"], 8);
        assert_eq!(body["labels"], json!(["river-pilot"]));
        // The limit goes in a request of its own.
        assert!(body.get("spend_limit").is_none());
    }

    #[test]
    fn a_command_ends_with_its_code_or_a_reason() {
        let output = ended(
            "{\"type\":\"started\"}\n{\"type\":\"exec\",\"exit_status\":3,\"stdout\":\"a\",\"stderr\":\"b\"}\n",
        )
        .unwrap();
        assert_eq!((output.code, output.stdout.as_str()), (3, "a"));
        let error =
            ended("{\"type\":\"error\",\"error\":{\"code\":\"x\",\"message\":\"timed out\"}}")
                .unwrap_err();
        assert_eq!(error.to_string(), "Fly could not run it: timed out");
        assert!(ended("").is_err());
    }
}
