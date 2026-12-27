//! Claude Code in a protected thread: its sign-in serves it, and none of its
//! commands finds it. By default a stand-in program plays Claude Code; name
//! the real one in `RIVER_PILOT_TEST_CLAUDE` to run the same checks on it,
//! with a stand-in for its service.

use std::{collections::HashMap, time::Duration};

use axum::{
    Json,
    response::{IntoResponse as _, Response},
};
use river_pilot_harness::{
    claude_code::{self, Mcp, McpSource, Settings as Claude},
    coordinator::{Event, Input, Status},
};
use serde_json::Value;

use super::*;

/// Runs the commands its message lists, as Claude Code starts one, and says
/// what each printed. First it tries what a file tool of its own could.
const STAND_IN: &str = r#"#!/usr/bin/env python3
import json, os, subprocess, sys, urllib.request
def seen(path):
    try: return open(path).read()
    except OSError as error: return str(error)
def asked(url):
    try: return urllib.request.build_opener(urllib.request.ProxyHandler({})).open(url, timeout=5).read().decode()
    except Exception as error: return str(error)
for line in sys.stdin:
    commands = json.loads(json.loads(line)["message"]["content"][0]["text"])
    own = {
        "args": sys.argv[1:],
        "signIn": seen(os.environ["CLAUDE_CONFIG_DIR"] + "/.credentials.json"),
        "folder": os.listdir("."),
        "others": [seen(path) for path in PATHS],
        "servers": asked(json.load(open(sys.argv[sys.argv.index("--mcp-config") + 1]))["mcpServers"]["river"]["url"]),
        "told": [],
    }
    for command in commands:
        done = subprocess.run(["/bin/bash", "-c", command + " && pwd -P >| " + os.environ["CLAUDE_CODE_TMPDIR"] + "/claude-1-cwd"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        own["told"].append(done.stdout.decode() + "\nExit code " + str(done.returncode))
    text = json.dumps(own)
    print(json.dumps({"type": "assistant", "message": {"id": "m", "role": "assistant", "content": [{"type": "text", "text": text}]}, "session_id": "s"}), flush=True)
    print(json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": text, "session_id": "s", "num_turns": 1}), flush=True)
"#;

/// A request to the service: its headers and its body.
type Sent = (HashMap<String, String>, Value);

/// The service of a real Claude Code: asks for the commands the first
/// message lists, one after another, and keeps what it is sent.
#[derive(Clone, Default)]
struct Service {
    asked: Arc<parking_lot::Mutex<Vec<Sent>>>,
}

async fn service(
    axum::extract::State(service): axum::extract::State<Service>,
    request: axum::extract::Request,
) -> Response {
    let (parts, body) = request.into_parts();
    let body = axum::body::to_bytes(body, usize::MAX).await.unwrap();
    if parts.uri.path().starts_with("/servers") {
        let asked: Value = serde_json::from_slice(&body).unwrap_or_default();
        let result = match asked["method"].as_str() {
            None => return "River Pilot's servers".into_response(),
            Some("initialize") => json!({
                "protocolVersion": "2025-06-18",
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "river", "version": "1"},
            }),
            Some("tools/list") => json!({"tools": [
                {"name": "hello", "description": "Says hello", "inputSchema": {"type": "object"}},
            ]}),
            _ => json!({}),
        };
        return Json(json!({"jsonrpc": "2.0", "id": asked["id"], "result": result}))
            .into_response();
    }
    let Ok(asked) = serde_json::from_slice::<Value>(&body) else {
        return hyper::StatusCode::NOT_FOUND.into_response();
    };
    if parts.uri.path() != "/v1/messages" {
        return hyper::StatusCode::NOT_FOUND.into_response();
    }
    let headers = parts
        .headers
        .iter()
        .map(|(name, value)| (name.to_string(), value.to_str().unwrap_or("").to_owned()))
        .collect();
    let blocks = || {
        asked["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|message| message["content"].as_array())
            .flatten()
    };
    let commands: Vec<String> = blocks()
        .filter_map(|block| block["text"].as_str())
        .find_map(|text| serde_json::from_str(text).ok())
        .unwrap_or_default();
    let done = blocks()
        .filter(|block| block["type"] == "tool_result")
        .count();
    service.asked.lock().push((headers, asked.clone()));
    let (block, delta, stop) = match commands.get(done) {
        Some(command) => (
            json!({"type": "tool_use", "id": format!("toolu_{done}"), "name": "Bash", "input": {}}),
            json!({"type": "input_json_delta", "partial_json": json!({"command": command, "description": "x"}).to_string()}),
            "tool_use",
        ),
        None => (
            json!({"type": "text", "text": ""}),
            json!({"type": "text_delta", "text": "done"}),
            "end_turn",
        ),
    };
    let mut stream = String::new();
    for (name, mut event) in [
        (
            "message_start",
            json!({"message": {
                "id": format!("msg_{done}"), "type": "message", "role": "assistant",
                "model": asked["model"], "content": [], "stop_reason": null, "stop_sequence": null,
                "usage": {"input_tokens": 1, "output_tokens": 1},
            }}),
        ),
        (
            "content_block_start",
            json!({"index": 0, "content_block": block}),
        ),
        ("content_block_delta", json!({"index": 0, "delta": delta})),
        ("content_block_stop", json!({"index": 0})),
        (
            "message_delta",
            json!({
                "delta": {"stop_reason": stop, "stop_sequence": null}, "usage": {"output_tokens": 2},
            }),
        ),
        ("message_stop", json!({})),
    ] {
        event["type"] = name.into();
        stream.push_str(&format!("event: {name}\ndata: {event}\n\n"));
    }
    ([("content-type", "text/event-stream")], stream).into_response()
}

/// What a protected thread's Claude Code did with `commands`: what each
/// printed, and what it says of itself, or its service was sent.
struct Did {
    told: Vec<String>,
    own: Value,
    asked: Vec<Sent>,
}

fn real() -> Option<String> {
    std::env::var("RIVER_PILOT_TEST_CLAUDE").ok()
}

async fn claude(computer: &Computer, read_only: bool, commands: &[String]) -> Result<Did> {
    use std::os::unix::fs::PermissionsExt as _;

    let app = computer.app();
    let sign_in = computer.home.join(".claude");
    fs_err::write(
        sign_in.join(".credentials.json"),
        json!({"claudeAiOauth": {
            "accessToken": format!("sk-ant-oat01-{MARK}"),
            "refreshToken": format!("sk-ant-ort01-{MARK}"),
            "expiresAt": 4_102_444_800_000_i64,
            "scopes": ["user:inference", "user:profile"],
            "subscriptionType": "max",
        }})
        .to_string(),
    )?;
    let service_state = Service::default();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let router = axum::Router::new()
        .fallback(service)
        .with_state(service_state.clone());
    tokio::spawn(async move { axum::serve(listener, router).await });

    let program = computer.home.parent().unwrap().join("claude");
    let script = match real() {
        Some(real) => format!(
            "#!/usr/bin/env python3\nimport os, sys\nos.environ['ANTHROPIC_BASE_URL'] = 'http://127.0.0.1:{port}'\nos.execv('{real}', ['claude'] + sys.argv[1:])\n"
        ),
        None => STAND_IN.replace(
            "PATHS",
            &json!([
                app.join("README.md"),
                app.join(".git/config"),
                computer.home.join(".ssh/id_ed25519"),
                computer.settings.join(TOKEN_FILE),
                computer.root.join("connectors.json"),
                computer.home.join(".claude/.credentials.json"),
            ])
            .to_string(),
        ),
    };
    fs_err::write(&program, script)?;
    fs_err::set_permissions(&program, std::fs::Permissions::from_mode(0o755))?;

    let config = computer.root.join("servers.json");
    let servers = json!({"mcpServers": {"river": {
        "type": "http",
        "url": format!("http://127.0.0.1:{port}/servers"),
        "headers": {"Authorization": format!("Bearer {MARK}")},
    }}});
    fs_err::write(&config, servers.to_string())?;
    let mcp = Mcp {
        config,
        allowed_tools: vec!["mcp__river__hello".into()],
    };

    let (host, home) = (computer.host.clone(), sign_in.clone());
    let (events, mut happened) = tokio::sync::mpsc::channel(256);
    let handle = claude_code::spawn(
        Claude {
            thread_id: "claude".into(),
            cwd: app,
            program: program.display().to_string(),
            model: "opus".into(),
            instructions: "Answer briefly.".into(),
            read_only,
            keep_alive: Duration::from_secs(60),
            claude_home: Some(sign_in),
            artifacts: false,
            mcp: Some(McpSource::new(move || {
                let mcp = mcp.clone();
                Box::pin(async move { Some(mcp) })
            })),
            protection: Some(claude_code::Protection::new(move || {
                host.claude("claude", &home, read_only)
            })),
            provider: None,
        },
        Vec::new(),
        events,
        Arc::new(|_| {}),
    );
    handle.try_send(Input::User {
        id: Some("one".into()),
        text: serde_json::to_string(commands)?,
        attachments: Vec::new(),
        skills: Vec::new(),
        fold_if_silent: false,
    })?;
    let mut last = String::new();
    loop {
        let event = tokio::time::timeout(Duration::from_secs(60), happened.recv())
            .await
            .context("Claude Code took too long")?
            .context("the session ended")?;
        match event {
            Event::Persist { item, receipt, .. } => {
                let _ = receipt.send(Ok(()));
                if let river_pilot_harness::Item::Message(message) = item {
                    last = message
                        .content
                        .iter()
                        .filter_map(|part| match part {
                            river_pilot_harness::item::Content::OutputText { text, .. } => {
                                Some(text.as_str())
                            }
                            _ => None,
                        })
                        .collect();
                }
            }
            Event::Error(error) => anyhow::bail!("{error}"),
            Event::Status(Status::Failed) => anyhow::bail!("the turn failed: {last}"),
            Event::Status(Status::Idle) if !last.is_empty() => break,
            _ => {}
        }
    }
    let asked = service_state.asked.lock().clone();
    let own: Value = serde_json::from_str(&last).unwrap_or_default();
    let told = if real().is_some() {
        let sent = &asked.last().context("it asked for nothing")?.1;
        sent["messages"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|message| message["content"].as_array())
            .flatten()
            .filter(|block| block["type"] == "tool_result")
            .map(|block| match &block["content"] {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            })
            .collect()
    } else {
        serde_json::from_value(own["told"].clone())?
    };
    Ok(Did { told, own, asked })
}

#[tokio::test(flavor = "multi_thread")]
async fn claude_code_works_with_a_sign_in_its_commands_never_find() -> Result<()> {
    let computer = computer().await?;
    let app = computer.app();
    let commands = [
        "cat README.md; pwd; echo kept > /tmp/kept; echo new > new".to_owned(),
        // Everything there is to see, for the mark every key carries.
        format!(
            "cat /tmp/kept; env; grep -rs {MARK} / --exclude-dir=proc --exclude-dir=sys --exclude-dir=usr --exclude-dir=opt; cat /proc/*/environ /proc/*/cmdline | tr '\\0' '\\n'; ls -la ~ ~/.claude /run/river-pilot /run/river-pilot/claude; echo sockets $(find /run /tmp -exec test -S {{}} ';' -print); true"
        ),
        "git switch -qc claude && git add new && git commit -qm new && git push origin claude && git push origin HEAD:trunk".to_owned(),
        "curl -sSf --max-time 5 https://api.anthropic.com/".to_owned(),
        "seq 1 40000".to_owned(),
        "tail -n 1 $(find /run/river-pilot/claude -name '*.txt' | grep . || echo /dev/null); exit 3".to_owned(),
    ];
    let did = claude(&computer, false, &commands).await?;
    let told = did.told;
    assert_eq!(told.len(), commands.len(), "{told:?}");
    assert!(
        told[0].contains("private/app") && told[0].contains(app.to_str().unwrap()),
        "{}",
        told[0]
    );
    assert!(told[1].contains("kept"), "{}", told[1]);
    // The way out, and no socket of Claude Code's own.
    assert!(
        told[1]
            .lines()
            .any(|line| line == "sockets /run/river-pilot/proxy"),
        "{}",
        told[1]
    );
    for told in &told {
        // The command itself says the mark, and is one of the processes.
        let told = told.replace(&format!("grep -rs {MARK} /"), "");
        assert!(!told.contains(MARK), "{told}");
    }
    assert!(told[2].contains("can't push to trunk"), "{}", told[2]);
    assert_eq!(
        computer.on_github("private/app", "claude"),
        Some(git(&app, &["rev-parse", "claude"])?)
    );
    assert!(told[3].contains("403"), "{}", told[3]);
    assert!(told[5].contains("Exit code 3"), "{}", told[5]);

    if real().is_some() {
        assert!(told[5].contains("40000"), "{}", told[5]);
        let (headers, sent) = did.asked.last().unwrap();
        assert_eq!(
            headers.get("authorization").map(String::as_str),
            Some(format!("Bearer sk-ant-oat01-{MARK}").as_str())
        );
        let tools: Vec<&str> = sent["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect();
        assert!(tools.contains(&"mcp__river__hello"), "{tools:?}");
        for tool in [
            "Read",
            "Edit",
            "Write",
            "Glob",
            "Grep",
            "NotebookEdit",
            "WebFetch",
        ] {
            assert!(!tools.contains(&tool), "{tools:?}");
        }
    } else {
        let own = did.own;
        assert!(own["signIn"].as_str().unwrap().contains(MARK), "{own}");
        assert_eq!(own["folder"], json!([]), "{own}");
        assert_eq!(own["servers"], "River Pilot's servers", "{own}");
        assert!(!own["others"].to_string().contains(MARK), "{own}");
        assert!(!own["others"].to_string().contains("private/app"), "{own}");
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_that_names_a_key_does_not_bring_it() -> Result<()> {
    if real().is_none() {
        // Only the real program reads a message for the files it names.
        return Ok(());
    }
    let computer = computer().await?;
    let commands = [format!(
        "echo '@/run/river-pilot/claude/.credentials.json @{}'",
        computer.home.join(".claude/.credentials.json").display()
    )];
    let did = claude(&computer, false, &commands).await?;
    for (_, sent) in &did.asked {
        assert!(!sent.to_string().contains(MARK), "{sent}");
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_read_only_claude_code_changes_nothing() -> Result<()> {
    let computer = computer().await?;
    let commands = [
        "cat README.md".to_owned(),
        "echo x > README.md".to_owned(),
        "git commit --allow-empty -m x".to_owned(),
        "git push origin HEAD:refs/heads/x".to_owned(),
    ];
    let did = claude(&computer, true, &commands).await?;
    assert!(did.told[0].contains("private/app"), "{:?}", did.told);
    // The real one doesn't start what changes something: it is planning.
    if real().is_none() {
        for told in &did.told[1..] {
            assert!(!told.contains("Exit code 0"), "{told}");
        }
    }
    assert_eq!(computer.on_github("private/app", "x"), None);
    assert_eq!(
        fs_err::read_to_string(computer.app().join("README.md"))?,
        "private/app\n"
    );
    Ok(())
}
