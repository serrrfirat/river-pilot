use river_pilot_harness::Credential;
use serde_json::json;

use super::*;
use crate::provider::preset;

fn provider(id: &str, preset_name: &str) -> Provider {
    Provider {
        id: id.into(),
        preset: preset_name.into(),
        credential: Credential::Token("sk-test".into()),
        ..preset(preset_name).unwrap().providers[0].clone()
    }
}

fn turns(value: Value) -> Vec<Turn> {
    serde_json::from_value(value).unwrap()
}

#[test]
fn a_call_so_far_becomes_the_models_input_with_its_tool_calls() {
    let items = conversation(&turns(json!([
        {"role": "user", "text": "Why are the tests slow?"},
        {"role": "call", "id": "c1", "name": "ask_chief", "arguments": "{\"request\":\"Why are the tests slow?\"}"},
        {"role": "result", "id": "c1", "output": "The Chief has your words."},
        {"role": "assistant", "text": "On it."},
        {"role": "call", "id": "c2", "name": "remain_silent"},
    ])))
    .unwrap();
    assert_eq!(items.len(), 5);
    assert!(
        matches!(&items[1], Item::FunctionCall(call) if call.call_id == "c1" && call.name == "ask_chief")
    );
    assert!(matches!(&items[2], Item::FunctionCallOutput(out) if out.call_id == "c1"));
    assert_eq!(items[3].assistant_text().as_deref(), Some("On it."));
    assert!(matches!(&items[4], Item::FunctionCall(call) if call.arguments == "{}"));
}

#[test]
fn a_call_so_far_is_held_to_its_limits() {
    assert!(conversation(&[]).is_err());
    let long = "x".repeat(MAX_TEXT + 1);
    assert!(conversation(&turns(json!([{"role": "user", "text": long}]))).is_err());
    let many: Vec<Value> = (0..=MAX_TURNS)
        .map(|_| json!({"role": "user", "text": "hi"}))
        .collect();
    assert!(conversation(&turns(Value::Array(many))).is_err());
    assert!(serde_json::from_value::<Vec<Turn>>(json!([{"role": "system", "text": "x"}])).is_err());
}

#[test]
fn the_answer_holds_the_words_and_the_tool_calls() {
    let items = vec![
        Item::Message(Message {
            kind: MessageTag::Message,
            role: Role::Assistant,
            content: vec![Content::output_text("On it.")],
            phase: None,
            native_step: None,
            id: None,
        }),
        Item::FunctionCall(FunctionCall {
            kind: FunctionCallTag::FunctionCall,
            call_id: "c9".into(),
            name: "ask_chief".into(),
            arguments: "{\"request\":\"ship it\"}".into(),
            native_step: None,
            id: None,
        }),
    ];
    let answer = answer_of(&items);
    assert_eq!(answer["text"], "On it.");
    assert_eq!(answer["calls"][0]["id"], "c9");
    assert_eq!(answer["calls"][0]["name"], "ask_chief");
}

#[test]
fn listening_and_speaking_go_to_a_providers_audio_api() {
    let providers = vec![
        provider("openrouter", "openrouter"),
        provider("local", "custom"),
    ];
    let (found, model) = audio_route(
        &providers,
        "openrouter/openai/whisper-large-v3",
        "listening",
    )
    .unwrap();
    assert_eq!(
        (found.id.as_str(), model.as_str()),
        ("openrouter", "openai/whisper-large-v3")
    );
    let (found, model) = audio_route(&providers, "local/kokoro", "speaking").unwrap();
    assert_eq!((found.id.as_str(), model.as_str()), ("local", "kokoro"));
    assert!(audio_route(&providers, "nobody/whisper", "listening").is_err());
    assert!(audio_route(&providers, "local/bad\r\nname", "listening").is_err());
}

#[test]
fn a_signed_in_account_or_claude_code_has_no_audio_api() {
    let mut signed_in = provider("chatgpt", "openai");
    signed_in.credential = Credential::Session("chatgpt".into());
    let mut providers = vec![signed_in];
    if let Some(found) = preset("claude-code") {
        providers.push(Provider {
            id: "claude-code".into(),
            ..found.providers[0].clone()
        });
    }
    assert!(audio_route(&providers, "chatgpt/gpt-4o-mini-transcribe", "listening").is_err());
    assert!(audio_route(&providers, "claude-code/sonnet", "speaking").is_err());
}

#[test]
fn the_recording_goes_as_a_form_with_its_model_and_language() {
    let form = transcription_form(b"RIFFdata", "audio/wav", "whisper-1", Some("EN"));
    let text = String::from_utf8_lossy(&form);
    assert!(text.contains("name=\"file\"; filename=\"speech.wav\"\r\nContent-Type: audio/wav"));
    assert!(text.contains("RIFFdata\r\n"));
    assert!(text.contains("name=\"model\"\r\n\r\nwhisper-1\r\n"));
    assert!(text.contains("name=\"language\"\r\n\r\nen\r\n"));
    assert!(text.ends_with(&format!("--{BOUNDARY}--\r\n")));
    let odd = transcription_form(b"x", "text/html\r\nX: y", "m", Some("english!"));
    let odd = String::from_utf8_lossy(&odd);
    assert!(odd.contains("Content-Type: audio/wav"));
    assert!(!odd.contains("name=\"language\""));
}
