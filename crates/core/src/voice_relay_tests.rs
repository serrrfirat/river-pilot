use futures_util::{SinkExt, StreamExt};
use river_pilot_harness::Credential;
use serde_json::json;
use tokio_tungstenite::tungstenite::Message;

use super::*;
use crate::provider::preset;

fn provider(id: &str, preset_name: &str, base_url: &str) -> Provider {
    Provider {
        id: id.into(),
        preset: preset_name.into(),
        base_url: base_url.into(),
        credential: Credential::Token("sk-test".into()),
        ..preset(preset_name).unwrap().providers[0].clone()
    }
}

#[test]
fn each_provider_has_its_realtime_socket() {
    let openrouter = provider("openrouter", "openrouter", "https://openrouter.ai/api/v1");
    assert_eq!(
        upstream_url(&openrouter, "x-ai/grok-voice").unwrap(),
        "wss://openrouter.ai/api/alpha/realtime?model=x-ai%2Fgrok-voice"
    );
    let xai = provider("xai", "xai", "https://api.x.ai/v1");
    assert_eq!(
        upstream_url(&xai, "grok-voice-latest").unwrap(),
        "wss://api.x.ai/v1/realtime?model=grok-voice-latest"
    );
    let local = provider("mine", "custom", "http://127.0.0.1:8765/v1/");
    assert_eq!(
        upstream_url(&local, "local").unwrap(),
        "ws://127.0.0.1:8765/v1/realtime?model=local"
    );
    let odd = provider("odd", "custom", "ftp://example.com");
    assert!(upstream_url(&odd, "m").is_err());
}

#[test]
fn the_session_names_the_tools_and_a_voice_only_where_one_is_known() {
    let openai = session_update("gpt-realtime-2.1", "");
    assert_eq!(openai["session"]["audio"]["output"]["voice"], "marin");
    assert_eq!(openai["session"]["tools"][0]["name"], "ask_chief");
    assert_eq!(openai["session"]["audio"]["input"]["format"]["rate"], 24000);
    let grok = session_update("grok-voice-latest", "");
    assert!(grok["session"]["audio"]["output"].get("voice").is_none());
    assert_eq!(
        session_update("grok-voice-latest", "eve")["session"]["audio"]["output"]["voice"],
        "eve"
    );
}

#[test]
fn signed_in_accounts_and_claude_code_hold_no_relayed_call() {
    let mut chatgpt = provider("chatgpt", "openai", "https://chatgpt.com/backend-api/codex");
    chatgpt.credential = Credential::Session("chatgpt".into());
    let providers = vec![chatgpt, provider("xai", "xai", "https://api.x.ai/v1")];
    assert!(relay_provider(&providers, "chatgpt").is_err());
    assert!(relay_provider(&providers, "nobody").is_err());
    assert_eq!(relay_provider(&providers, "xai").unwrap().id, "xai");
}

#[tokio::test]
async fn the_relay_carries_messages_both_ways_for_the_window_only() {
    // A stand-in for the provider's socket.
    let model = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let model_port = model.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (stream, _) = model.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        socket
            .send(Message::text(
                json!({"type": "session.created"}).to_string(),
            ))
            .await
            .unwrap();
        let heard = socket.next().await.unwrap().unwrap();
        socket.send(heard).await.unwrap();
    });
    let (upstream, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{model_port}/"))
        .await
        .unwrap();
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let relay = tokio::spawn(relay(
        listener,
        "/secret".into(),
        upstream,
        WebSocketConfig::default(),
    ));
    // The wrong path is refused, and the right one still joins after it.
    assert!(
        tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}/guess"))
            .await
            .is_err()
    );
    let (mut window, _) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{port}/secret"))
        .await
        .unwrap();
    let first = window.next().await.unwrap().unwrap();
    assert!(first.to_text().unwrap().contains("session.created"));
    window
        .send(Message::text("{\"type\":\"response.create\"}"))
        .await
        .unwrap();
    let echoed = window.next().await.unwrap().unwrap();
    assert_eq!(echoed.to_text().unwrap(), "{\"type\":\"response.create\"}");
    server.await.unwrap();
    window.close(None).await.ok();
    tokio::time::timeout(Duration::from_secs(5), relay)
        .await
        .unwrap()
        .unwrap()
        .ok();
}
