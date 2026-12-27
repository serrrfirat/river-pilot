//! `claude_code` against a stand-in `claude`: a shell script that answers
//! each stream-json message it reads with a recorded stream.

use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use tokio::sync::mpsc;

use crate::{
    claude_code::{self, Mcp, McpSource, Settings, SignedIn},
    coordinator::{Event, Input, Status},
    item::{Content, Item, Role},
};

/// A turn that reads a file with a tool, then answers: what Claude Code
/// streams with `--include-partial-messages`, one record per content block.
const TURN: &str = r#"{"type":"system","subtype":"init","cwd":"/w","session_id":"s","tools":["Bash","Read"],"model":"claude-opus","parent_tool_use_id":null}
{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_1","role":"assistant","content":[]}},"parent_tool_use_id":null,"session_id":"s"}
{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}},"parent_tool_use_id":null,"session_id":"s"}
{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Reading "}},"parent_tool_use_id":null,"session_id":"s"}
{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"it."}},"parent_tool_use_id":null,"session_id":"s"}
{"type":"assistant","message":{"id":"msg_1","role":"assistant","content":[{"type":"text","text":"Reading it."}],"usage":{"input_tokens":10,"cache_read_input_tokens":100,"output_tokens":5}},"parent_tool_use_id":null,"session_id":"s"}
{"type":"assistant","message":{"id":"msg_1","role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"Read","input":{"file_path":"/w/a.txt"}}],"usage":{"input_tokens":10,"cache_read_input_tokens":100,"output_tokens":20}},"parent_tool_use_id":null,"session_id":"s"}
{"type":"assistant","message":{"id":"msg_sub","role":"assistant","content":[{"type":"text","text":"a subagent's own words"}]},"parent_tool_use_id":"toolu_1","session_id":"s"}
{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":[{"type":"text","text":"hello"}]}]},"parent_tool_use_id":null,"session_id":"s"}
{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_2","role":"assistant","content":[]}},"parent_tool_use_id":null,"session_id":"s"}
{"type":"assistant","message":{"id":"msg_2","role":"assistant","content":[{"type":"text","text":"It says hello."}],"usage":{"input_tokens":12,"cache_read_input_tokens":130,"output_tokens":6}},"parent_tool_use_id":null,"session_id":"s"}
{"type":"result","subtype":"success","is_error":false,"result":"It says hello.","session_id":"s","num_turns":2}
"#;

/// What Claude Code 2.1 streams when it is not signed in, as recorded,
/// trimmed to the fields read.
const SIGNED_OUT: &str = r#"{"type":"system","subtype":"init","cwd":"/w","session_id":"s","tools":["Bash"]}
{"type":"assistant","message":{"id":"61959ae5-437f-4a8b-b38c-9d24c693c9fc","model":"<synthetic>","role":"assistant","content":[{"type":"text","text":"Not logged in · Please run /login"}]},"parent_tool_use_id":null,"session_id":"s","error":"authentication_failed","is_api_error_message":true}
{"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login","session_id":"s","num_turns":1}
"#;

struct Fake {
    _dir: tempfile::TempDir,
    program: PathBuf,
    args: PathBuf,
    stdin: PathBuf,
    /// One line for each time the stand-in started, with the artifact
    /// switches it was started with.
    starts: PathBuf,
}

/// A `claude` that records its arguments and every line it reads, and
/// answers each line with `stream`, after `pause` when given.
fn fake(stream: &str, pause: Option<u32>) -> Fake {
    let dir = tempfile::TempDir::new().unwrap();
    let stream_file = dir.path().join("stream.jsonl");
    std::fs::write(&stream_file, stream).unwrap();
    let args = dir.path().join("args");
    let stdin = dir.path().join("stdin");
    let program = dir.path().join("claude");
    let starts = dir.path().join("starts");
    let sleep = pause.map(|s| format!("sleep {s}\n")).unwrap_or_default();
    std::fs::write(
        &program,
        format!(
            "#!/bin/sh\necho \"start ${{CLAUDE_CODE_ARTIFACT:-}}${{CLAUDE_CODE_ARTIFACT_AUTO_OPEN:-}}\" >> '{}'\nprintf '%s\\n' \"$@\" > '{}'\nwhile IFS= read -r line; do\n  printf '%s\\n' \"$line\" >> '{}'\n  {sleep}cat '{}'\ndone\n",
            starts.display(),
            args.display(),
            stdin.display(),
            stream_file.display()
        ),
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    Fake {
        _dir: dir,
        program,
        args,
        stdin,
        starts,
    }
}

fn settings(program: &Path, cwd: &Path, home: Option<PathBuf>) -> Settings {
    Settings {
        thread_id: "thread-1".to_owned(),
        cwd: cwd.to_owned(),
        program: program.display().to_string(),
        model: "opus".to_owned(),
        instructions: "Answer briefly.".to_owned(),
        read_only: false,
        keep_alive: Duration::from_secs(60),
        claude_home: home,
        artifacts: false,
        #[cfg(unix)]
        protection: None,
        mcp: None,
        provider: None,
    }
}

fn user(id: &str, text: &str) -> Input {
    Input::User {
        id: Some(id.to_owned()),
        text: text.to_owned(),
        attachments: Vec::new(),
        skills: Vec::new(),
        fold_if_silent: false,
    }
}

/// The session's events, each persist acknowledged as it comes, as the
/// owner does.
fn acked(mut events: mpsc::Receiver<Event>) -> mpsc::Receiver<Event> {
    let (tx, rx) = mpsc::channel(256);
    tokio::spawn(async move {
        while let Some(event) = events.recv().await {
            let event = match event {
                Event::Persist {
                    item,
                    replace_tool_output,
                    receipt,
                } => {
                    let _ = receipt.send(Ok(()));
                    let (dropped, _) = tokio::sync::oneshot::channel();
                    Event::Persist {
                        item,
                        replace_tool_output,
                        receipt: dropped,
                    }
                }
                event => event,
            };
            if tx.send(event).await.is_err() {
                break;
            }
        }
    });
    rx
}

/// Every event up to and including the turn's end status.
async fn turn(events: &mut mpsc::Receiver<Event>) -> Vec<Event> {
    let mut seen = Vec::new();
    loop {
        let event = tokio::time::timeout(Duration::from_secs(20), events.recv())
            .await
            .expect("an event")
            .expect("the session runs");
        let done = matches!(
            event,
            Event::Status(Status::Idle | Status::Failed | Status::Stopped)
        );
        seen.push(event);
        if done {
            return seen;
        }
    }
}

fn persisted(events: &[Event]) -> Vec<&Item> {
    events
        .iter()
        .filter_map(|event| match event {
            Event::Persist { item, .. } => Some(item),
            _ => None,
        })
        .collect()
}

fn quiet() -> (SignedIn, Arc<AtomicUsize>, Arc<AtomicUsize>) {
    let (ins, outs) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let (i, o) = (ins.clone(), outs.clone());
    let signed_in: SignedIn = Arc::new(move |signed| {
        if signed {
            i.fetch_add(1, Ordering::SeqCst);
        } else {
            o.fetch_add(1, Ordering::SeqCst);
        }
    });
    (signed_in, ins, outs)
}

#[tokio::test]
async fn a_turn_records_claude_code_s_messages_tools_and_reply() {
    let fake = fake(TURN, None);
    let cwd = tempfile::TempDir::new().unwrap();
    let (events_tx, events) = mpsc::channel(256);
    let mut events = acked(events);
    let (signed_in, ins, outs) = quiet();
    let handle = claude_code::spawn(
        settings(&fake.program, cwd.path(), None),
        Vec::new(),
        events_tx,
        signed_in,
    );
    handle.send(user("m1", "What is in a.txt?")).await.unwrap();
    let seen = turn(&mut events).await;

    let items = persisted(&seen);
    assert!(
        matches!(items[0], Item::Message(m) if m.role == Role::User && m.id.as_deref() == Some("m1"))
    );
    let Item::Message(first) = items[1] else {
        panic!("{:?}", items[1])
    };
    assert_eq!(first.id.as_deref(), Some("cc-msg_1-0"));
    assert!(matches!(&first.content[0], Content::OutputText { text, .. } if text == "Reading it."));
    assert!(
        matches!(items[2], Item::FunctionCall(c) if c.call_id == "toolu_1" && c.name == "Read" && c.arguments.contains("a.txt"))
    );
    assert!(
        matches!(items[3], Item::FunctionCallOutput(o) if o.call_id == "toolu_1" && o.output == "hello" && !o.is_error)
    );
    let Item::Message(last) = items[4] else {
        panic!("{:?}", items[4])
    };
    assert_eq!(last.id.as_deref(), Some("cc-msg_2-0"));
    assert_eq!(items.len(), 5, "a subagent's words stay out: {items:?}");

    // Streamed text lands on the item recorded whole.
    let deltas: String = seen
        .iter()
        .filter_map(|event| match event {
            Event::TextDelta { item_id, delta } if item_id == "cc-msg_1-0" => Some(delta.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(deltas, "Reading it.");
    assert!(
        seen.iter()
            .any(|e| matches!(e, Event::Accepted(id) if id == "m1"))
    );
    assert!(
        seen.iter().any(
            |e| matches!(e, Event::Delivered { input_id } if input_id.as_deref() == Some("m1"))
        )
    );
    assert!(seen.iter().any(|e| matches!(
        e,
        Event::Reply { input_id, item_id } if input_id.as_deref() == Some("m1") && item_id == "cc-msg_2-0"
    )));
    assert!(
        seen.iter()
            .any(|e| matches!(e, Event::Usage(u) if u.total_tokens == 148))
    );
    assert!(matches!(seen.last(), Some(Event::Status(Status::Idle))));
    assert!(!handle.is_busy());
    assert_eq!(
        (ins.load(Ordering::SeqCst), outs.load(Ordering::SeqCst)),
        (1, 0)
    );

    // It started a new session for the thread, with its model and
    // instructions, and read the message as stream-json.
    let args = std::fs::read_to_string(&fake.args).unwrap();
    let args: Vec<&str> = args.lines().collect();
    let session = claude_code::session_id("thread-1");
    assert!(
        args.windows(2)
            .any(|w| w == ["--session-id", session.as_str()])
    );
    assert!(args.windows(2).any(|w| w == ["--model", "opus"]));
    assert!(
        args.windows(2)
            .any(|w| w == ["--append-system-prompt", "Answer briefly."])
    );
    assert!(!args.contains(&"--permission-mode"));
    let sent: serde_json::Value =
        serde_json::from_str(std::fs::read_to_string(&fake.stdin).unwrap().trim()).unwrap();
    assert_eq!(sent["type"], "user");
    assert_eq!(sent["message"]["content"][0]["text"], "What is in a.txt?");

    // The next message goes to the same process.
    handle.send(user("m2", "Thanks")).await.unwrap();
    let seen = turn(&mut events).await;
    assert!(matches!(seen.last(), Some(Event::Status(Status::Idle))));
    assert_eq!(
        std::fs::read_to_string(&fake.stdin)
            .unwrap()
            .lines()
            .count(),
        2
    );
    handle.kill();
    tokio::time::timeout(Duration::from_secs(10), handle.exited())
        .await
        .unwrap();
}

#[tokio::test]
async fn a_signed_out_claude_code_asks_the_user_to_sign_in() {
    let fake = fake(SIGNED_OUT, None);
    let cwd = tempfile::TempDir::new().unwrap();
    let (events_tx, events) = mpsc::channel(256);
    let mut events = acked(events);
    let (signed_in, ins, outs) = quiet();
    let handle = claude_code::spawn(
        settings(&fake.program, cwd.path(), None),
        Vec::new(),
        events_tx,
        signed_in,
    );
    handle.send(user("m1", "hi")).await.unwrap();
    let seen = turn(&mut events).await;
    assert!(matches!(seen.last(), Some(Event::Status(Status::Failed))));
    assert_eq!(
        (ins.load(Ordering::SeqCst), outs.load(Ordering::SeqCst)),
        (0, 1)
    );
    // The sign-in card says it; no raw error joins the thread.
    assert!(
        !seen.iter().any(|e| matches!(e, Event::Error(_))),
        "{seen:?}"
    );
    handle.kill();
}

#[tokio::test]
async fn a_missing_claude_code_fails_the_turn_with_how_to_install_it() {
    let cwd = tempfile::TempDir::new().unwrap();
    let (events_tx, events) = mpsc::channel(256);
    let mut events = acked(events);
    let (signed_in, _, _) = quiet();
    let handle = claude_code::spawn(
        settings(&cwd.path().join("no-such-claude"), cwd.path(), None),
        Vec::new(),
        events_tx,
        signed_in,
    );
    handle.send(user("m1", "hi")).await.unwrap();
    let seen = turn(&mut events).await;
    assert!(matches!(seen.last(), Some(Event::Status(Status::Failed))));
    assert!(
        seen.iter()
            .any(|e| matches!(e, Event::Error(text) if text.contains("code.claude.com"))),
        "{seen:?}"
    );
    handle.kill();
}

#[tokio::test]
async fn stop_ends_the_running_turn_and_the_next_message_resumes() {
    let fake = fake(TURN, Some(30));
    let cwd = tempfile::TempDir::new().unwrap();
    let home = tempfile::TempDir::new().unwrap();
    let (events_tx, events) = mpsc::channel(256);
    let mut events = acked(events);
    let (signed_in, _, _) = quiet();
    let handle = claude_code::spawn(
        settings(&fake.program, cwd.path(), Some(home.path().to_owned())),
        Vec::new(),
        events_tx,
        signed_in,
    );
    handle.send(user("m1", "hi")).await.unwrap();
    // Wait for the message to reach the stand-in, then stop.
    for _ in 0..200 {
        if fake.stdin.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(handle.is_busy());
    handle.stop();
    let seen = turn(&mut events).await;
    assert!(matches!(seen.last(), Some(Event::Status(Status::Stopped))));
    assert!(!handle.is_busy());

    // Claude Code recorded the session meanwhile: the next process resumes it.
    let session = claude_code::session_id("thread-1");
    let project = home.path().join("projects").join("-w");
    std::fs::create_dir_all(&project).unwrap();
    std::fs::write(project.join(format!("{session}.jsonl")), "{}\n").unwrap();
    std::fs::remove_file(&fake.stdin).unwrap();
    handle.send(user("m2", "again")).await.unwrap();
    for _ in 0..200 {
        if fake.stdin.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let args = std::fs::read_to_string(&fake.args).unwrap();
    assert!(
        args.lines()
            .collect::<Vec<_>>()
            .windows(2)
            .any(|w| w == ["--resume", session.as_str()])
    );
    handle.kill();
}

#[test]
fn a_thread_s_session_id_is_a_stable_uuid() {
    let one = claude_code::session_id("thread-1");
    assert_eq!(one, claude_code::session_id("thread-1"));
    assert_ne!(one, claude_code::session_id("thread-2"));
    let parsed = uuid::Uuid::parse_str(&one).unwrap();
    assert_eq!(parsed.get_version_num(), 4);
}

#[test]
fn read_only_threads_start_in_plan_mode() {
    let mut settings = settings(Path::new("claude"), Path::new("/w"), None);
    settings.read_only = true;
    settings.model = "default".to_owned();
    let args = claude_code::arguments(&settings, "s", true);
    assert!(args.windows(2).any(|w| w == ["--permission-mode", "plan"]));
    assert!(args.windows(2).any(|w| w == ["--resume", "s"]));
    assert!(!args.contains(&"--model".to_owned()));
}

#[test]
fn a_thread_another_model_began_carries_its_conversation() {
    let mut answer = Item::user_text("x");
    if let Item::Message(message) = &mut answer {
        message.role = Role::Assistant;
        message.content = vec![Content::output_text("It is 4.")];
    }
    let carried =
        claude_code::carried_history(&[Item::user_text("What is 2 + 2?"), answer]).unwrap();
    assert!(carried.contains("User: What is 2 + 2?\n\nAssistant: It is 4."));
    assert_eq!(claude_code::carried_history(&[]), None);
}

#[tokio::test]
async fn a_session_that_went_on_elsewhere_is_resumed_before_the_next_message() {
    let fake = fake(TURN, None);
    let cwd = tempfile::TempDir::new().unwrap();
    let home = tempfile::TempDir::new().unwrap();
    let session = claude_code::session_id("thread-1");
    let project = home.path().join("projects").join("-w");
    std::fs::create_dir_all(&project).unwrap();
    let transcript = project.join(format!("{session}.jsonl"));
    std::fs::write(&transcript, "{}\n").unwrap();
    let (events_tx, events) = mpsc::channel(256);
    let mut events = acked(events);
    let (signed_in, _, _) = quiet();
    let handle = claude_code::spawn(
        settings(&fake.program, cwd.path(), Some(home.path().to_owned())),
        Vec::new(),
        events_tx,
        signed_in,
    );
    handle.send(user("m1", "hi")).await.unwrap();
    turn(&mut events).await;
    let args = std::fs::read_to_string(&fake.args).unwrap();
    assert!(
        args.lines()
            .collect::<Vec<_>>()
            .windows(2)
            .any(|w| w == ["--resume", session.as_str()])
    );

    // Untouched, the next message goes to the same process.
    handle.send(user("m2", "more")).await.unwrap();
    turn(&mut events).await;
    assert_eq!(
        std::fs::read_to_string(&fake.starts)
            .unwrap()
            .lines()
            .count(),
        1
    );

    // The thread's terminal went on with the session meanwhile.
    std::fs::write(&transcript, "{}\n{}\n").unwrap();
    handle.send(user("m3", "and now?")).await.unwrap();
    let seen = turn(&mut events).await;
    assert!(matches!(seen.last(), Some(Event::Status(Status::Idle))));
    assert_eq!(
        std::fs::read_to_string(&fake.starts)
            .unwrap()
            .lines()
            .count(),
        2
    );
    handle.kill();
}

#[tokio::test]
async fn claude_code_publishes_artifacts_only_once_the_user_signed_in_with_claude_for_them() {
    for (artifacts, started) in [(false, "start "), (true, "start 10")] {
        let fake = fake(TURN, None);
        let cwd = tempfile::TempDir::new().unwrap();
        let (events_tx, events) = mpsc::channel(256);
        let mut events = acked(events);
        let (signed_in, _, _) = quiet();
        let handle = claude_code::spawn(
            Settings {
                artifacts,
                ..settings(&fake.program, cwd.path(), None)
            },
            Vec::new(),
            events_tx,
            signed_in,
        );
        handle.send(user("m1", "hi")).await.unwrap();
        turn(&mut events).await;
        assert_eq!(
            std::fs::read_to_string(&fake.starts).unwrap().trim_end(),
            started.trim_end()
        );
        handle.kill();
    }
}

#[tokio::test]
async fn claude_code_gets_river_pilot_s_mcp_servers_asked_for_as_each_process_starts() {
    let first = fake(TURN, None);
    let cwd = tempfile::TempDir::new().unwrap();
    let asked = Arc::new(AtomicUsize::new(0));
    let counted = asked.clone();
    let source = McpSource::new(move || {
        counted.fetch_add(1, Ordering::SeqCst);
        Box::pin(async {
            Some(Mcp {
                config: PathBuf::from("/data/claude-code/s.mcp.json"),
                allowed_tools: vec![
                    "mcp__river-pilot__connectors".to_owned(),
                    "mcp__river-pilot__connector_read".to_owned(),
                ],
            })
        })
    });
    let (events_tx, events) = mpsc::channel(256);
    let mut events = acked(events);
    let (signed_in, _, _) = quiet();
    let handle = claude_code::spawn(
        Settings {
            mcp: Some(source),
            provider: None,
            ..settings(&first.program, cwd.path(), None)
        },
        Vec::new(),
        events_tx,
        signed_in,
    );
    handle.send(user("m1", "hi")).await.unwrap();
    turn(&mut events).await;
    let args = std::fs::read_to_string(&first.args).unwrap();
    let args: Vec<&str> = args.lines().collect();
    assert!(
        args.windows(2)
            .any(|w| w == ["--mcp-config", "/data/claude-code/s.mcp.json"])
    );
    assert!(args.windows(2).any(|w| w
        == [
            "--allowedTools",
            "mcp__river-pilot__connectors,mcp__river-pilot__connector_read"
        ]));
    // The same process takes the next message without asking again.
    handle.send(user("m2", "more")).await.unwrap();
    turn(&mut events).await;
    assert_eq!(asked.load(Ordering::SeqCst), 1);
    handle.kill();

    // With no servers to serve, Claude Code starts as before.
    let second = fake(TURN, None);
    let (events_tx, events) = mpsc::channel(256);
    let mut events = acked(events);
    let (signed_in, _, _) = quiet();
    let handle = claude_code::spawn(
        Settings {
            mcp: Some(McpSource::new(|| Box::pin(async { None }))),
            provider: None,
            ..settings(&second.program, cwd.path(), None)
        },
        Vec::new(),
        events_tx,
        signed_in,
    );
    handle.send(user("m1", "hi")).await.unwrap();
    turn(&mut events).await;
    let args = std::fs::read_to_string(&second.args).unwrap();
    assert!(!args.contains("--mcp-config"));
    assert!(!args.contains("--allowedTools"));
    handle.kill();
}

/// A turn as a current Claude Code streams it whole: its plan's limits,
/// then one message with its usage growing as it streams.
const METERED: &str = r#"{"type":"system","subtype":"init","cwd":"/w","session_id":"s","tools":["Bash"],"model":"claude-sonnet-4-5","parent_tool_use_id":null}
{"type":"rate_limit_event","rate_limit_info":{"status":"allowed_warning","resetsAt":1793930400,"utilization":0.82,"rateLimitType":"five_hour","isUsingOverage":false},"uuid":"u","session_id":"s"}
{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","rateLimitType":"seven_day"},"uuid":"u","session_id":"s"}
{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-5","role":"assistant","content":[],"usage":{"input_tokens":4,"cache_read_input_tokens":200,"cache_creation_input_tokens":30,"output_tokens":1}}},"parent_tool_use_id":null,"session_id":"s"}
{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}},"parent_tool_use_id":null,"session_id":"s"}
{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Done."}},"parent_tool_use_id":null,"session_id":"s"}
{"type":"assistant","message":{"id":"msg_1","model":"claude-sonnet-4-5","role":"assistant","content":[{"type":"text","text":"Done."}],"usage":{"input_tokens":4,"cache_read_input_tokens":200,"cache_creation_input_tokens":30,"output_tokens":2}},"parent_tool_use_id":null,"session_id":"s"}
{"type":"stream_event","event":{"type":"content_block_stop","index":0},"parent_tool_use_id":null,"session_id":"s"}
{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}},"parent_tool_use_id":null,"session_id":"s"}
{"type":"stream_event","event":{"type":"message_stop"},"parent_tool_use_id":null,"session_id":"s"}
{"type":"result","subtype":"success","is_error":false,"result":"Done.","session_id":"s","num_turns":1}
"#;

#[tokio::test]
async fn each_claude_code_message_counts_as_one_call_with_its_model_tokens_and_plan_limits() {
    let fake = fake(METERED, None);
    let cwd = tempfile::TempDir::new().unwrap();
    let (events_tx, events) = mpsc::channel(256);
    let mut events = acked(events);
    let (signed_in, _, _) = quiet();
    let handle = claude_code::spawn(
        Settings {
            provider: Some(("claude-code".into(), "Claude Code".into())),
            ..settings(&fake.program, cwd.path(), None)
        },
        Vec::new(),
        events_tx,
        signed_in,
    );
    handle.send(user("m1", "Go")).await.unwrap();
    let seen = turn(&mut events).await;

    // The call starts as its message does, then names where it went.
    let start = seen
        .iter()
        .position(|e| matches!(e, Event::Raw(raw) if raw["type"] == "message_start" && raw["message"]["id"] == "msg_1"))
        .expect("the call starts");
    let Some(Event::Answered(routing)) = seen.get(start + 1) else {
        panic!("{:?}", seen.get(start + 1));
    };
    assert_eq!(routing.model.as_deref(), Some("claude-sonnet-4-5"));
    assert_eq!(routing.provider.as_deref(), Some("claude-code"));
    assert_eq!(routing.provider_name.as_deref(), Some("Claude Code"));
    assert!(routing.sent_at.is_some());
    assert_eq!(
        routing
            .headers
            .get("anthropic-ratelimit-unified-5h-utilization")
            .map(String::as_str),
        Some("0.82")
    );
    assert_eq!(
        routing
            .headers
            .get("anthropic-ratelimit-unified-5h-reset")
            .map(String::as_str),
        Some("1793930400")
    );
    // A reading without its utilization says nothing of how much is used.
    assert!(!routing.headers.keys().any(|key| key.contains("unified-7d")));

    // Its usage counts once, with the output it ended with.
    let usages: Vec<_> = seen
        .iter()
        .filter_map(|e| match e {
            Event::Usage(usage) => Some(usage),
            _ => None,
        })
        .collect();
    assert_eq!(usages.len(), 1, "{usages:?}");
    assert_eq!(usages[0].output_tokens, 42);
    assert_eq!(usages[0].cached_input_tokens, 200);
    assert_eq!(usages[0].input_tokens, 234);
    let used = seen
        .iter()
        .position(|e| matches!(e, Event::Usage(_)))
        .unwrap();
    assert!(used > start);
}
