//! A voice call built from parts, for any provider the user has, a local one
//! too: the window listens (on the Mac, or through a provider here), a chat
//! model talks (here), and the window speaks (on the Mac, or through a
//! provider here). The talking model has the realtime voice's two tools: it
//! hands the user's words to the Chief, or says nothing.
//!
//! Keys never reach the window: each part's request is made here with the
//! provider's own credential. Nothing is stored: the audio, the words and
//! the replies stay between the window and the provider; what the user asks
//! reaches the Chief's thread as their own message, from the window.

use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use base64::Engine;
use river_pilot_harness::{
    Item, SessionAuth,
    auth::Authorizer,
    item::{
        Content, FunctionCall, FunctionCallOutput, FunctionCallOutputTag, FunctionCallTag, Message,
        MessageTag, Role,
    },
};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    app::Core,
    provider::{Api, Provider},
};

/// Longest the talking model takes to answer one turn.
pub const TALK_TIMEOUT: Duration = Duration::from_secs(60);
/// Longest a provider takes to write down or speak one turn.
pub const AUDIO_TIMEOUT: Duration = Duration::from_secs(60);
/// Most entries in one talk request.
pub const MAX_TURNS: usize = 120;
/// Most text in one talk request, in bytes.
pub const MAX_TEXT: usize = 96 * 1024;
/// Largest recording sent to be written down, in bytes: about five minutes
/// of 16 kHz mono WAV.
pub const MAX_AUDIO: usize = 10 * 1024 * 1024;
/// Longest text read out in one request, in characters.
pub const MAX_SPEECH: usize = 4096;

/// What the talking model is told on top of the realtime voice's own
/// instructions: its words are heard, not read.
const SPOKEN: &str = "Everything you write is read aloud by a speech engine, then shown as \
what was said on the call. Write plain spoken sentences: no markdown, lists, emoji, code, or \
links. One to three short sentences a turn. The user's words reach you written down by speech \
recognition, so read past small mistakes in them.";

/// One entry of the call so far, as the window keeps it.
#[derive(Deserialize)]
#[serde(tag = "role", rename_all = "lowercase")]
enum Turn {
    User {
        text: String,
    },
    Assistant {
        text: String,
    },
    /// The talking model called a tool.
    Call {
        id: String,
        name: String,
        #[serde(default)]
        arguments: String,
    },
    /// What the window answered a tool call with.
    Result {
        id: String,
        output: String,
    },
}

#[derive(Deserialize)]
struct Talk {
    turns: Vec<Turn>,
    /// The chat model that talks, as `provider/model`; the Chief's own
    /// model when empty.
    #[serde(default)]
    model: String,
}

#[derive(Deserialize)]
struct Transcribe {
    /// The recording, base64.
    audio: String,
    /// The recording's type, such as `audio/wav`.
    #[serde(default)]
    mime: String,
    /// The model that writes it down, as `provider/model`.
    model: String,
    /// The language spoken, as ISO 639-1, when the window knows it.
    #[serde(default)]
    language: Option<String>,
}

#[derive(Deserialize)]
struct Speak {
    text: String,
    /// The model that speaks, as `provider/model`.
    model: String,
    #[serde(default)]
    voice: String,
}

/// The model's input for a call so far, checked against the limits.
fn conversation(turns: &[Turn]) -> Result<Vec<Item>> {
    ensure!(
        !turns.is_empty() && turns.len() <= MAX_TURNS,
        "A call so far is 1 to {MAX_TURNS} entries"
    );
    let size: usize = turns
        .iter()
        .map(|turn| match turn {
            Turn::User { text } | Turn::Assistant { text } => text.len(),
            Turn::Call {
                id,
                name,
                arguments,
            } => id.len() + name.len() + arguments.len(),
            Turn::Result { id, output } => id.len() + output.len(),
        })
        .sum();
    ensure!(
        size <= MAX_TEXT,
        "A call so far holds at most {} KiB of text",
        MAX_TEXT / 1024
    );
    Ok(turns
        .iter()
        .map(|turn| match turn {
            Turn::User { text } => Item::user_text(text),
            Turn::Assistant { text } => Item::Message(Message {
                kind: MessageTag::Message,
                role: Role::Assistant,
                content: vec![Content::output_text(text)],
                phase: None,
                native_step: None,
                id: None,
            }),
            Turn::Call {
                id,
                name,
                arguments,
            } => Item::FunctionCall(FunctionCall {
                kind: FunctionCallTag::FunctionCall,
                call_id: id.clone(),
                name: name.clone(),
                arguments: if arguments.trim().is_empty() {
                    "{}".to_owned()
                } else {
                    arguments.clone()
                },
                native_step: None,
                id: None,
            }),
            Turn::Result { id, output } => Item::FunctionCallOutput(FunctionCallOutput {
                kind: FunctionCallOutputTag::FunctionCallOutput,
                call_id: id.clone(),
                output: output.clone(),
                is_error: false,
                capture: None,
                exit_code: None,
            }),
        })
        .collect())
}

/// What the talking model answered: its words, and the tools it called.
pub(crate) fn answer_of(items: &[Item]) -> Value {
    let text = items
        .iter()
        .filter_map(Item::assistant_text)
        .collect::<Vec<_>>()
        .join(" ");
    let calls: Vec<Value> = items
        .iter()
        .filter_map(|item| match item {
            Item::FunctionCall(call) => Some(json!({
                "id": call.call_id,
                "name": call.name,
                "arguments": call.arguments,
            })),
            _ => None,
        })
        .collect();
    json!({"text": text.trim(), "calls": calls})
}

/// The talking model of a call with thread `thread`: `wanted`, or the
/// thread's own model.
fn talking_model(core: &Core, thread: &str, wanted: &str) -> Result<String> {
    let model = if wanted.trim().is_empty() {
        core.state.store.lock().thread(thread)?.model
    } else {
        wanted.trim().to_owned()
    };
    ensure!(!model.trim().is_empty(), "Pick a model to talk on calls");
    let config = core.state.config.lock();
    let (provider, _) = crate::provider::split(&config.providers, &model)
        .with_context(|| format!("{model} is not one of your models"))?;
    ensure!(
        provider.api != Api::ClaudeCode,
        "Claude Code cannot talk on a call; pick another model to talk"
    );
    Ok(model)
}

/// Answers the call so far in `input.turns` with the talking model, for a
/// call with thread `thread`: `{text, calls: [{id, name, arguments}], model}`.
pub(crate) async fn voice_talk(core: &Core, thread: &str, input: &Value) -> Result<Value> {
    let talk: Talk = serde_json::from_value(input.clone())
        .context("A call's turn is {turns: [{role, …}], model?}")?;
    let input = conversation(&talk.turns)?;
    let model = talking_model(core, thread, &talk.model)?;
    let request = river_pilot_harness::responses::Request {
        model: model.clone(),
        instructions: format!("{}\n\n{SPOKEN}", crate::voice_call::INSTRUCTIONS),
        input,
        tools: crate::voice_call::tools(),
        effort: None,
        thread: None,
        tools_read_only: false,
        force_tools_none: false,
        web_search: None,
    };
    let client = crate::providers::RoutedClient::new(core.clone()).with_thread(thread);
    let (sink, mut drain) = tokio::sync::mpsc::channel(64);
    let answered = tokio::time::timeout(TALK_TIMEOUT, async {
        let (completion, ()) = tokio::join!(
            river_pilot_harness::ResponsesClient::stream(&client, &request, sink),
            async { while drain.recv().await.is_some() {} }
        );
        completion
    })
    .await
    .map_err(|_| {
        anyhow::anyhow!(
            "{model} took more than {}s to answer on the call",
            TALK_TIMEOUT.as_secs()
        )
    })??;
    let mut answer = answer_of(&answered.items);
    answer["model"] = json!(model);
    Ok(answer)
}

/// The provider and model of `reference` (`provider/model`) for a call's
/// `part` ("listening" or "speaking"): any provider with an OpenAI-style
/// audio API, which a signed-in account or Claude Code is not.
pub(crate) fn audio_route(
    providers: &[Provider],
    reference: &str,
    part: &str,
) -> Result<(Provider, String)> {
    let (provider, model) = crate::provider::split(providers, reference.trim())
        .with_context(|| format!("{reference} is not one of your providers' models"))?;
    ensure!(
        provider.api != Api::ClaudeCode && provider.account().is_none(),
        "{} cannot do a call's {part}; pick another provider for it",
        provider.display_name()
    );
    ensure!(
        !model.chars().any(char::is_control),
        "A model's name has no control characters"
    );
    Ok((provider.clone(), model.to_owned()))
}

const BOUNDARY: &str = "river-pilot-voice-recording";

/// The form a transcription is asked for with: the recording and the fields
/// that go with it, as `multipart/form-data` with [`BOUNDARY`].
pub(crate) fn transcription_form(
    audio: &[u8],
    mime: &str,
    model: &str,
    language: Option<&str>,
) -> Vec<u8> {
    let kind = mime.split(';').next().unwrap_or_default().trim();
    let extension = match kind {
        "audio/webm" => "webm",
        "audio/mp4" | "audio/m4a" | "audio/x-m4a" => "m4a",
        "audio/mpeg" => "mp3",
        "audio/ogg" => "ogg",
        "audio/flac" => "flac",
        _ => "wav",
    };
    let kind = if kind.starts_with("audio/") && !kind.contains(['"', '\r', '\n']) {
        kind
    } else {
        "audio/wav"
    };
    let mut body = Vec::with_capacity(audio.len() + 512);
    body.extend_from_slice(
        format!(
            "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"speech.{extension}\"\r\nContent-Type: {kind}\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(audio);
    body.extend_from_slice(b"\r\n");
    let language = language
        .map(str::trim)
        .filter(|code| {
            (2..=3).contains(&code.len()) && code.chars().all(|c| c.is_ascii_alphabetic())
        })
        .map(str::to_ascii_lowercase);
    let fields = [
        Some(("model", model.to_owned())),
        Some(("response_format", "json".to_owned())),
        language.map(|code| ("language", code)),
    ];
    for (name, value) in fields.into_iter().flatten() {
        body.extend_from_slice(
            format!(
                "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
            )
            .as_bytes(),
        );
    }
    body.extend_from_slice(format!("--{BOUNDARY}--\r\n").as_bytes());
    body
}

fn client(timeout: Duration) -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}

fn authorizer(core: &Core, provider: &Provider) -> Result<Authorizer> {
    let session: Option<std::sync::Arc<dyn SessionAuth>> = provider
        .account()
        .and_then(|name| core.state.catalog.accounts.get(name))
        .map(|account| account as std::sync::Arc<dyn SessionAuth>);
    Ok(Authorizer::new(provider.endpoint())?.with_session(session))
}

/// What a provider said when it refused, without secrets, briefly.
fn refusal(provider: &Provider, what: &str, status: reqwest::StatusCode, body: &str) -> String {
    let detail = crate::credentials::scrub(body.trim());
    let detail: String = detail.chars().take(400).collect();
    format!(
        "{} refused to {what} ({status}){}",
        provider.display_name(),
        if detail.is_empty() {
            String::new()
        } else {
            format!(": {detail}")
        }
    )
}

/// Writes down the recording in `input` with the provider's model:
/// `{text}`.
pub(crate) async fn voice_transcribe(core: &Core, input: &Value) -> Result<Value> {
    let ask: Transcribe = serde_json::from_value(input.clone())
        .context("A recording is {audio, mime?, model, language?}")?;
    ensure!(
        ask.audio.len() <= MAX_AUDIO / 3 * 4 + 4,
        "A recording is at most {} MiB",
        MAX_AUDIO / 1024 / 1024
    );
    let audio = base64::engine::general_purpose::STANDARD
        .decode(ask.audio.trim())
        .context("The recording is not base64")?;
    ensure!(!audio.is_empty(), "The recording is empty");
    let providers = core.state.config.lock().providers.clone();
    let (provider, model) = audio_route(&providers, &ask.model, "listening")?;
    let url = format!(
        "{}/audio/transcriptions",
        provider.base_url.trim_end_matches('/')
    );
    let client = client(AUDIO_TIMEOUT)?;
    let authorizer = authorizer(core, &provider)?;
    let form = transcription_form(&audio, &ask.mime, &model, ask.language.as_deref());
    let sent = authorizer
        .send(
            "Transcription",
            || {
                client
                    .post(&url)
                    .header(
                        reqwest::header::CONTENT_TYPE,
                        format!("multipart/form-data; boundary={BOUNDARY}"),
                    )
                    .body(form.clone())
            },
            None,
        )
        .await
        .map_err(|error| anyhow::anyhow!("{error}"))?;
    let response = sent.response;
    let status = response.status();
    let body = response.text().await.context("Reading the transcription")?;
    if !status.is_success() {
        bail!(refusal(&provider, "write down speech", status, &body));
    }
    let text = serde_json::from_str::<Value>(&body)
        .ok()
        .and_then(|value| value.get("text").and_then(Value::as_str).map(str::to_owned))
        .unwrap_or_else(|| body.trim().to_owned());
    Ok(json!({"text": text.trim()}))
}

/// Reads `input.text` out with the provider's model: `{audio, mime}`, the
/// speech as base64 MP3.
pub(crate) async fn voice_speak(core: &Core, input: &Value) -> Result<Value> {
    let ask: Speak =
        serde_json::from_value(input.clone()).context("Speech is {text, model, voice?}")?;
    let text = ask.text.trim();
    ensure!(!text.is_empty(), "Nothing to say");
    ensure!(
        text.chars().count() <= MAX_SPEECH,
        "At most {MAX_SPEECH} characters are read out at once"
    );
    let providers = core.state.config.lock().providers.clone();
    let (provider, model) = audio_route(&providers, &ask.model, "speaking")?;
    let url = format!("{}/audio/speech", provider.base_url.trim_end_matches('/'));
    let mut body = json!({"model": model, "input": text, "response_format": "mp3"});
    if !ask.voice.trim().is_empty() {
        body["voice"] = json!(ask.voice.trim());
    }
    let client = client(AUDIO_TIMEOUT)?;
    let authorizer = authorizer(core, &provider)?;
    let sent = authorizer
        .send("Speech", || client.post(&url).json(&body), None)
        .await
        .map_err(|error| anyhow::anyhow!("{error}"))?;
    let response = sent.response;
    let status = response.status();
    let mime = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("audio/mpeg")
        .to_owned();
    let bytes = response.bytes().await.context("Reading the speech")?;
    if !status.is_success() {
        bail!(refusal(
            &provider,
            "speak",
            status,
            &String::from_utf8_lossy(&bytes)
        ));
    }
    ensure!(
        mime.starts_with("audio/") || mime.starts_with("application/octet-stream"),
        "{} answered with {mime}, not speech",
        provider.display_name()
    );
    Ok(json!({
        "audio": base64::engine::general_purpose::STANDARD.encode(&bytes),
        "mime": if mime.starts_with("audio/") { mime } else { "audio/mpeg".to_owned() },
    }))
}

#[cfg(test)]
#[path = "voice_parts_tests.rs"]
mod tests;
