use river_pilot_harness::Credential;
use serde_json::json;

use super::*;
use crate::provider::preset;

fn openai(credential: Credential) -> Provider {
    Provider {
        preset: "openai".into(),
        credential,
        ..preset("openai").unwrap().providers[0].clone()
    }
}

fn chatgpt() -> Option<Provider> {
    preset("chatgpt").map(|found| Provider {
        preset: "chatgpt".into(),
        ..found.providers[0].clone()
    })
}

#[test]
fn a_signed_in_chatgpt_account_comes_before_an_api_key() {
    let Some(chatgpt) = chatgpt() else { return };
    let providers = vec![openai(Credential::Token("sk-test".into())), chatgpt];
    let (provider, wire) = pick_route(&providers, |_| true).unwrap();
    assert_eq!((provider.preset.as_str(), wire), ("chatgpt", Wire::Live));
    let (provider, wire) = pick_route(&providers, |_| false).unwrap();
    assert_eq!((provider.preset.as_str(), wire), ("openai", Wire::Realtime));
}

#[test]
fn an_openai_provider_without_a_key_opens_no_call() {
    let providers = vec![
        openai(Credential::None),
        openai(Credential::Env("RIVER_PILOT_VOICE_TEST_UNSET".into())),
    ];
    assert!(pick_route(&providers, |_| true).is_none());
    assert!(pick_route(&[], |_| true).is_none());
}

#[test]
fn the_realtime_session_hands_work_over_with_two_tools() {
    let session = realtime_session(REALTIME_MODEL);
    assert_eq!(session["type"], "realtime");
    assert_eq!(session["model"], REALTIME_MODEL);
    assert_eq!(session["audio"]["output"]["voice"], VOICE);
    assert_eq!(
        session["audio"]["input"]["turn_detection"]["interrupt_response"],
        true
    );
    let tools: Vec<_> = session["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert_eq!(tools, [ASK_TOOL, SILENCE_TOOL]);
    assert_eq!(
        session["tools"][0]["parameters"]["required"],
        json!(["request"])
    );
}

#[test]
fn the_live_session_delegates_to_the_window() {
    let session = live_session();
    assert_eq!(session["delegation"], json!({"type": "client"}));
    assert!(
        session["instructions"]
            .as_str()
            .unwrap()
            .contains("[CHIEF]")
    );
}

#[test]
fn the_call_request_is_a_form_with_the_offer_and_the_session() {
    let body =
        String::from_utf8(multipart("v=0\r\no=- 1 1 IN IP4 0.0.0.0", &json!({"a": 1}))).unwrap();
    assert!(body.starts_with(&format!("--{BOUNDARY}\r\n")));
    assert!(body.contains(
        "name=\"sdp\"\r\nContent-Type: application/sdp\r\n\r\nv=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n"
    ));
    assert!(
        body.contains("name=\"session\"\r\nContent-Type: application/json\r\n\r\n{\"a\":1}\r\n")
    );
    assert!(body.ends_with(&format!("--{BOUNDARY}--\r\n")));
}

#[test]
fn the_call_id_is_the_last_part_of_the_location() {
    assert_eq!(
        call_id(Some("/v1/realtime/calls/rtc_123")).as_deref(),
        Some("rtc_123")
    );
    assert_eq!(
        call_id(Some("https://api.openai.com/v1/realtime/calls/rtc_9/?x=1")).as_deref(),
        Some("rtc_9")
    );
    assert_eq!(call_id(Some("")), None);
    assert_eq!(call_id(None), None);
}

#[test]
fn a_picked_provider_holds_the_call_on_its_own_realtime_server() {
    let local = Provider {
        id: "local".into(),
        ..preset("custom").unwrap().providers[0].clone()
    };
    let providers = vec![openai(Credential::Token("sk-test".into())), local];
    let (provider, wire) = chosen_route(&providers, "local", |_| false).unwrap();
    assert_eq!((provider.id.as_str(), wire), ("local", Wire::Realtime));
    assert!(chosen_route(&providers, "nobody", |_| true).is_err());
    if let Some(chatgpt) = chatgpt() {
        let id = chatgpt.id.clone();
        let providers = vec![chatgpt];
        assert!(chosen_route(&providers, &id, |_| false).is_err());
        if providers[0].account().is_some() {
            assert_eq!(
                chosen_route(&providers, &id, |_| true).unwrap().1,
                Wire::Live
            );
        }
    }
}
