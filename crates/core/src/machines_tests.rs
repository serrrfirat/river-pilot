use serde_json::json;

use super::machines::{Endpoint, acts};
use crate::{action::Action, session::Request};

const ID: &str = "ae58ff8833241ac82d6ff7611046ed67b5072d142c588d0063e942d9a75502b6";

fn act(action: serde_json::Value) -> Request {
    Request::Act {
        action: serde_json::from_value::<Action>(action).unwrap(),
    }
}

#[test]
fn reads_what_the_machine_answered() {
    let answer = json!({
        "linked": true,
        "endpoint": {
            "id": ID,
            "homeRelay": "https://relay.example/",
            "relays": [
                {"url": "https://relay.example/", "state": "connected"},
                {"url": "https://other.example/", "state": "connecting"},
            ],
            "addrs": ["203.0.113.4:4433"],
        },
    });
    let endpoint = Endpoint::parse(&answer).unwrap();
    assert_eq!(endpoint.id, ID);
    assert_eq!(
        endpoint.relays,
        ["https://relay.example/", "https://other.example/"]
    );
    assert_eq!(endpoint.addrs, ["203.0.113.4:4433"]);

    let mut refused = answer.clone();
    refused["linked"] = json!(false);
    assert!(Endpoint::parse(&refused).is_err());
    let mut unready = answer;
    unready["endpoint"] = json!({"state": "starting"});
    assert!(Endpoint::parse(&unready).is_err());
}

#[test]
fn only_what_changes_something_wakes_a_machine() {
    let send = act(json!({"action": "send", "id": "t", "prompt": "Go on"}));
    assert!(acts(&send));
    assert!(acts(&Request::Workflow {
        operation: "create".into(),
        input: Some(json!({})),
        thread_id: "t".into(),
    }));
    assert!(!acts(&act(json!({"action": "select_thread", "id": "t"}))));
    assert!(!acts(&act(json!({
        "action": "set_unread", "id": "t", "unread": false
    }))));
    let runs = |operation: &str| {
        acts(&Request::Workflow {
            operation: operation.into(),
            input: Some(json!({})),
            thread_id: "t".into(),
        })
    };
    // An answer is safe to repeat, and still work for the thread that asked.
    assert!(runs("answer_question"));
    assert!(!runs("details"));
    assert!(!runs("refresh_prs"));
}
