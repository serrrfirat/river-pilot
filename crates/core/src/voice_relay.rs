//! A realtime voice call over WebSocket, for the providers that hold them
//! only that way: OpenRouter's realtime models (gpt-realtime, Grok Voice,
//! Qwen, Gemini Live), xAI's Grok Voice, Azure, and servers the user runs
//! (Hugging Face's speech-to-speech, Speaches). A browser cannot set an
//! `Authorization` header on a WebSocket, and keys never reach the window,
//! so the call is relayed: here the provider's socket is opened with its
//! key, and the window connects to a one-time socket on loopback that
//! carries the call's messages both ways, untouched.
//!
//! Nothing is stored: the audio and the words pass through, and the relay
//! ends when either side closes.

use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::{
    connect_async_with_config,
    tungstenite::{
        Message,
        client::IntoClientRequest,
        handshake::server::{Request, Response},
        http::{HeaderValue, StatusCode},
        protocol::WebSocketConfig,
    },
};

use crate::{
    app::Core,
    provider::{Api, Provider},
    voice_call::{INSTRUCTIONS, tools},
};

/// Longest the provider takes to accept the call.
pub const TIMEOUT: Duration = Duration::from_secs(20);
/// Longest the window takes to connect to the relay once it is open.
pub const ATTACH: Duration = Duration::from_secs(20);
/// Largest message either side sends: audio arrives in small chunks.
const MAX_MESSAGE: usize = 8 * 1024 * 1024;
/// The voice an OpenAI model speaks with when none is picked.
const OPENAI_VOICE: &str = "marin";

#[derive(Deserialize)]
struct Open {
    provider: String,
    model: String,
    #[serde(default)]
    voice: String,
}

/// The provider's realtime socket for `model`: OpenRouter's alpha endpoint,
/// else `{base}/realtime?model=…` with `ws` for `http`.
pub(crate) fn upstream_url(provider: &Provider, model: &str) -> Result<String> {
    let mut url = if provider.preset == "openrouter" {
        reqwest::Url::parse("wss://openrouter.ai/api/alpha/realtime")?
    } else {
        let base = provider.base_url.trim_end_matches('/');
        let mut url = reqwest::Url::parse(&format!("{base}/realtime"))
            .with_context(|| format!("{} has no usable address", provider.display_name()))?;
        let scheme = match url.scheme() {
            "https" | "wss" => "wss",
            "http" | "ws" => "ws",
            other => bail!("{other} addresses cannot hold a voice call"),
        };
        url.set_scheme(scheme)
            .map_err(|()| anyhow::anyhow!("{} has no usable address", provider.display_name()))?;
        url
    };
    url.query_pairs_mut().append_pair("model", model);
    Ok(url.into())
}

/// What the model is told as the call opens, on the Realtime API's terms:
/// who it is, its two tools, server-side turns, and 24 kHz PCM both ways.
pub(crate) fn session_update(model: &str, voice: &str) -> Value {
    let voice = if voice.trim().is_empty() {
        let openai = model.starts_with("gpt-") || model.starts_with("openai/gpt-");
        openai.then_some(OPENAI_VOICE)
    } else {
        Some(voice.trim())
    };
    let mut output = json!({"format": {"type": "audio/pcm", "rate": 24000}});
    if let Some(voice) = voice {
        output["voice"] = json!(voice);
    }
    json!({
        "type": "session.update",
        "session": {
            "type": "realtime",
            "model": model,
            "instructions": INSTRUCTIONS,
            "output_modalities": ["audio"],
            "audio": {
                "input": {
                    "format": {"type": "audio/pcm", "rate": 24000},
                    "turn_detection": {
                        "type": "server_vad",
                        "silence_duration_ms": 500,
                        "interrupt_response": true,
                        "create_response": true,
                    },
                    "transcription": {"model": "gpt-4o-mini-transcribe"},
                },
                "output": output,
            },
            "tools": tools(),
            "tool_choice": "auto",
        },
    })
}

/// The provider `id` for a call over WebSocket: one with a key, or a server
/// that needs none; never Claude Code or a signed-in account.
pub(crate) fn relay_provider(providers: &[Provider], id: &str) -> Result<Provider> {
    let provider = providers
        .iter()
        .find(|provider| provider.id == id)
        .with_context(|| format!("The voice provider {id:?} is not among your providers"))?;
    ensure!(
        provider.api != Api::ClaudeCode && provider.account().is_none(),
        "{} has no voice calls; pick another voice provider",
        provider.display_name()
    );
    Ok(provider.clone())
}

/// The header that carries `key` for `provider`.
fn auth_header(provider: &Provider, key: &str) -> Result<(&'static str, HeaderValue)> {
    let (name, value) = match provider.auth {
        river_pilot_harness::AuthScheme::Bearer => ("authorization", format!("Bearer {key}")),
        river_pilot_harness::AuthScheme::ApiKey => ("x-api-key", key.to_owned()),
        river_pilot_harness::AuthScheme::GoogApiKey => ("x-goog-api-key", key.to_owned()),
    };
    let mut value = HeaderValue::from_str(&value).context("The provider's key")?;
    value.set_sensitive(true);
    Ok((name, value))
}

/// Opens a realtime call with `input.provider`'s `input.model` over its
/// WebSocket, and a one-time socket on loopback for the window to carry it:
/// `{url, via, model}`.
pub(crate) async fn open_voice_relay(core: &Core, thread: &str, input: &Value) -> Result<Value> {
    let open: Open = serde_json::from_value(input.clone())
        .context("A relayed call is {provider, model, voice?}")?;
    let model = open.model.trim();
    ensure!(
        !model.is_empty() && !model.chars().any(char::is_control),
        "Name the realtime model to call"
    );
    core.state
        .store
        .lock()
        .find_thread(thread)?
        .context("Thread not found")?;
    let providers = core.state.config.lock().providers.clone();
    let provider = relay_provider(&providers, &open.provider)?;
    let mut request = upstream_url(&provider, model)?
        .into_client_request()
        .context("The provider's realtime address")?;
    if let Some(key) = provider.credential.key()? {
        let (name, value) = auth_header(&provider, &key)?;
        request.headers_mut().insert(name, value);
    }
    let config = WebSocketConfig::default()
        .max_frame_size(Some(MAX_MESSAGE))
        .max_message_size(Some(MAX_MESSAGE));
    let (mut upstream, _) = tokio::time::timeout(
        TIMEOUT,
        connect_async_with_config(request, Some(config), false),
    )
    .await
    .map_err(|_| {
        anyhow::anyhow!(
            "{} did not answer the voice call in {}s",
            provider.display_name(),
            TIMEOUT.as_secs()
        )
    })?
    .map_err(|error| refusal(&provider, &error))?;
    upstream
        .send(Message::text(
            session_update(model, &open.voice).to_string(),
        ))
        .await
        .context("Opening the voice session")?;

    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .context("Opening the call's loopback socket")?;
    let port = listener.local_addr()?.port();
    let token = uuid::Uuid::new_v4().simple().to_string();
    let path = format!("/{token}");
    tokio::spawn(async move {
        if let Err(error) = relay(listener, path, upstream, config).await {
            tracing::debug!("voice relay ended: {error:#}");
        }
    });
    Ok(json!({
        "url": format!("ws://127.0.0.1:{port}/{token}"),
        "via": provider.display_name(),
        "model": model,
    }))
}

/// What the provider said when it refused the socket, without secrets.
fn refusal(provider: &Provider, error: &tokio_tungstenite::tungstenite::Error) -> anyhow::Error {
    use tokio_tungstenite::tungstenite::Error;
    let detail = match error {
        Error::Http(response) => {
            let body = response
                .body()
                .as_deref()
                .map(String::from_utf8_lossy)
                .unwrap_or_default();
            let body: String = crate::credentials::scrub(body.trim())
                .chars()
                .take(400)
                .collect();
            format!(
                "({}){}",
                response.status(),
                if body.is_empty() {
                    String::new()
                } else {
                    format!(": {body}")
                }
            )
        }
        other => format!(": {}", crate::credentials::scrub(&other.to_string())),
    };
    anyhow::anyhow!(
        "{} refused the voice call {detail}",
        provider.display_name()
    )
}

/// Waits for the window on `listener` at `path`, then carries messages both
/// ways until either side closes.
// The handshake's refusal is the library's own large type.
#[allow(clippy::result_large_err)]
async fn relay<S>(
    listener: TcpListener,
    path: String,
    mut upstream: tokio_tungstenite::WebSocketStream<S>,
    config: WebSocketConfig,
) -> Result<()>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let accepted = tokio::time::timeout(ATTACH, async {
        loop {
            let (stream, peer) = listener.accept().await?;
            if !peer.ip().is_loopback() {
                continue;
            }
            let wanted = path.clone();
            let only_ours = move |request: &Request, response: Response| {
                if request.uri().path() == wanted {
                    Ok(response)
                } else {
                    let mut refused = tokio_tungstenite::tungstenite::http::Response::new(None);
                    *refused.status_mut() = StatusCode::NOT_FOUND;
                    Err(refused)
                }
            };
            if let Ok(socket) =
                tokio_tungstenite::accept_hdr_async_with_config(stream, only_ours, Some(config))
                    .await
            {
                return anyhow::Ok(socket);
            }
        }
    })
    .await;
    // One window, once: nothing else may join the call.
    drop(listener);
    let mut window = match accepted {
        Ok(socket) => socket?,
        Err(_) => {
            let _ = upstream.close(None).await;
            bail!("the window did not join the call");
        }
    };
    loop {
        tokio::select! {
            from_window = window.next() => match from_window {
                Some(Ok(message @ (Message::Text(_) | Message::Binary(_)))) => upstream.send(message).await?,
                Some(Ok(Message::Close(_))) | None => break,
                Some(Ok(_)) => {}
                Some(Err(error)) => return Err(error.into()),
            },
            from_model = upstream.next() => match from_model {
                Some(Ok(message @ (Message::Text(_) | Message::Binary(_)))) => window.send(message).await?,
                Some(Ok(Message::Close(frame))) => {
                    let _ = window.send(Message::Close(frame)).await;
                    break;
                }
                None => break,
                Some(Ok(_)) => {}
                Some(Err(error)) => {
                    let _ = window.close(None).await;
                    return Err(error.into());
                }
            },
        }
    }
    let _ = upstream.close(None).await;
    let _ = window.close(None).await;
    Ok(())
}

#[cfg(test)]
#[path = "voice_relay_tests.rs"]
mod tests;
