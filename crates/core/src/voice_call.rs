//! A voice call with a thread, as Codex and Claude hold them: a realtime
//! voice model talks with the user, and hands what the user asks to the
//! thread, which does the work. The window holds the call itself (its
//! microphone, the WebRTC connection, and the bridge to the thread); here
//! the call is opened, with the user's own OpenAI account, so the key or the
//! sign-in never reaches the window.
//!
//! Two ways in, tried in order:
//! - a ChatGPT sign-in: the call opens where Codex opens its voice calls, on
//!   the ChatGPT backend, and the voice model hands work over as a
//!   *delegation* (the `live` wire);
//! - an OpenAI API key: the call opens on the Realtime API, and the voice
//!   model hands work over by calling the `ask_chief` tool (the `realtime`
//!   wire).
//!
//! Nothing is stored: the call's audio stays between the window and OpenAI,
//! and what the user asks reaches the thread as their own message.

use std::{sync::Arc, time::Duration};

use anyhow::{Context, Result, bail, ensure};
use river_pilot_harness::{SessionAuth, auth::Authorizer};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{app::Core, provider::Provider};

/// Longest the call's opening waits for OpenAI.
pub const TIMEOUT: Duration = Duration::from_secs(30);
/// Largest offer a window sends, in bytes: a WebRTC offer is a few KiB.
pub const MAX_SDP: usize = 64 * 1024;
/// The Realtime API's voice model, for a call on an API key.
pub const REALTIME_MODEL: &str = "gpt-realtime-2.1";
/// The voice the model speaks with.
pub const VOICE: &str = "marin";
/// The model that writes down what the user says, on an API key.
const TRANSCRIBE_MODEL: &str = "gpt-4o-mini-transcribe";
/// The tool the voice model hands the user's words to the thread with.
pub const ASK_TOOL: &str = "ask_chief";
/// The tool the voice model calls to say nothing.
pub const SILENCE_TOOL: &str = "remain_silent";
const BOUNDARY: &str = "river-pilot-voice-call";

/// What the voice model is told: who it is, and that the thread does the work.
pub(crate) const INSTRUCTIONS: &str =
    "You are the voice of River Pilot's Chief of Staff, talking with the \
user in a live call. The Chief runs the user's projects through worker threads; you are how the \
user talks to it. Speak as the Chief, in the first person, and never mention a backend, a second \
model, or tools.

Hand every request to the Chief: anything to do, find out, check, change, start, or remember, \
and any question about the user's projects, threads, files, or work. Pass the user's own words, \
not your paraphrase. When the Chief is already working, hand new instructions over at once: they \
steer the work under way. When the user asks for something later or next, hand it over now, so \
it is queued, instead of promising it.

Answer yourself only small talk and what you can say from this call alone. Never refuse: the \
Chief decides what it can and may do. Never invent progress or results.

Updates from the Chief reach you as messages that begin with [CHIEF]. Tell the user the gist in \
a sentence or two: what happened, what is next, or what the Chief needs. Do not read out code, \
diffs, tables, links, paths, or lists; say they are on screen. When the Chief waits on the user \
for an approval, an answer, or a sign-in, say so and that it is on screen: talking approves \
nothing, and the user answers it there.

Keep turns short and natural, like a colleague on a call. Use the user's language. Ask a \
question back only when a request could do real harm if guessed. After a hidden or control \
message, or when speaking would interrupt, stay silent.";

/// How the call reached OpenAI, and so how the window speaks with it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Wire {
    /// The ChatGPT backend's voice calls: work arrives as `delegation.created`.
    Live,
    /// The Realtime API: work arrives as a call of [`ASK_TOOL`].
    Realtime,
}

impl Wire {
    fn label(self) -> &'static str {
        match self {
            Self::Live => "live",
            Self::Realtime => "realtime",
        }
    }
}

#[derive(Deserialize)]
struct Start {
    sdp: String,
    /// A provider the user picked for calls (Settings › Models › Voice
    /// calls): any server that speaks the Realtime API. Without one, the
    /// call picks ChatGPT, then an OpenAI key.
    #[serde(default)]
    provider: Option<String>,
    /// The realtime model to ask that provider for.
    #[serde(default)]
    model: Option<String>,
}

/// The provider and wire a call opens with: a signed-in ChatGPT account
/// first, as the plan the user already pays for, then an OpenAI API key.
/// `signed_in` says whether a provider's account can hand out a token now.
pub(crate) fn pick_route(
    providers: &[Provider],
    signed_in: impl Fn(&Provider) -> bool,
) -> Option<(Provider, Wire)> {
    let chatgpt = providers
        .iter()
        .find(|provider| provider.preset == "chatgpt" && signed_in(provider));
    if let Some(provider) = chatgpt {
        return Some((provider.clone(), Wire::Live));
    }
    providers
        .iter()
        .find(|provider| {
            provider.preset == "openai"
                && provider.account().is_none()
                && provider.credential.key().ok().flatten().is_some()
        })
        .map(|provider| (provider.clone(), Wire::Realtime))
}

/// The provider the user picked for calls, `id`: a ChatGPT sign-in holds a
/// `live` call, any other provider a Realtime API one at its own address.
pub(crate) fn chosen_route(
    providers: &[Provider],
    id: &str,
    signed_in: impl Fn(&Provider) -> bool,
) -> Result<(Provider, Wire)> {
    let provider = providers
        .iter()
        .find(|provider| provider.id == id)
        .with_context(|| format!("The voice provider {id:?} is not among your providers"))?;
    ensure!(
        provider.api != crate::provider::Api::ClaudeCode,
        "Claude Code cannot hold a voice call; pick another voice provider"
    );
    if provider.account().is_some() {
        ensure!(
            provider.preset == "chatgpt",
            "{} has no voice calls; pick another voice provider",
            provider.display_name()
        );
        ensure!(
            signed_in(provider),
            "Sign in to {} again to call with it",
            provider.display_name()
        );
        return Ok((provider.clone(), Wire::Live));
    }
    Ok((provider.clone(), Wire::Realtime))
}

/// The session a call on the Realtime API opens with, on `model`.
pub(crate) fn realtime_session(model: &str) -> Value {
    json!({
        "type": "realtime",
        "model": model,
        "instructions": INSTRUCTIONS,
        "output_modalities": ["audio"],
        "audio": {
            "input": {
                "noise_reduction": {"type": "near_field"},
                "transcription": {"model": TRANSCRIBE_MODEL},
                "turn_detection": {
                    "type": "server_vad",
                    "silence_duration_ms": 500,
                    "interrupt_response": true,
                    "create_response": true,
                },
            },
            "output": {"voice": VOICE},
        },
        "tools": tools(),
        "tool_choice": "auto",
    })
}

/// The voice model's two tools: hand the user's words to the Chief, or say
/// nothing. A call built from parts gives them to its talking model too.
pub(crate) fn tools() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "name": ASK_TOOL,
            "description": "Hand the user's request to the Chief of Staff, which does the \
        work. Use it for every task, question about their work, or change of plan. Pass the user's own \
        words. While the Chief works, this steers its work; the Chief's updates arrive as [CHIEF] \
        messages, and the call's result says when it is done.",
            "parameters": {
                "type": "object",
                "properties": {
                    "request": {
                        "type": "string",
                        "description": "The user's request, in their own words.",
                    },
                },
                "required": ["request"],
                "additionalProperties": false,
            },
        }),
        json!({
            "type": "function",
            "name": SILENCE_TOOL,
            "description": "Say nothing. Use it after a hidden or control message, or \
        when speaking would interrupt the user.",
            "parameters": {"type": "object", "properties": {}, "additionalProperties": false},
        }),
    ]
}

/// The session a call on the ChatGPT backend opens with: the window hands
/// work to the thread itself (`delegation.type = client`).
pub(crate) fn live_session() -> Value {
    json!({
        "instructions": INSTRUCTIONS,
        "delegation": {"type": "client"},
    })
}

/// The Realtime API's call request: the offer and the session, as a form.
pub(crate) fn multipart(sdp: &str, session: &Value) -> Vec<u8> {
    let mut body = Vec::new();
    for (name, kind, value) in [
        ("sdp", "application/sdp", sdp.to_owned()),
        ("session", "application/json", session.to_string()),
    ] {
        body.extend_from_slice(
            format!(
                "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"\r\nContent-Type: {kind}\r\n\r\n{value}\r\n"
            )
            .as_bytes(),
        );
    }
    body.extend_from_slice(format!("--{BOUNDARY}--\r\n").as_bytes());
    body
}

/// The call's id, the last part of the answer's `Location`.
pub(crate) fn call_id(location: Option<&str>) -> Option<String> {
    let path = location?.split(['?', '#']).next()?;
    let id = path.trim_end_matches('/').rsplit('/').next()?.trim();
    (!id.is_empty()).then(|| id.to_owned())
}

/// Opens a voice call with thread `thread` from the window's WebRTC offer in
/// `input.sdp`: `{sdp, callId, wire, via}`, the answer to set on the
/// window's connection, and how to speak with the model on it.
pub(crate) async fn start_voice_call(core: &Core, thread: &str, input: &Value) -> Result<Value> {
    let start: Start = serde_json::from_value(input.clone()).context("A call is {sdp}")?;
    ensure!(
        start.sdp.starts_with("v=0") && start.sdp.len() <= MAX_SDP,
        "A call's offer is a WebRTC session description of at most {} KiB",
        MAX_SDP / 1024
    );
    core.state
        .store
        .lock()
        .find_thread(thread)?
        .context("Thread not found")?;
    let accounts = core.state.catalog.accounts.clone();
    let providers = core.state.config.lock().providers.clone();
    let signed_in = |provider: &Provider| {
        provider
            .account()
            .and_then(|name| accounts.get(name))
            .is_some_and(|account| account.ready())
    };
    let picked = match start.provider.as_deref().filter(|id| !id.is_empty()) {
        Some(id) => Some(chosen_route(&providers, id, signed_in)?),
        None => pick_route(&providers, signed_in),
    };
    let Some((provider, wire)) = picked else {
        bail!(
            "Voice calls need a ChatGPT sign-in or an OpenAI API key. Add one under Settings → Providers."
        );
    };
    let model = start
        .model
        .as_deref()
        .map(str::trim)
        .filter(|model| !model.is_empty())
        .unwrap_or(REALTIME_MODEL)
        .to_owned();
    let session: Option<Arc<dyn SessionAuth>> = provider
        .account()
        .and_then(|name| accounts.get(name))
        .map(|account| account as Arc<dyn SessionAuth>);
    let authorizer = Authorizer::new(provider.endpoint())?.with_session(session);
    let client = reqwest::Client::builder()
        .timeout(TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let voice_session = uuid::Uuid::new_v4().to_string();
    let base = provider.base_url.trim_end_matches('/');
    let sent = match wire {
        Wire::Live => {
            let url = format!("{base}/realtime/calls?intent=quicksilver&architecture=avas");
            let body = json!({"sdp": start.sdp, "session": live_session()});
            authorizer
                .send(
                    "ChatGPT voice",
                    || {
                        client
                            .post(&url)
                            .header("openai-alpha", "quicksilver=v2")
                            .header("session-id", thread)
                            .header("thread-id", thread)
                            .header("x-session-id", thread)
                            .header("voice-session-id", &voice_session)
                            .json(&body)
                    },
                    None,
                )
                .await
        }
        Wire::Realtime => {
            let url = format!("{base}/realtime/calls");
            let body = multipart(&start.sdp, &realtime_session(&model));
            authorizer
                .send(
                    "OpenAI Realtime",
                    || {
                        client
                            .post(&url)
                            .header(
                                reqwest::header::CONTENT_TYPE,
                                format!("multipart/form-data; boundary={BOUNDARY}"),
                            )
                            .body(body.clone())
                    },
                    None,
                )
                .await
        }
    }
    .map_err(|error| anyhow::anyhow!("{error}"))?;
    let response = sent.response;
    let status = response.status();
    let location = response
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let text = response.text().await.context("Reading the call's answer")?;
    if !status.is_success() {
        let detail = crate::credentials::scrub(text.trim());
        let detail: String = detail.chars().take(400).collect();
        bail!(
            "{} refused the voice call ({status}){}",
            provider.display_name(),
            if detail.is_empty() {
                String::new()
            } else {
                format!(": {detail}")
            }
        );
    }
    ensure!(
        text.starts_with("v=0"),
        "{} answered the voice call without a session description",
        provider.display_name()
    );
    Ok(json!({
        "sdp": text,
        "callId": call_id(location.as_deref()),
        "wire": wire.label(),
        "via": provider.display_name(),
        "model": matches!(wire, Wire::Realtime).then_some(model),
    }))
}

#[cfg(test)]
#[path = "voice_call_tests.rs"]
mod tests;
