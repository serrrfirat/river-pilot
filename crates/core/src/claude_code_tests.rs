//! The MCP servers a Claude Code thread is handed, in its private config
//! file.

use std::{os::unix::fs::PermissionsExt, path::Path, sync::Arc};

use anyhow::Result;
use serde_json::{Value, json};

use crate::{
    app::{Core, Events, Install, NoopPlatform, State},
    config::Config,
    modules::ClaudeCodeMcp,
    store::Store,
};

struct NoEvents;

impl Events for NoEvents {
    fn emit(&self, _name: &str, _payload: Value) -> Result<()> {
        Ok(())
    }
}

fn make_core(root: &Path) -> Result<Core> {
    let install = Install {
        root: root.to_path_buf(),
        resource_dir: root.to_path_buf(),
        system_config_dir: root.to_path_buf(),
        version: "test".to_owned(),
    };
    let state = State::new(install, Store::open(root)?, Config::default(), None)?;
    Ok(Core::new(
        Arc::new(state),
        Arc::new(NoEvents),
        Arc::new(NoopPlatform),
    ))
}

fn server(name: &str, secret: &str) -> ClaudeCodeMcp {
    ClaudeCodeMcp {
        name: name.to_owned(),
        config: json!({
            "type": "http",
            "url": "http://127.0.0.1:4100/mcp",
            "headers": {"Authorization": format!("Bearer {secret}")},
        }),
        allowed_tools: vec!["connectors".to_owned(), "connector_read".to_owned()],
    }
}

#[tokio::test]
async fn a_thread_s_mcp_servers_reach_claude_code_in_a_file_only_its_owner_reads() -> Result<()> {
    let root = tempfile::TempDir::new()?;
    let core = make_core(root.path())?;

    assert_eq!(
        crate::claude_code::written(&core, "thread-1", Vec::new()).await?,
        None
    );

    let mcp = crate::claude_code::written(&core, "thread-1", vec![server("river-pilot", "s1")])
        .await?
        .expect("a config");
    assert_eq!(
        mcp.allowed_tools,
        [
            "mcp__river-pilot__connectors",
            "mcp__river-pilot__connector_read"
        ]
    );
    assert!(mcp.config.starts_with(root.path()));
    let config: Value = serde_json::from_slice(&std::fs::read(&mcp.config)?)?;
    assert_eq!(
        config["mcpServers"]["river-pilot"]["headers"]["Authorization"],
        "Bearer s1"
    );
    assert_eq!(
        std::fs::metadata(&mcp.config)?.permissions().mode() & 0o777,
        0o600
    );
    let folder = mcp.config.parent().expect("a folder");
    assert_eq!(
        std::fs::metadata(folder)?.permissions().mode() & 0o777,
        0o700
    );

    // A later process of the same thread rewrites the same file; another
    // thread gets its own.
    let again = crate::claude_code::written(&core, "thread-1", vec![server("river-pilot", "s2")])
        .await?
        .expect("a config");
    assert_eq!(again.config, mcp.config);
    let config: Value = serde_json::from_slice(&std::fs::read(&again.config)?)?;
    assert_eq!(
        config["mcpServers"]["river-pilot"]["headers"]["Authorization"],
        "Bearer s2"
    );
    let other = crate::claude_code::written(&core, "thread-2", vec![server("river-pilot", "s3")])
        .await?
        .expect("a config");
    assert_ne!(other.config, mcp.config);
    Ok(())
}
