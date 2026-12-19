//! What the Codex app knows about its threads beyond their rollouts: the projects its sidebar
//! shows and which threads they hold, the names the user gave threads, which thread spawned
//! which, and which threads are archived or the app's own helpers. All of it is read, never
//! written, from the Codex home folder: `state_<n>.sqlite` (the newest one at the top level) and
//! `.codex-global-state.json`, whose `thread-project-assignments` Codex reads before the
//! database's own `threads.project_id`.

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    time::Duration,
};

use anyhow::{Context, Result};
use river_pilot_harness::import::{AppSession, Known, Source};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

/// Thread sources that are the app's own work, not the user's.
const HELPERS: [&str; 2] = ["subagent", "guardian_review"];

/// Adds what the Codex app at `codex` knows to `known`. Nothing where it keeps no database.
pub fn learn(codex: &Path, known: &mut Known) -> Result<()> {
    let Some(database) = newest_state(codex) else {
        return Ok(());
    };
    let connection = Connection::open_with_flags(&database, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .with_context(|| format!("opening Codex state {}", database.display()))?;
    connection.busy_timeout(Duration::from_millis(250))?;
    let read = |what: &str| format!("reading Codex {what} from {}", database.display());
    let tables = tables(&connection).with_context(|| read("tables"))?;
    if !tables.contains("threads") {
        return Ok(());
    }

    let mut projects: HashMap<String, String> = HashMap::new();
    if tables.contains("projects") {
        let mut query = connection.prepare("SELECT id, name FROM projects")?;
        let rows = query.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        });
        for row in rows.with_context(|| read("projects"))? {
            let (id, name) = row.with_context(|| read("projects"))?;
            if let Some(name) = name.filter(|name| !name.trim().is_empty()) {
                projects.insert(id, name.trim().to_owned());
            }
        }
    }
    let state = global_state(codex);
    // Names the app keeps in its settings, for a project the database has no name for.
    for (id, name) in local_projects(&state) {
        projects.entry(id).or_insert(name);
    }
    let assigned = assignments(&state);

    let mut parents: HashMap<String, String> = HashMap::new();
    if tables.contains("thread_spawn_edges") {
        let mut query = connection
            .prepare("SELECT parent_thread_id, child_thread_id FROM thread_spawn_edges")?;
        let rows = query.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        });
        for row in rows.with_context(|| read("spawned threads"))? {
            let (parent, child) = row.with_context(|| read("spawned threads"))?;
            parents.insert(child, parent);
        }
    }

    // Columns an older Codex lacks read as nothing.
    let columns = columns(&connection, "threads").with_context(|| read("thread columns"))?;
    let column = |name: &str| {
        if columns.contains(name) {
            name.to_owned()
        } else {
            "NULL".to_owned()
        }
    };
    let mut query = connection.prepare(&format!(
        "SELECT id, {}, {}, {}, {} FROM threads",
        column("name"),
        column("archived"),
        column("thread_source"),
        column("project_id"),
    ))?;
    let rows = query.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<i64>>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<String>>(4)?,
        ))
    });
    for row in rows.with_context(|| read("threads"))? {
        let (id, name, archived, source, project) = row.with_context(|| read("threads"))?;
        let project = assigned
            .get(&id)
            .or(project.as_ref())
            .and_then(|project| projects.get(project))
            .cloned();
        known.insert(
            Source::Codex,
            id.clone(),
            AppSession {
                title: name.filter(|name| !name.trim().is_empty()),
                project,
                folder: None,
                parent: parents.get(&id).cloned(),
                archived: archived.is_some_and(|archived| archived != 0),
                helper: source.is_some_and(|source| HELPERS.contains(&source.as_str())),
            },
        );
    }
    Ok(())
}

/// The newest `state_<n>.sqlite` at the top of the Codex home: an older copy in a subfolder is
/// left alone.
fn newest_state(codex: &Path) -> Option<PathBuf> {
    fs_err::read_dir(codex)
        .ok()?
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            let version: u32 = name
                .strip_prefix("state_")?
                .strip_suffix(".sqlite")?
                .parse()
                .ok()?;
            Some((version, entry.path()))
        })
        .max_by_key(|(version, _)| *version)
        .map(|(_, path)| path)
}

fn tables(connection: &Connection) -> rusqlite::Result<HashSet<String>> {
    connection
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")?
        .query_map([], |row| row.get(0))?
        .collect()
}

fn columns(connection: &Connection, table: &str) -> rusqlite::Result<HashSet<String>> {
    connection
        .prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))?
        .query_map([], |row| row.get(0))?
        .collect()
}

/// `.codex-global-state.json`, or nothing where it is absent, unreadable or not a regular file.
fn global_state(codex: &Path) -> Value {
    let path = codex.join(".codex-global-state.json");
    if !fs_err::symlink_metadata(&path).is_ok_and(|meta| meta.is_file() && meta.len() < 16 << 20) {
        return Value::Null;
    }
    fs_err::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or(Value::Null)
}

/// The project the user put each thread in: `thread-project-assignments`, by thread id, each a
/// project id or an object naming one.
fn assignments(state: &Value) -> HashMap<String, String> {
    state["thread-project-assignments"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(thread, project)| {
            let id = project
                .as_str()
                .or_else(|| project["projectId"].as_str())
                .or_else(|| project["project_id"].as_str())
                .or_else(|| project["id"].as_str())?;
            Some((thread.clone(), id.to_owned()))
        })
        .collect()
}

/// The projects' names the app keeps in `local-projects`: a map by project id, or a list of
/// projects that carry their own id.
fn local_projects(state: &Value) -> Vec<(String, String)> {
    let named = |id: Option<&str>, project: &Value| {
        let (id, name) = (id?, project["name"].as_str()?.trim());
        (!name.is_empty()).then(|| (id.to_owned(), name.to_owned()))
    };
    match &state["local-projects"] {
        Value::Object(projects) => projects
            .iter()
            .filter_map(|(id, project)| named(project["id"].as_str().or(Some(id)), project))
            .collect(),
        Value::Array(projects) => projects
            .iter()
            .filter_map(|project| named(project["id"].as_str(), project))
            .collect(),
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn learned(codex: &Path) -> Known {
        let mut known = Known::default();
        learn(codex, &mut known).unwrap();
        known
    }

    #[test]
    fn reads_projects_names_nesting_and_helpers_from_the_newest_state() {
        let dir = tempfile::tempdir().unwrap();
        let codex = dir.path();
        // An old copy in a subfolder, and an older version at the top: neither is read.
        fs_err::create_dir_all(codex.join("sqlite")).unwrap();
        Connection::open(codex.join("sqlite/state_9.sqlite"))
            .unwrap()
            .execute_batch("CREATE TABLE threads(id TEXT, name TEXT);INSERT INTO threads VALUES('lead','stale');")
            .unwrap();
        Connection::open(codex.join("state_4.sqlite"))
            .unwrap()
            .execute_batch("CREATE TABLE threads(id TEXT, name TEXT);INSERT INTO threads VALUES('lead','older');")
            .unwrap();
        Connection::open(codex.join("state_5.sqlite"))
            .unwrap()
            .execute_batch(
                "CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT, position INTEGER);
                 INSERT INTO projects VALUES('p1','atlas',0);
                 CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT PRIMARY KEY, status TEXT);
                 INSERT INTO thread_spawn_edges VALUES('lead','child','done'),('lead','helper','done');
                 CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT, name TEXT,
                     thread_source TEXT, archived INTEGER, project_id TEXT);
                 INSERT INTO threads VALUES
                     ('lead','/r/lead.jsonl','/w','first words','Lead','user',0,NULL),
                     ('child','/r/child.jsonl','/w','child words',NULL,'user',0,NULL),
                     ('helper','/r/helper.jsonl','/w','',NULL,'subagent',0,NULL),
                     ('review','/r/review.jsonl','/w','',NULL,'guardian_review',0,NULL),
                     ('old','/r/old.jsonl','/w','',' ','user',1,'p2');",
            )
            .unwrap();
        fs_err::write(
            codex.join(".codex-global-state.json"),
            serde_json::json!({
                "local-projects": {"p2": {"name": "ledger"}},
                "thread-project-assignments": {"lead": {"projectId": "p1"}, "child": "p1"},
            })
            .to_string(),
        )
        .unwrap();

        let known = learned(codex);
        let lead = known.get(Source::Codex, "lead").unwrap();
        assert_eq!(lead.title.as_deref(), Some("Lead"));
        assert_eq!(lead.project.as_deref(), Some("atlas"));
        assert!(!lead.archived && !lead.helper);
        let child = known.get(Source::Codex, "child").unwrap();
        assert_eq!(child.parent.as_deref(), Some("lead"));
        assert_eq!(child.project.as_deref(), Some("atlas"));
        assert_eq!(child.title, None, "Codex's title is only the first words");
        assert!(known.get(Source::Codex, "helper").unwrap().helper);
        assert!(known.get(Source::Codex, "review").unwrap().helper);
        let old = known.get(Source::Codex, "old").unwrap();
        assert!(old.archived);
        assert_eq!(old.title, None, "a blank name is no name");
        assert_eq!(
            old.project.as_deref(),
            Some("ledger"),
            "the database's own project, named from the settings"
        );
    }

    #[test]
    fn an_older_or_missing_codex_is_no_error() {
        let dir = tempfile::tempdir().unwrap();
        assert!(learned(dir.path()).get(Source::Codex, "x").is_none());
        // A database from before projects, names and spawn edges.
        Connection::open(dir.path().join("state_1.sqlite"))
            .unwrap()
            .execute_batch("CREATE TABLE threads(id TEXT);INSERT INTO threads VALUES('x');")
            .unwrap();
        assert_eq!(
            learned(dir.path()).get(Source::Codex, "x"),
            Some(&AppSession::default())
        );
    }
}
