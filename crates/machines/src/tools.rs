//! The Chief of Staff's side: one tool that lists the cloud machines, starts
//! one, or puts one to sleep. No other thread is offered it, and the Chief
//! cannot delete one: that takes the user's own click.

use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use river_pilot_core::modules::{ToolContext, ToolPlugin};
use river_pilot_harness::{Class, Spec, tools::BoxFuture};
use serde_json::{Value, json};

use crate::{
    provider::{self, Size},
    registry::{Registry, Wanted},
};

pub const NAME: &str = "cloud_machines";

/// How long starting one is waited for before the answer says it goes on.
const WAIT: Duration = Duration::from_secs(240);

/// The most machines there may be when an agent starts another.
const MOST: usize = 5;

pub struct Machines;

impl ToolPlugin for Machines {
    fn spec(&self) -> Spec {
        Spec {
            name: NAME.to_owned(),
            description: "The cloud machines River Pilot started for the user, to run threads on. op list (default): the providers they connected and each machine with its state. op start: starts one, only when the user asked for a machine or for work in the cloud and none fits; it costs them money. Name provider only when the user did; when the answer says to ask which, ask them. op sleep: puts one to sleep, keeping its files. A sleeping machine wakes by itself when a thread there is sent a message, so there is nothing to wake.".to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "op": {"type": "string", "enum": ["list", "start", "sleep"]},
                    "provider": {"type": "string", "description": "start: the provider's id from list, when the user named one."},
                    "size": {"type": "string", "enum": ["small", "medium", "large"], "description": "start: small is 2 CPUs and 4 GB (the default), medium twice that, large four times."},
                    "limit": {"type": "integer", "description": "start: dollars a month after which the provider stops it, when the user named an amount and list says the provider can."},
                    "machine": {"type": "string", "description": "sleep: the machine's name."},
                },
                "additionalProperties": false,
            }),
            class: Class::External,
        }
    }

    fn acts_for_user_only(&self) -> bool {
        true
    }

    fn execute<'a>(
        &'a self,
        ctx: ToolContext<'a>,
        arguments: Value,
    ) -> BoxFuture<'a, Result<Value>> {
        Box::pin(run(ctx, arguments))
    }
}

async fn run(ctx: ToolContext<'_>, arguments: Value) -> Result<Value> {
    let acts = ctx.core.state.reader.lock().thread(ctx.thread_id)?.delegate;
    ensure!(
        acts,
        "Only the user's Chief of Staff may use cloud machines"
    );
    let registry = Registry::of(ctx.core)?;
    match arguments["op"].as_str().unwrap_or("list") {
        "list" => Ok(list(&registry)),
        "start" => start(&registry, &arguments).await,
        "sleep" => {
            let name = arguments["machine"].as_str().context("Name a machine")?;
            let working = registry
                .seen()
                .into_iter()
                .find(|seen| seen.name == name)
                .map_or(0, |seen| seen.working);
            ensure!(
                working == 0,
                "{working} thread(s) still work on {name}; stop them first or let it sleep by itself when they finish"
            );
            registry.sleep(name).await?;
            Ok(json!({"machine": name, "state": "asleep"}))
        }
        other => bail!("Unknown op {other}"),
    }
}

fn list(registry: &Registry) -> Value {
    let connected = registry.connected();
    let providers: Vec<Value> = provider::CATALOG
        .iter()
        .map(|entry| {
            json!({
                "provider": entry.id,
                "name": entry.name,
                "connected": connected.iter().any(|id| id == entry.id),
                "cost": entry.cost,
                "canLimitSpending": entry.limits,
                "unavailable": entry.unavailable,
            })
        })
        .collect();
    let machines: Vec<Value> = registry
        .seen()
        .into_iter()
        .map(|seen| {
            json!({
                "machine": seen.name,
                "provider": seen.provider,
                "state": seen.state,
                "threads": seen.threads,
                "working": seen.working,
                "problem": seen.problem,
            })
        })
        .collect();
    json!({
        "providers": providers,
        "default": registry.settled(),
        "machines": machines,
        "note": if connected.is_empty() {
            "No provider is connected. The user connects one in Settings → Connectors → Cloud machines."
        } else {
            "A machine's name is also its host's: name it as the host to put a thread there."
        },
    })
}

async fn start(registry: &std::sync::Arc<Registry>, arguments: &Value) -> Result<Value> {
    let connected = registry.connected();
    ensure!(
        !connected.is_empty(),
        "No provider is connected. The user connects one in Settings → Connectors → Cloud machines, with a key from their own account; tell them so."
    );
    let names = || {
        connected
            .iter()
            .filter_map(|id| provider::entry(id))
            .map(|entry| format!("{} ({})", entry.name, entry.id))
            .collect::<Vec<_>>()
            .join(" or ")
    };
    let provider = arguments["provider"].as_str().map(str::to_owned);
    if let Some(provider) = &provider {
        ensure!(
            connected.contains(provider),
            "{provider} is not connected. Connected: {}",
            names()
        );
    }
    let Some(provider) = provider.or_else(|| registry.settled()) else {
        bail!(
            "The user connected several providers and has no default. Ask them which to use: {}. Then start again with it.",
            names()
        );
    };
    ensure!(
        registry.seen().len() < MOST,
        "There are {MOST} cloud machines already. Use one of them, or ask the user to delete one in Settings → Computers and phones."
    );
    let size: Size = match &arguments["size"] {
        Value::Null => Size::default(),
        size => serde_json::from_value(size.clone()).context("Unknown size")?,
    };
    let limit = arguments["limit"].as_u64().map(u32::try_from).transpose()?;
    let name = registry.start(Wanted {
        provider: Some(provider),
        size,
        limit,
    })?;
    match registry.settled_machine(&name, WAIT).await? {
        None => Ok(json!({
            "machine": name,
            "state": "starting",
            "note": "It is still being set up. Look again with op list in a minute.",
        })),
        Some(seen) => match seen.problem {
            Some(problem) => bail!("{name} could not be started. {problem}"),
            None => Ok(json!({
                "machine": name,
                "state": seen.state,
                "note": "Ready. Name it as the host to put a thread there. It sleeps by itself when nothing runs. Threads there are protected: they can read none of its keys, and use private repositories or push only once the user allowed it there (docs/sandbox.md).",
            })),
        },
    }
}
