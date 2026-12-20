use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    time::SystemTime,
};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::item::{Content, FunctionCall, FunctionCallTag, Item, Message, MessageTag, Role};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Codex,
    Cursor,
    Claude,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub source: Source,
    pub path: String,
    pub cwd: Option<String>,
    pub title: String,
    pub modified: String,
    /// The project the session belongs to, as Claude Code and Codex group it: the repository
    /// its folder is in (a worktree counts as its main repository), else the folder itself.
    /// `null` for a session run in the home folder: always sent, so the window tells it from a
    /// daemon too old to name projects. Imports put each project's threads in a warp of this name.
    #[serde(default)]
    pub project: Option<String>,
    /// The session's id in its tool: Claude Code's session id (its transcript's file name) or
    /// Codex's thread id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    /// The id of the session it was spawned from, where the Claude or Codex app nests it under
    /// one. An import puts it under the thread that session was imported as.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    /// Already imported as a thread that still exists, so another import would make a copy.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub imported: bool,
}

/// What the Claude and Codex apps know about a session beyond its transcript: the title their
/// sidebars show, the project it sits under, the session it was spawned from, and whether it is
/// archived or one the tool ran for itself.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AppSession {
    pub title: Option<String>,
    /// The app's own project or section for it, by name, else the folder it was started in.
    pub project: Option<String>,
    /// The folder it was started in, for one that ran in a worktree the app has since removed.
    pub folder: Option<String>,
    /// The id of the session it was spawned from.
    pub parent: Option<String>,
    pub archived: bool,
    /// One the tool ran for itself, such as a subagent or a review: not the user's work.
    pub helper: bool,
}

/// The apps' sessions, by tool and session id (see `Candidate::session`).
#[derive(Clone, Debug, Default)]
pub struct Known {
    sessions: HashMap<(Source, String), AppSession>,
}

impl Known {
    /// What the Claude app on this machine knows about its Code sessions (`Roots::claude_app`).
    pub fn claude_app(roots: &Roots) -> Self {
        let mut known = Self::default();
        let home = home_dir();
        for (id, session) in claude_app_sessions(&roots.claude_app, home.as_deref()) {
            known.insert(Source::Claude, id, session);
        }
        known
    }

    pub fn insert(&mut self, source: Source, id: String, session: AppSession) {
        self.sessions.insert((source, id), session);
    }

    pub fn get(&self, source: Source, id: &str) -> Option<&AppSession> {
        self.sessions.get(&(source, id.to_owned()))
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Imported {
    pub cwd: Option<String>,
    pub title: String,
    /// The tool's own id for the session, where its file says (Codex's rollout header).
    pub id: Option<String>,
    /// A session the tool ran for itself, such as Codex's review subagents: not the user's work.
    pub subagent: bool,
    pub model: Option<String>,
    pub items: Vec<Item>,
    /// When each of `items` was written, as its line in the session file says (RFC 3339), one
    /// a line, so the history keeps its own times; `None` where the file says none.
    pub times: Vec<Option<String>>,
}

impl Imported {
    /// The items pushed since the last call were written at `at`.
    fn stamp(&mut self, at: &Option<String>) {
        let written = self.items.len();
        if self.times.len() < written {
            self.times.resize(written, at.clone());
        }
    }
}

/// When a session file's line was written: Codex and Claude Code both say, in `timestamp`.
fn written_at(record: &Value) -> Option<String> {
    record["timestamp"]
        .as_str()
        .filter(|at| at.len() >= 20 && at.as_bytes()[4] == b'-' && at.as_bytes()[10] == b'T')
        .map(str::to_owned)
}

#[derive(Clone, Debug)]
pub struct Roots {
    pub codex: PathBuf,
    pub cursor: PathBuf,
    pub claude: PathBuf,
    /// The Claude desktop app's own data: its Code session records and sidebar sections.
    pub claude_app: PathBuf,
}

impl Roots {
    pub fn from_env() -> Self {
        let home = home_dir().unwrap_or_default();
        let pick = |var: &str, default: PathBuf| {
            std::env::var_os(var).map(PathBuf::from).unwrap_or(default)
        };
        Self {
            codex: pick("RIVER_PILOT_CODEX_HOME", home.join(".codex")),
            cursor: pick("RIVER_PILOT_CURSOR_HOME", home.join(".cursor")),
            claude: pick("RIVER_PILOT_CLAUDE_HOME", home.join(".claude")),
            claude_app: pick("RIVER_PILOT_CLAUDE_APP_HOME", claude_app_dir(&home)),
        }
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()))
        .map(PathBuf::from)
}

/// Where the Claude desktop app keeps its data on this platform.
fn claude_app_dir(home: &Path) -> PathBuf {
    let nonempty = |var: &str| {
        std::env::var_os(var)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    };
    if cfg!(target_os = "macos") {
        home.join("Library/Application Support/Claude")
    } else if cfg!(windows) {
        nonempty("APPDATA")
            .unwrap_or_else(|| home.join("AppData/Roaming"))
            .join("Claude")
    } else {
        nonempty("XDG_CONFIG_HOME")
            .unwrap_or_else(|| home.join(".config"))
            .join("Claude")
    }
}

/// Largest app record or settings file read, so a stray huge file cannot hold up the listing.
const APP_FILE_LIMIT: u64 = 16 << 20;

fn app_json(path: &Path) -> Option<Value> {
    let meta = fs_err::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > APP_FILE_LIMIT {
        return None;
    }
    serde_json::from_str(&fs_err::read_to_string(path).ok()?).ok()
}

/// Subfolders of `dir`, never following a symlink.
fn subfolders(dir: &Path) -> Vec<(String, PathBuf)> {
    fs_err::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
                .map(|entry| {
                    (
                        entry.file_name().to_string_lossy().into_owned(),
                        entry.path(),
                    )
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The Claude app's Code sessions, by Claude Code session id (`cliSessionId`, the transcript's
/// file name). Each record is `claude-code-sessions/<account>/<org>/local_<id>.json`; the
/// sections the user made in the sidebar, and which sessions they hold, are in
/// `claude_desktop_config.json` under `preferences.epitaxyPrefs["dframe-group-scopes"]`, by
/// `<account>/<org>`. A session spawned from another sits in its parent's section. A session in
/// no section is under the folder it was started in (`originCwd`), as the app groups them.
fn claude_app_sessions(app: &Path, home: Option<&Path>) -> HashMap<String, AppSession> {
    struct Record {
        scope: String,
        local: String,
        cli: String,
        title: Option<String>,
        origin: Option<String>,
        parent: Option<String>,
        archived: bool,
    }
    let text = |value: &Value| {
        value
            .as_str()
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_owned)
    };
    let mut records = Vec::new();
    for (account, account_dir) in subfolders(&app.join("claude-code-sessions")) {
        for (org, org_dir) in subfolders(&account_dir) {
            let Ok(entries) = fs_err::read_dir(&org_dir) else {
                continue;
            };
            for entry in entries.flatten().filter(regular_file) {
                let name = entry.file_name().to_string_lossy().into_owned();
                let Some(stem) = name.strip_suffix(".json") else {
                    continue;
                };
                if !stem.starts_with("local_") {
                    continue;
                }
                let Some(record) = app_json(&entry.path()) else {
                    continue;
                };
                let Some(cli) = text(&record["cliSessionId"]) else {
                    continue;
                };
                let spawned = &record["spawnedFrom"];
                records.push(Record {
                    scope: format!("{account}/{org}"),
                    local: text(&record["sessionId"]).unwrap_or_else(|| stem.to_owned()),
                    cli,
                    title: text(&record["title"]),
                    origin: text(&record["originCwd"]).or_else(|| text(&record["cwd"])),
                    parent: text(&spawned["sessionId"]).or_else(|| text(spawned)),
                    archived: record["isArchived"] == true,
                });
            }
        }
    }
    // The user's own sections: their names, and the section each session was put in.
    let mut sections: HashMap<(String, String), String> = HashMap::new();
    if let Some(config) = app_json(&app.join("claude_desktop_config.json"))
        && let Some(scopes) =
            config["preferences"]["epitaxyPrefs"]["dframe-group-scopes"].as_object()
    {
        for (scope, groups) in scopes {
            let names: HashMap<&str, &str> = groups["groups"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|group| Some((group["id"].as_str()?, group["name"].as_str()?)))
                .filter(|(_, name)| !name.trim().is_empty())
                .collect();
            for (key, group) in groups["assignments"].as_object().into_iter().flatten() {
                let Some(local) = key.strip_prefix("code:") else {
                    continue;
                };
                let id = group
                    .as_str()
                    .or_else(|| group["groupId"].as_str())
                    .or_else(|| group["id"].as_str());
                if let Some(name) = id.and_then(|id| names.get(id)) {
                    sections.insert((scope.clone(), local.to_owned()), name.trim().to_owned());
                }
            }
        }
    }
    let by_local: HashMap<(&str, &str), &Record> = records
        .iter()
        .map(|record| ((record.scope.as_str(), record.local.as_str()), record))
        .collect();
    let section = |record: &Record| {
        let mut seen = HashSet::new();
        let mut at = Some(record);
        while let Some(record) = at {
            if !seen.insert(record.local.as_str()) {
                break;
            }
            if let Some(name) = sections.get(&(record.scope.clone(), record.local.clone())) {
                return Some(name.clone());
            }
            at = record
                .parent
                .as_deref()
                .and_then(|parent| by_local.get(&(record.scope.as_str(), parent)).copied());
        }
        None
    };
    records
        .iter()
        .map(|record| {
            let parent = record
                .parent
                .as_deref()
                .and_then(|parent| by_local.get(&(record.scope.as_str(), parent)))
                .map(|parent| parent.cli.clone());
            let project = section(record).or_else(|| {
                record
                    .origin
                    .as_deref()
                    .and_then(|origin| folder_project(Path::new(origin), home))
            });
            (
                record.cli.clone(),
                AppSession {
                    title: record.title.clone(),
                    project,
                    folder: record.origin.clone(),
                    parent,
                    archived: record.archived,
                    helper: false,
                },
            )
        })
        .collect()
}

/// A folder's own name, as the apps name a project by the folder it was opened on; `None` for
/// the home folder.
fn folder_project(folder: &Path, home: Option<&Path>) -> Option<String> {
    if home.is_some_and(|home| folder == home) {
        return None;
    }
    let name = folder.file_name()?.to_string_lossy();
    (!name.is_empty()).then(|| name.into_owned())
}

pub const MISSING_RESULT: &str = "(result not recorded in the imported transcript)";
const TITLE_LIMIT: usize = 80;

pub fn encode_project_path(cwd: &Path, leading_dash: bool) -> String {
    let text = cwd.to_string_lossy();
    let mut encoded: String = text
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    if !leading_dash {
        encoded = encoded.trim_start_matches('-').to_owned();
    }
    encoded
}

/// The project a folder belongs to, named as Claude Code and Codex show it: the folder of the
/// Git repository it is in, where a linked worktree (Claude Code's and Codex's own included)
/// counts as its main repository; else the folder's own name. `None` for the home folder and
/// for a folder with no name, which belong to no project. Nothing above the home folder counts
/// as the repository, so a home folder kept in Git does not swallow every session.
pub fn project_of(cwd: &Path) -> Option<String> {
    project_under(cwd, home_dir().as_deref())
}

fn project_under(cwd: &Path, home: Option<&Path>) -> Option<String> {
    if home.is_some_and(|home| cwd == home) {
        return None;
    }
    let root = cwd
        .ancestors()
        .take_while(|dir| home.is_none_or(|home| *dir != home))
        .find_map(|dir| {
            let git = dir.join(".git");
            if git.is_dir() {
                Some(dir.to_path_buf())
            } else if git.is_file() {
                Some(main_repository(&git).unwrap_or_else(|| dir.to_path_buf()))
            } else {
                None
            }
        })
        .unwrap_or_else(|| cwd.to_path_buf());
    let name = root.file_name()?.to_string_lossy();
    let name = name.strip_suffix(".git").unwrap_or(&name);
    (!name.is_empty()).then(|| name.to_owned())
}

/// The main repository of a linked worktree, from its `.git` file: `gitdir:` names the
/// worktree's folder in the main repository's Git directory, whose `commondir` leads back to it.
fn main_repository(git_file: &Path) -> Option<PathBuf> {
    let text = fs_err::read_to_string(git_file).ok()?;
    let gitdir = text
        .lines()
        .find_map(|line| line.strip_prefix("gitdir:"))?
        .trim();
    let gitdir = git_file.parent()?.join(gitdir);
    let common = fs_err::read_to_string(gitdir.join("commondir")).ok()?;
    let common = gitdir.join(common.trim());
    let common = common.canonicalize().unwrap_or(common);
    if common.file_name().is_some_and(|name| name == ".git") {
        common.parent().map(Path::to_path_buf)
    } else {
        Some(common)
    }
}

/// Every session that ran in `cwd` or a folder inside it, newest first, as `known` names and
/// nests them, without those the apps archived or ran for themselves.
pub fn discover(roots: &Roots, cwd: &Path, known: &Known) -> Vec<Candidate> {
    let mut found = Vec::new();
    found.extend(discover_codex(
        &roots.codex.join("sessions"),
        cwd,
        &codex_titles(&roots.codex),
        known,
    ));
    let cursor_dir = roots
        .cursor
        .join("projects")
        .join(encode_project_path(cwd, false))
        .join("agent-transcripts");
    found.extend(discover_dir(&cursor_dir, Source::Cursor, cwd, true, known));
    let claude_dir = roots
        .claude
        .join("projects")
        .join(encode_project_path(cwd, true));
    found.extend(discover_dir(&claude_dir, Source::Claude, cwd, false, known));
    found.sort_by(|a, b| b.modified.cmp(&a.modified));
    found
}

/// The newest Claude Code and Codex sessions on this machine, from every project, newest first:
/// at most `limit`, each with a folder to work in that still exists (the folder it ran in, else,
/// for one whose worktree is gone, the folder the app started it in), titled, put in projects
/// and nested as `known` says. The number of histories read is bounded, not only the result: a
/// session is ruled out from its first lines (a subagent, one archived, or a folder that is
/// gone) before its history is read, and at most `limit * 3` histories are read whole, newest
/// first. Only regular files are read: a symlink or a FIFO named `.jsonl` is skipped, and the
/// walk never follows a symlinked folder. Codex's compressed rollouts (`.jsonl.zst`) are read
/// as well as plain ones.
pub fn discover_recent(roots: &Roots, limit: usize, known: &Known) -> Vec<Candidate> {
    let mut files: Vec<(SystemTime, Source, PathBuf)> = Vec::new();
    let mut codex = Vec::new();
    walk(&roots.codex.join("sessions"), &mut codex);
    files.extend(
        codex
            .into_iter()
            .map(|path| (Source::Codex, path))
            .filter_map(dated),
    );
    for (_, project) in subfolders(&roots.claude.join("projects")) {
        let Ok(entries) = fs_err::read_dir(&project) else {
            continue;
        };
        files.extend(
            entries
                .flatten()
                .filter(regular_file)
                .map(|entry| entry.path())
                .filter(|path| is_transcript(path))
                .map(|path| (Source::Claude, path))
                .filter_map(dated),
        );
    }
    files.sort_by_key(|(time, _, _)| std::cmp::Reverse(*time));
    let names = codex_titles(&roots.codex);
    files
        .into_iter()
        .filter_map(|(_, source, path)| Some((source, look(source, &path, known)?, path)))
        .take(limit * 3)
        .filter_map(|(source, folder, path)| {
            let text = read_transcript(&path).ok()?;
            let imported = match source {
                Source::Codex => parse_codex(&text).ok()?,
                Source::Claude => parse_claude(&text).ok()?,
                Source::Cursor => parse_cursor(&text).ok()?,
            };
            if imported.items.is_empty() || imported.subagent {
                return None;
            }
            Some(candidate(source, &path, folder, imported, &names, known))
        })
        .take(limit)
        .collect()
}

/// A candidate for the session at `path`, read as `imported`, to work in `cwd`: the title the
/// app shows for it, else the tool's own name for it, else its first words; the app's project
/// for it, else its repository's; and the session the app nests it under.
fn candidate(
    source: Source,
    path: &Path,
    cwd: String,
    imported: Imported,
    names: &HashMap<String, String>,
    known: &Known,
) -> Candidate {
    let session = imported.id.clone().or_else(|| transcript_id(path));
    let app = session.as_deref().and_then(|id| known.get(source, id));
    let title = app
        .and_then(|app| app.title.as_deref())
        .map(title_of)
        .or_else(|| named(names, imported.id.as_deref()))
        .unwrap_or(imported.title);
    Candidate {
        source,
        modified: modified(path),
        path: path.to_string_lossy().into_owned(),
        project: app
            .and_then(|app| app.project.clone())
            .or_else(|| project_of(Path::new(&cwd))),
        cwd: Some(cwd),
        title,
        parent: app.and_then(|app| app.parent.clone()),
        session,
        imported: false,
    }
}

/// The folder a session can be brought over to work in, from its first lines alone, or `None`
/// where it cannot be offered: one of the tool's own subagents or helpers, one the app archived,
/// or one whose folder is gone (where the app started it in another folder that is still there,
/// a worktree it has since removed, that folder).
fn look(source: Source, path: &Path, known: &Known) -> Option<String> {
    use std::io::BufRead;
    let lines = transcript_lines(path)?;
    let stem = transcript_id(path);
    // Claude Code writes the folder on its first conversation records; a few dozen lines find it.
    for line in lines.lines().take(64) {
        let Ok(record) = serde_json::from_str::<Value>(&line.ok()?) else {
            continue;
        };
        let (cwd, subagent, id) = match source {
            Source::Codex => (
                &record["payload"]["cwd"],
                record["payload"]["source"].get("subagent").is_some(),
                record["payload"]["id"]
                    .as_str()
                    .or(record["payload"]["session_id"].as_str())
                    .map(str::to_owned),
            ),
            _ => (&record["cwd"], false, stem.clone()),
        };
        if let Some(cwd) = cwd.as_str() {
            let app = id.as_deref().and_then(|id| known.get(source, id));
            if subagent || app.is_some_and(|app| app.archived || app.helper) {
                return None;
            }
            return [Some(cwd), app.and_then(|app| app.folder.as_deref())]
                .into_iter()
                .flatten()
                .find(|folder| Path::new(folder).is_dir())
                .map(str::to_owned);
        }
        // A rollout says everything on its first line.
        if source == Source::Codex {
            return None;
        }
    }
    None
}

/// Whether `path` names a transcript: `.jsonl`, or Codex's compressed `.jsonl.zst`.
fn is_transcript(path: &Path) -> bool {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    name.ends_with(".jsonl") || name.ends_with(".jsonl.zst")
}

/// The session id a transcript's file name carries: Claude Code names each by its session.
pub fn transcript_id(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_string_lossy();
    let name = name.strip_suffix(".zst").unwrap_or(&name);
    let id = name.strip_suffix(".jsonl")?;
    (!id.is_empty()).then(|| id.to_owned())
}

/// The whole text of a transcript, decompressed where Codex compressed it.
pub fn read_transcript(path: &Path) -> Result<String> {
    use std::io::Read;
    let mut text = String::new();
    transcript_lines(path)
        .with_context(|| format!("opening {}", path.display()))?
        .read_to_string(&mut text)
        .with_context(|| format!("reading {}", path.display()))?;
    Ok(text)
}

/// A reader over a transcript's lines, decompressing a `.zst` one as it goes, so its first lines
/// can be read without the rest.
fn transcript_lines(path: &Path) -> Option<Box<dyn std::io::BufRead>> {
    let file = fs_err::File::open(path).ok()?;
    if path.extension().is_some_and(|e| e == "zst") {
        Some(Box::new(std::io::BufReader::new(
            zstd::stream::read::Decoder::new(file).ok()?,
        )))
    } else {
        Some(Box::new(std::io::BufReader::new(file)))
    }
}

fn dated((source, path): (Source, PathBuf)) -> Option<(SystemTime, Source, PathBuf)> {
    let time = fs_err::metadata(&path).and_then(|m| m.modified()).ok()?;
    Some((time, source, path))
}

fn modified(path: &Path) -> String {
    fs_err::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|time| time.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| {
            let secs = d.as_secs() as i64;
            let days = secs.div_euclid(86_400);
            let rem = secs.rem_euclid(86_400);
            let (y, m, dd) = civil_from_days(days);
            format!(
                "{y:04}-{m:02}-{dd:02}T{:02}:{:02}:{:02}Z",
                rem / 3600,
                (rem % 3600) / 60,
                rem % 60
            )
        })
        .unwrap_or_default()
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Every transcript (`.jsonl`, or `.jsonl.zst`) that is a regular file under `dir`. Symlinks are
/// never followed, so a link cycle cannot keep the walk going, and a FIFO is never opened.
fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs_err::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_dir() {
            walk(&path, out);
        } else if kind.is_file() && is_transcript(&path) {
            out.push(path);
        }
    }
}

/// Whether a directory entry is a regular file itself, not a symlink, FIFO or device.
fn regular_file(entry: &fs_err::DirEntry) -> bool {
    entry.file_type().is_ok_and(|kind| kind.is_file())
}

fn matches_cwd(candidate: &str, cwd: &Path) -> bool {
    let cwd = cwd.to_string_lossy();
    #[cfg(windows)]
    {
        candidate == cwd
            || candidate.starts_with(&format!("{cwd}/"))
            || candidate.starts_with(&format!("{cwd}\\"))
    }
    #[cfg(not(windows))]
    {
        candidate == cwd || candidate.starts_with(&format!("{cwd}/"))
    }
}

/// Codex's own titles for its sessions, by session id, from `session_index.jsonl`: one line a
/// rename, so the last line for an id holds its title. Empty where Codex keeps none.
fn codex_titles(codex: &Path) -> HashMap<String, String> {
    let index = codex.join("session_index.jsonl");
    // Only a regular file (or a link to one): a FIFO there would hold discovery on its search.
    if !fs_err::metadata(&index).is_ok_and(|meta| meta.is_file()) {
        return HashMap::new();
    }
    let Ok(text) = fs_err::read_to_string(&index) else {
        return HashMap::new();
    };
    text.lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter_map(|entry| {
            let name = entry["thread_name"].as_str()?.trim();
            let id = entry["id"].as_str()?;
            (!name.is_empty()).then(|| (id.to_owned(), name.to_owned()))
        })
        .collect()
}

fn named(names: &HashMap<String, String>, id: Option<&str>) -> Option<String> {
    id.and_then(|id| names.get(id)).map(|name| title_of(name))
}

fn discover_codex(
    sessions: &Path,
    cwd: &Path,
    names: &HashMap<String, String>,
    known: &Known,
) -> Vec<Candidate> {
    let mut files = Vec::new();
    walk(sessions, &mut files);
    files
        .into_iter()
        .filter_map(|path| {
            // The header says where it ran: only a rollout from here is read whole.
            let first = {
                use std::io::BufRead;
                transcript_lines(&path)?.lines().next()?.ok()?
            };
            let meta: Value = serde_json::from_str(&first).ok()?;
            if meta["type"] != "session_meta" {
                return None;
            }
            let session_cwd = meta["payload"]["cwd"].as_str()?.to_owned();
            if !matches_cwd(&session_cwd, cwd) {
                return None;
            }
            let imported = parse_codex(&read_transcript(&path).ok()?).ok()?;
            let app = imported
                .id
                .as_deref()
                .and_then(|id| known.get(Source::Codex, id));
            if imported.subagent || app.is_some_and(|app| app.archived || app.helper) {
                return None;
            }
            Some(candidate(
                Source::Codex,
                &path,
                session_cwd,
                imported,
                names,
                known,
            ))
        })
        .collect()
}

fn discover_dir(
    dir: &Path,
    source: Source,
    cwd: &Path,
    recursive: bool,
    known: &Known,
) -> Vec<Candidate> {
    let mut files = Vec::new();
    if recursive {
        walk(dir, &mut files);
    } else if let Ok(entries) = fs_err::read_dir(dir) {
        files.extend(
            entries
                .flatten()
                .filter(regular_file)
                .map(|e| e.path())
                .filter(|p| p.extension().is_some_and(|e| e == "jsonl")),
        );
    }
    files
        .into_iter()
        .filter_map(|path| {
            let text = fs_err::read_to_string(&path).ok()?;
            let imported = match source {
                Source::Cursor => parse_cursor(&text).ok()?,
                Source::Claude => parse_claude(&text).ok()?,
                Source::Codex => return None,
            };
            if imported.items.is_empty() {
                return None;
            }
            let app = transcript_id(&path).and_then(|id| known.get(source, &id).cloned());
            if app.is_some_and(|app| app.archived) {
                return None;
            }
            let session_cwd = imported
                .cwd
                .clone()
                .unwrap_or_else(|| cwd.to_string_lossy().into_owned());
            Some(candidate(
                source,
                &path,
                session_cwd,
                imported,
                &HashMap::new(),
                known,
            ))
        })
        .collect()
}

/// The session at `path`, with its id: the one its file says (Codex's rollout header), else the
/// one its file name carries (Claude Code's).
pub fn load(source: Source, path: &Path) -> Result<Imported> {
    let text = read_transcript(path)?;
    let mut imported = match source {
        Source::Codex => parse_codex(&text),
        Source::Cursor => parse_cursor(&text),
        Source::Claude => parse_claude(&text),
    }?;
    if imported.id.is_none() {
        imported.id = transcript_id(path);
    }
    Ok(imported)
}

fn first_user_text(items: &[Item]) -> Option<String> {
    items.iter().find_map(|item| match item {
        Item::Message(Message {
            role: Role::User,
            content,
            ..
        }) => content.iter().find_map(|part| match part {
            Content::InputText { text, .. } if !text.trim().is_empty() => Some(title_of(text)),
            _ => None,
        }),
        _ => None,
    })
}

fn title_of(text: &str) -> String {
    let line = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .to_owned();
    if line.chars().count() > TITLE_LIMIT {
        let cut: String = line.chars().take(TITLE_LIMIT - 1).collect();
        format!("{cut}…")
    } else {
        line
    }
}

fn strip_tag(text: &str, tag: &str) -> String {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find(&open) {
        out.push_str(&rest[..start]);
        match rest[start..].find(&close) {
            Some(end) => rest = &rest[start + end + close.len()..],
            None => {
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out
}

fn unwrap_tag(text: &str, tag: &str) -> String {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    match (text.find(&open), text.find(&close)) {
        (Some(start), Some(end)) if end > start => text[start + open.len()..end].to_owned(),
        _ => text.to_owned(),
    }
}

pub fn clean_cursor_user_text(text: &str) -> String {
    let mut cleaned = text.to_owned();
    for tag in [
        "timestamp",
        "system_reminder",
        "system_notification",
        "open_and_recently_viewed_files",
        "external_links",
        "image_files",
        "git_status",
        "user_info",
    ] {
        cleaned = strip_tag(&cleaned, tag);
    }
    unwrap_tag(&cleaned, "user_query").trim().to_owned()
}

fn text_of(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|part| {
                part["text"]
                    .as_str()
                    .or(part["content"].as_str())
                    .map(str::to_owned)
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn user(text: String) -> Item {
    Item::user_text(text)
}

fn assistant(text: String, phase: Option<String>) -> Item {
    Item::Message(Message {
        kind: MessageTag::Message,
        role: Role::Assistant,
        content: vec![Content::output_text(text)],
        phase,
        id: None,
        native_step: None,
    })
}

fn call(call_id: String, name: String, arguments: String) -> Item {
    Item::FunctionCall(FunctionCall {
        kind: FunctionCallTag::FunctionCall,
        call_id,
        name,
        arguments,
        id: None,
        native_step: None,
    })
}

pub fn parse_codex(text: &str) -> Result<Imported> {
    let mut imported = Imported::default();
    let mut lines = text.lines().filter(|l| !l.trim().is_empty());
    let first = lines.next().context("empty rollout")?;
    let meta: Value = serde_json::from_str(first).context("rollout header is not JSON")?;
    if meta["type"] != "session_meta" {
        bail!("not a Codex rollout: first line is {}", meta["type"]);
    }
    imported.cwd = meta["payload"]["cwd"].as_str().map(str::to_owned);
    imported.id = meta["payload"]["id"]
        .as_str()
        .or(meta["payload"]["session_id"].as_str())
        .map(str::to_owned);
    imported.subagent = meta["payload"]["source"].get("subagent").is_some();
    let mut at = None;
    for line in lines {
        imported.stamp(&at);
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        at = written_at(&record);
        match record["type"].as_str() {
            Some("turn_context") => {
                if let Some(model) = record["payload"]["model"].as_str() {
                    imported.model = Some(model.to_owned());
                }
            }
            Some("response_item") => {}
            _ => continue,
        }
        let payload = &record["payload"];
        match payload["type"].as_str().unwrap_or("") {
            "message" => {
                let body = match payload["role"].as_str() {
                    Some("user") => typed_by_user(payload),
                    _ => text_of(&payload["content"]),
                };
                match payload["role"].as_str() {
                    Some("user") => {
                        let trimmed = body.trim_start();
                        if trimmed.starts_with("<environment_context>")
                            || trimmed.starts_with("<user_instructions>")
                            || trimmed.starts_with("<app-context>")
                            || trimmed.starts_with("<permissions instructions>")
                            || trimmed.is_empty()
                        {
                            continue;
                        }
                        imported.items.push(user(body));
                    }
                    Some("assistant") if !body.trim().is_empty() => {
                        imported.items.push(assistant(
                            body,
                            payload["phase"].as_str().map(str::to_owned),
                        ));
                    }
                    _ => {}
                }
            }
            "function_call" => imported.items.push(call(
                payload["call_id"].as_str().unwrap_or("").to_owned(),
                payload["name"].as_str().unwrap_or("tool").to_owned(),
                payload["arguments"].as_str().unwrap_or("{}").to_owned(),
            )),
            "custom_tool_call" => imported.items.push(call(
                payload["call_id"].as_str().unwrap_or("").to_owned(),
                payload["name"].as_str().unwrap_or("tool").to_owned(),
                serde_json::json!({"input": payload["input"].as_str().unwrap_or("")}).to_string(),
            )),
            "local_shell_call" => imported.items.push(call(
                payload["call_id"].as_str().unwrap_or("").to_owned(),
                "shell".to_owned(),
                payload["action"].to_string(),
            )),
            "function_call_output" | "custom_tool_call_output" => {
                imported.items.push(Item::function_call_output(
                    payload["call_id"].as_str().unwrap_or(""),
                    text_of(&payload["output"]),
                ));
            }
            _ => {}
        }
    }
    imported.stamp(&at);
    finish(&mut imported);
    Ok(imported)
}

pub fn parse_cursor(text: &str) -> Result<Imported> {
    let mut imported = Imported::default();
    let mut counter = 0;
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let role = record["role"].as_str().unwrap_or("");
        let parts = record["message"]["content"].clone();
        match role {
            "user" => {
                let body = clean_cursor_user_text(&text_of(&parts));
                if !body.is_empty() {
                    imported.items.push(user(body));
                }
            }
            "assistant" => {
                for part in parts.as_array().into_iter().flatten() {
                    match part["type"].as_str() {
                        Some("text") => {
                            let body = part["text"].as_str().unwrap_or("").to_owned();
                            if !body.trim().is_empty() {
                                imported.items.push(assistant(body, None));
                            }
                        }
                        Some("tool_use") => {
                            counter += 1;
                            let id = part["id"]
                                .as_str()
                                .map(str::to_owned)
                                .unwrap_or_else(|| format!("cursor-call-{counter}"));
                            imported.items.push(call(
                                id,
                                part["name"].as_str().unwrap_or("tool").to_owned(),
                                part["input"].to_string(),
                            ));
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    if imported.items.is_empty() {
        bail!("no user or assistant messages in the Cursor transcript");
    }
    finish(&mut imported);
    Ok(imported)
}

pub fn parse_claude(text: &str) -> Result<Imported> {
    let mut imported = Imported::default();
    let (mut custom, mut generated) = (None, None);
    let mut at = None;
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        imported.stamp(&at);
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        at = written_at(&record);
        if record["isSidechain"] == true || record["isMeta"] == true {
            continue;
        }
        // A compaction's summary, or a note shown only in the transcript: kept as history, but
        // never what names the session.
        let written =
            record["isCompactSummary"] != true && record["isVisibleInTranscriptOnly"] != true;
        if imported.cwd.is_none()
            && let Some(cwd) = record["cwd"].as_str()
        {
            imported.cwd = Some(cwd.to_owned());
        }
        let message = &record["message"];
        match record["type"].as_str() {
            // The title the user gave the session, else the one Claude Code gave it; the last
            // of each holds.
            Some("custom-title") => {
                if let Some(title) = record["customTitle"]
                    .as_str()
                    .filter(|t| !t.trim().is_empty())
                {
                    custom = Some(title_of(title));
                }
            }
            Some("ai-title") => {
                if let Some(title) = record["aiTitle"].as_str().filter(|t| !t.trim().is_empty()) {
                    generated = Some(title_of(title));
                }
            }
            Some("user") => match &message["content"] {
                Value::String(body) => {
                    if !skip_claude_text(body) {
                        if written && imported.title.is_empty() {
                            imported.title = title_of(body);
                        }
                        imported.items.push(user(body.clone()));
                    }
                }
                Value::Array(parts) => {
                    for part in parts {
                        match part["type"].as_str() {
                            Some("text") => {
                                let body = part["text"].as_str().unwrap_or("");
                                if !skip_claude_text(body) {
                                    if written && imported.title.is_empty() {
                                        imported.title = title_of(body);
                                    }
                                    imported.items.push(user(body.to_owned()));
                                }
                            }
                            Some("tool_result") => imported.items.push(Item::function_call_output(
                                part["tool_use_id"].as_str().unwrap_or(""),
                                text_of(&part["content"]),
                            )),
                            _ => {}
                        }
                    }
                }
                _ => {}
            },
            Some("assistant") => {
                if message["model"]
                    .as_str()
                    .is_some_and(|m| m != "<synthetic>")
                {
                    imported.model = message["model"].as_str().map(str::to_owned);
                }
                if record["isApiErrorMessage"] == true {
                    continue;
                }
                for part in message["content"].as_array().into_iter().flatten() {
                    match part["type"].as_str() {
                        Some("text") => {
                            let body = part["text"].as_str().unwrap_or("").to_owned();
                            if !body.trim().is_empty() {
                                imported.items.push(assistant(body, None));
                            }
                        }
                        Some("tool_use") => imported.items.push(call(
                            part["id"].as_str().unwrap_or("").to_owned(),
                            part["name"].as_str().unwrap_or("tool").to_owned(),
                            part["input"].to_string(),
                        )),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    imported.stamp(&at);
    if imported.items.is_empty() {
        bail!("no user or assistant messages in the Claude session");
    }
    if let Some(title) = custom.or(generated) {
        imported.title = title;
    }
    finish(&mut imported);
    Ok(imported)
}

fn skip_claude_text(text: &str) -> bool {
    let trimmed = text.trim_start();
    trimmed.is_empty()
        || trimmed.starts_with("<command-")
        || trimmed.starts_with("<local-command")
        || trimmed.starts_with("<system-reminder>")
}

fn finish(imported: &mut Imported) {
    let items = std::mem::take(&mut imported.items);
    let mut times = std::mem::take(&mut imported.times);
    times.resize(items.len(), None);
    (imported.items, imported.times) = complete_timed(items.into_iter().zip(times).collect())
        .into_iter()
        .unzip();
    if imported.title.is_empty() {
        imported.title =
            first_user_text(&imported.items).unwrap_or_else(|| "Imported session".to_owned());
    }
}

/// A Codex user message's text, without what Codex put there itself: where the rollout says
/// where each part came from (`content_item_metadata`, one entry a part), only the user's own
/// parts, so AGENTS.md and the harness's notes are not taken for something the user wrote.
fn typed_by_user(payload: &Value) -> String {
    let origins =
        payload["internal_chat_message_metadata_passthrough"]["content_item_metadata"].as_array();
    let Some(origins) = origins else {
        return text_of(&payload["content"]);
    };
    let parts: Vec<Value> = payload["content"]
        .as_array()
        .into_iter()
        .flatten()
        .zip(origins)
        .filter(|(_, origin)| origin["provenance"]["type"] == "user")
        .map(|(part, _)| part.clone())
        .collect();
    text_of(&Value::Array(parts))
}

pub fn complete_tool_calls(items: Vec<Item>) -> Vec<Item> {
    complete_timed(items.into_iter().map(|item| (item, ())).collect())
        .into_iter()
        .map(|(item, ())| item)
        .collect()
}

/// `complete_tool_calls` for items with what goes with each, such as when it was written; an
/// output it adds for a call that has none takes the call's.
fn complete_timed<T: Clone>(items: Vec<(Item, T)>) -> Vec<(Item, T)> {
    let answered: HashSet<String> = items
        .iter()
        .filter_map(|(item, _)| match item {
            Item::FunctionCallOutput(output) => Some(output.call_id.clone()),
            _ => None,
        })
        .collect();
    let mut out = Vec::with_capacity(items.len());
    let mut pending: Vec<(String, T)> = Vec::new();
    for (item, with) in items {
        if !matches!(item, Item::FunctionCall(_) | Item::FunctionCallOutput(_)) {
            for (call_id, at) in pending.drain(..) {
                out.push((Item::function_call_output(call_id, MISSING_RESULT), at));
            }
        }
        if let Item::FunctionCall(call) = &item
            && !answered.contains(&call.call_id)
        {
            pending.push((call.call_id.clone(), with.clone()));
        }
        out.push((item, with));
    }
    for (call_id, at) in pending {
        out.push((Item::function_call_output(call_id, MISSING_RESULT), at));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const CODEX: &str = r#"{"timestamp":"2026-09-04T14:57:11.361Z","ordinal":0,"type":"session_meta","payload":{"session_id":"s1","cwd":"/work/repo","originator":"codex_work_desktop","model_provider":"openai"}}
{"timestamp":"t","ordinal":1,"type":"event_msg","payload":{"type":"task_started","turn_id":"turn1"}}
{"timestamp":"t","ordinal":2,"type":"response_item","payload":{"type":"message","id":"msg_dev","role":"developer","content":[{"type":"input_text","text":"<app-context>desktop context</app-context>"}]}}
{"timestamp":"t","ordinal":3,"type":"response_item","payload":{"type":"message","id":"msg_env","role":"user","content":[{"type":"input_text","text":"<environment_context>cwd=/work/repo</environment_context>"}]}}
{"timestamp":"t","ordinal":4,"type":"response_item","payload":{"type":"message","id":"msg_u","role":"user","content":[{"type":"input_text","text":"Find the retry bug"}]}}
{"timestamp":"t","ordinal":5,"type":"turn_context","payload":{"turn_id":"turn1","cwd":"/work/repo","model":"gpt-5.5"}}
{"timestamp":"t","ordinal":6,"type":"response_item","payload":{"type":"reasoning","id":"rs_1","summary":[],"encrypted_content":"gAAAA"}}
{"timestamp":"t","ordinal":7,"type":"response_item","payload":{"type":"custom_tool_call","id":"ctc_1","status":"completed","call_id":"call_1","name":"exec","input":"rg retry src"}}
{"timestamp":"t","ordinal":8,"type":"response_item","payload":{"type":"custom_tool_call_output","id":"ctco_1","call_id":"call_1","output":[{"type":"input_text","text":"src/a.rs:3: retry"}]}}
{"timestamp":"t","ordinal":9,"type":"response_item","payload":{"type":"function_call","id":"fc_2","call_id":"call_2","name":"shell","arguments":"{\"command\":[\"cat\",\"src/a.rs\"]}"}}
{"timestamp":"t","ordinal":10,"type":"response_item","payload":{"type":"message","id":"msg_a","role":"assistant","content":[{"type":"output_text","text":"The retry loop is in src/a.rs."}]}}
{"timestamp":"t","ordinal":11,"type":"token_usage_record","payload":{"usage":{"input_tokens":10}}}
"#;

    #[test]
    fn codex_import_preserves_assistant_phase() {
        for phase in [
            None,
            Some("commentary"),
            Some("final_answer"),
            Some("future_phase"),
        ] {
            let mut payload = serde_json::json!({
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "reply"}],
            });
            if let Some(phase) = phase {
                payload["phase"] = serde_json::json!(phase);
            }
            let transcript = format!(
                "{}\n{}",
                serde_json::json!({"type": "session_meta", "payload": {"cwd": "/work/repo"}}),
                serde_json::json!({"type": "response_item", "payload": payload}),
            );
            let imported = parse_codex(&transcript).unwrap();
            let [Item::Message(message)] = imported.items.as_slice() else {
                panic!("assistant message must be imported");
            };
            assert_eq!(message.phase.as_deref(), phase);
        }
    }

    #[test]
    fn codex_rollout_keeps_conversation_and_tool_calls_and_drops_injected_context() {
        let imported = parse_codex(CODEX).unwrap();
        assert_eq!(imported.cwd.as_deref(), Some("/work/repo"));
        assert_eq!(imported.model.as_deref(), Some("gpt-5.5"));
        assert_eq!(imported.title, "Find the retry bug");
        let kinds: Vec<&str> = imported.items.iter().map(Item::kind_name).collect();
        assert_eq!(
            kinds,
            vec![
                "user",
                "function_call",
                "function_call_output",
                "function_call",
                "function_call_output",
                "assistant"
            ]
        );
        assert!(
            matches!(&imported.items[1], Item::FunctionCall(c) if c.name == "exec" && c.arguments.contains("rg retry src"))
        );
        assert!(
            matches!(&imported.items[4], Item::FunctionCallOutput(o) if o.call_id == "call_2" && o.output == MISSING_RESULT)
        );
        let text = serde_json::to_string(&imported.items).unwrap();
        assert!(
            !text.contains("gAAAA"),
            "encrypted reasoning must not be imported"
        );
        assert!(!text.contains("app-context"));
    }

    const CURSOR: &str = r#"{"role":"user","message":{"content":[{"type":"text","text":"<timestamp>Tuesday, Sep 8, 2026</timestamp>\n<user_query>\nreview the plan\n</user_query>"}]}}
{"role":"assistant","message":{"content":[{"type":"text","text":"Reading the plan first.\n"},{"type":"tool_use","name":"Read","input":{"path":"/repo/PLAN.md"}}]}}
{"role":"assistant","message":{"content":[{"type":"text","text":"The plan is fine."}]}}
{"type":"turn_ended","status":"success"}
{"role":"user","message":{"content":[{"type":"text","text":"<system_reminder>ask mode</system_reminder><user_query>\nthanks\n</user_query>"}]}}
"#;

    #[test]
    fn cursor_transcript_strips_envelopes_and_synthesizes_tool_results() {
        let imported = parse_cursor(CURSOR).unwrap();
        assert_eq!(imported.title, "review the plan");
        let kinds: Vec<&str> = imported.items.iter().map(Item::kind_name).collect();
        assert_eq!(
            kinds,
            vec![
                "user",
                "assistant",
                "function_call",
                "function_call_output",
                "assistant",
                "user"
            ]
        );
        assert!(
            matches!(&imported.items[2], Item::FunctionCall(c) if c.name == "Read" && c.arguments.contains("PLAN.md"))
        );
        assert!(
            matches!(&imported.items[3], Item::FunctionCallOutput(o) if o.output == MISSING_RESULT)
        );
        assert!(
            matches!(&imported.items[5], Item::Message(m) if serde_json::to_string(&m.content).unwrap().contains("\"thanks\""))
        );
        let text = serde_json::to_string(&imported.items).unwrap();
        assert!(!text.contains("timestamp>"));
        assert!(!text.contains("system_reminder"));
    }

    const CLAUDE: &str = r#"{"type":"queue-operation","operation":"enqueue","sessionId":"s"}
{"type":"user","cwd":"/work/repo","isSidechain":false,"message":{"role":"user","content":[{"type":"text","text":"Fix the flaky test"}]}}
{"type":"assistant","cwd":"/work/repo","isSidechain":false,"message":{"model":"claude-x","role":"assistant","content":[{"type":"thinking","thinking":"hmm","signature":"sig"},{"type":"text","text":"Looking."},{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"cargo test"}}]}}
{"type":"user","cwd":"/work/repo","isSidechain":false,"message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"1 failed"}]}}
{"type":"user","cwd":"/work/repo","isSidechain":true,"message":{"role":"user","content":[{"type":"text","text":"subagent prompt"}]}}
{"type":"user","cwd":"/work/repo","isMeta":true,"message":{"role":"user","content":"<command-name>/clear</command-name>"}}
{"type":"assistant","cwd":"/work/repo","message":{"model":"claude-x","role":"assistant","content":[{"type":"text","text":"Fixed it."}]}}
{"type":"last-prompt","sessionId":"s"}
"#;

    #[test]
    fn claude_session_maps_blocks_and_skips_sidechains_and_meta() {
        let imported = parse_claude(CLAUDE).unwrap();
        assert_eq!(imported.cwd.as_deref(), Some("/work/repo"));
        assert_eq!(imported.model.as_deref(), Some("claude-x"));
        let kinds: Vec<&str> = imported.items.iter().map(Item::kind_name).collect();
        assert_eq!(
            kinds,
            vec![
                "user",
                "assistant",
                "function_call",
                "function_call_output",
                "assistant"
            ]
        );
        assert!(
            matches!(&imported.items[3], Item::FunctionCallOutput(o) if o.call_id == "toolu_1" && o.output == "1 failed")
        );
        let text = serde_json::to_string(&imported.items).unwrap();
        assert!(!text.contains("subagent prompt"));
        assert!(!text.contains("/clear"));
        assert!(!text.contains("\"hmm\""));
    }

    #[test]
    fn discovery_finds_sessions_for_a_workspace_in_all_three_stores() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let cwd = root.join("work/repo");
        fs_err::create_dir_all(&cwd).unwrap();
        let codex = root.join("codex/sessions/2026/09/04");
        fs_err::create_dir_all(&codex).unwrap();
        let json_path = |p: &Path| {
            let encoded = serde_json::to_string(p.to_str().unwrap()).unwrap();
            encoded[1..encoded.len() - 1].to_owned()
        };
        fs_err::write(
            codex.join("rollout-a.jsonl"),
            CODEX.replace("/work/repo", &json_path(&cwd)),
        )
        .unwrap();
        fs_err::write(codex.join("rollout-other.jsonl"), CODEX).unwrap();
        let cursor = root
            .join("cursor/projects")
            .join(encode_project_path(&cwd, false))
            .join("agent-transcripts/abc");
        fs_err::create_dir_all(&cursor).unwrap();
        fs_err::write(cursor.join("abc.jsonl"), CURSOR).unwrap();
        let claude = root
            .join("claude/projects")
            .join(encode_project_path(&cwd, true));
        fs_err::create_dir_all(&claude).unwrap();
        fs_err::write(
            claude.join("s.jsonl"),
            CLAUDE.replace("/work/repo", &json_path(&cwd)),
        )
        .unwrap();
        let roots = Roots {
            codex: root.join("codex"),
            cursor: root.join("cursor"),
            claude: root.join("claude"),
            claude_app: root.join("claude-app"),
        };
        let found = discover(&roots, &cwd, &Known::default());
        let sources: Vec<Source> = found.iter().map(|c| c.source).collect();
        assert_eq!(found.len(), 3, "{found:?}");
        assert!(sources.contains(&Source::Codex));
        assert!(sources.contains(&Source::Cursor));
        assert!(sources.contains(&Source::Claude));
        assert!(
            found
                .iter()
                .all(|c| !c.title.is_empty() && !c.modified.is_empty())
        );
        let codex_candidate = found.iter().find(|c| c.source == Source::Codex).unwrap();
        assert_eq!(codex_candidate.title, "Find the retry bug");
        let loaded = load(Source::Codex, Path::new(&codex_candidate.path)).unwrap();
        assert_eq!(loaded.items.len(), 6);
    }

    #[test]
    fn codex_keeps_only_what_the_user_wrote_where_the_rollout_says_who_wrote_it() {
        let meta = serde_json::json!({"type": "session_meta", "payload": {"cwd": "/work/repo"}});
        let message = |parts: &[(&str, &str)]| {
            serde_json::json!({"type": "response_item", "payload": {
                "type": "message",
                "role": "user",
                "content": parts.iter().map(|(text, _)| serde_json::json!({"type": "input_text", "text": text})).collect::<Vec<_>>(),
                "internal_chat_message_metadata_passthrough": {"content_item_metadata":
                    parts.iter().map(|(_, from)| serde_json::json!({"provenance": {"type": from}})).collect::<Vec<_>>()},
            }})
        };
        let transcript = [
            meta,
            message(&[
                ("# Repository instructions", "agents_md"),
                ("<env/>", "harness"),
            ]),
            message(&[("<page/>", "harness")]),
            message(&[("Tidy the README", "user")]),
        ]
        .map(|line| line.to_string())
        .join("\n");
        let imported = parse_codex(&transcript).unwrap();
        assert_eq!(imported.title, "Tidy the README");
        let kinds: Vec<&str> = imported.items.iter().map(Item::kind_name).collect();
        assert_eq!(
            kinds,
            vec!["user"],
            "only the user's own message is imported"
        );
    }

    #[test]
    fn claude_is_named_by_what_the_user_wrote_not_a_compaction_summary() {
        let transcript = [
            serde_json::json!({"type": "user", "cwd": "/work/repo", "isCompactSummary": true, "isVisibleInTranscriptOnly": true,
                "message": {"role": "user", "content": "Summary of the earlier conversation"}}),
            serde_json::json!({"type": "user", "cwd": "/work/repo",
                "message": {"role": "user", "content": [{"type": "text", "text": "Now ship it"}]}}),
        ]
        .map(|line| line.to_string())
        .join("\n");
        let imported = parse_claude(&transcript).unwrap();
        assert_eq!(imported.title, "Now ship it");
        // The summary stays: it is what the continued session built on.
        assert_eq!(imported.items.len(), 2);
    }

    #[test]
    fn sessions_wear_the_titles_their_tools_gave_them() {
        // Claude Code: the user's own title over the one it generated, the last of each holding.
        let claude = [
            serde_json::json!({"type": "user", "cwd": "/w", "message": {"role": "user", "content": "first words"}}),
            serde_json::json!({"type": "ai-title", "aiTitle": "Generated title"}),
            serde_json::json!({"type": "custom-title", "customTitle": "Old name"}),
            serde_json::json!({"type": "custom-title", "customTitle": "Renamed by the user"}),
        ]
        .map(|line| line.to_string())
        .join("\n");
        assert_eq!(parse_claude(&claude).unwrap().title, "Renamed by the user");
        let generated = claude.lines().take(2).collect::<Vec<_>>().join("\n");
        assert_eq!(parse_claude(&generated).unwrap().title, "Generated title");

        // Codex: the session index's last name for the rollout's id; its subagents are left out.
        let dir = tempfile::tempdir().unwrap();
        let roots = Roots {
            codex: dir.path().join("codex"),
            cursor: dir.path().join("cursor"),
            claude: dir.path().join("claude"),
            claude_app: dir.path().join("claude-app"),
        };
        let work = dir.path().join("work");
        fs_err::create_dir_all(&work).unwrap();
        let sessions = roots.codex.join("sessions");
        fs_err::create_dir_all(&sessions).unwrap();
        let work_json = {
            let encoded = serde_json::to_string(work.to_str().unwrap()).unwrap();
            encoded[1..encoded.len() - 1].to_owned()
        };
        let rollout = |id: &str, source: serde_json::Value| {
            CODEX.replacen(
                r#""payload":{"session_id":"s1","cwd":"/work/repo""#,
                &format!(r#""payload":{{"id":"{id}","source":{source},"cwd":"{work_json}""#,),
                1,
            )
        };
        fs_err::write(
            sessions.join("a.jsonl"),
            rollout("a", serde_json::json!("vscode")),
        )
        .unwrap();
        fs_err::write(
            sessions.join("b.jsonl"),
            rollout("b", serde_json::json!({"subagent": {"other": "guardian"}})),
        )
        .unwrap();
        fs_err::write(
            roots.codex.join("session_index.jsonl"),
            [
                serde_json::json!({"id": "a", "thread_name": "First name"}),
                serde_json::json!({"id": "a", "thread_name": "Fix the retry loop"}),
                serde_json::json!({"id": "b", "thread_name": "Guardian review"}),
            ]
            .map(|line| line.to_string())
            .join("\n"),
        )
        .unwrap();
        let found = discover_recent(&roots, 10, &Known::default());
        let titles: Vec<&str> = found.iter().map(|c| c.title.as_str()).collect();
        assert_eq!(titles, vec!["Fix the retry loop"]);
    }

    #[test]
    fn recent_discovery_bounds_its_reading_not_only_its_results() {
        let dir = tempfile::tempdir().unwrap();
        let roots = Roots {
            codex: dir.path().join("codex"),
            cursor: dir.path().join("cursor"),
            claude: dir.path().join("claude"),
            claude_app: dir.path().join("claude-app"),
        };
        let work = dir.path().join("work");
        fs_err::create_dir_all(&work).unwrap();
        let sessions = roots.codex.join("sessions");
        fs_err::create_dir_all(&sessions).unwrap();
        let at = |path: &Path, age: u64| {
            fs_err::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(SystemTime::now() - std::time::Duration::from_secs(age))
                .unwrap();
        };
        let meta = |source: serde_json::Value| {
            serde_json::json!({"type": "session_meta", "payload": {"cwd": work, "source": source}})
                .to_string()
        };
        // The oldest session is the one to offer.
        let wanted = sessions.join("wanted.jsonl");
        let work_json = {
            let encoded = serde_json::to_string(work.to_str().unwrap()).unwrap();
            encoded[1..encoded.len() - 1].to_owned()
        };
        fs_err::write(&wanted, CODEX.replace("/work/repo", &work_json)).unwrap();
        at(&wanted, 1000);
        // Newer, and ruled out from their first line: they cost no reading of their history.
        for index in 0..20 {
            let path = sessions.join(format!("subagent-{index}.jsonl"));
            fs_err::write(
                &path,
                meta(serde_json::json!({"subagent": {"other": "guardian"}})),
            )
            .unwrap();
            at(&path, 10 + index);
        }
        assert_eq!(discover_recent(&roots, 1, &Known::default()).len(), 1);
        // Newer still, and readable but empty: each costs a read, and only `limit * 3` are read.
        for index in 0..20 {
            let path = sessions.join(format!("empty-{index}.jsonl"));
            fs_err::write(&path, meta(serde_json::json!("vscode"))).unwrap();
            at(&path, index);
        }
        assert!(discover_recent(&roots, 1, &Known::default()).is_empty());
        assert_eq!(discover_recent(&roots, 10, &Known::default()).len(), 1);
    }

    /// Only regular files are read: a symlinked folder that loops back is never followed, and a
    /// FIFO or a symlink named `.jsonl`, or a FIFO in place of Codex's session index, is never
    /// opened, so discovery neither recurses forever nor blocks on a pipe no one writes.
    #[cfg(unix)]
    #[test]
    fn recent_discovery_reads_only_regular_files() {
        let dir = tempfile::tempdir().unwrap();
        let roots = Roots {
            codex: dir.path().join("codex"),
            cursor: dir.path().join("cursor"),
            claude: dir.path().join("claude"),
            claude_app: dir.path().join("claude-app"),
        };
        let work = dir.path().join("work");
        fs_err::create_dir_all(&work).unwrap();
        let sessions = roots.codex.join("sessions");
        fs_err::create_dir_all(&sessions).unwrap();
        let real = sessions.join("real.jsonl");
        fs_err::write(&real, CODEX.replace("/work/repo", work.to_str().unwrap())).unwrap();
        std::os::unix::fs::symlink(&sessions, sessions.join("loop")).unwrap();
        std::os::unix::fs::symlink(&real, sessions.join("link.jsonl")).unwrap();
        let fifo = |path: PathBuf| {
            let made = std::process::Command::new("mkfifo")
                .arg(&path)
                .status()
                .unwrap();
            assert!(made.success(), "mkfifo {}", path.display());
        };
        fifo(sessions.join("pipe.jsonl"));
        fifo(roots.codex.join("session_index.jsonl"));
        let project = roots.claude.join("projects/p");
        fs_err::create_dir_all(&project).unwrap();
        fifo(project.join("pipe.jsonl"));
        let found = discover_recent(&roots, 10, &Known::default());
        assert_eq!(
            found
                .iter()
                .map(|each| each.path.as_str())
                .collect::<Vec<_>>(),
            [real.to_str().unwrap()]
        );
    }

    #[test]
    fn recent_discovery_spans_projects_newest_first_and_skips_lost_folders() {
        let dir = tempfile::tempdir().unwrap();
        let roots = Roots {
            codex: dir.path().join("codex"),
            cursor: dir.path().join("cursor"),
            claude: dir.path().join("claude"),
            claude_app: dir.path().join("claude-app"),
        };
        let [one, two, gone] = ["one", "two", "gone"].map(|name| dir.path().join(name));
        fs_err::create_dir_all(&one).unwrap();
        fs_err::create_dir_all(&two).unwrap();
        let codex = roots.codex.join("sessions/2026/11/24");
        fs_err::create_dir_all(&codex).unwrap();
        let write = |path: PathBuf, text: String, age: u64| {
            fs_err::create_dir_all(path.parent().unwrap()).unwrap();
            fs_err::write(&path, text).unwrap();
            let at = SystemTime::now() - std::time::Duration::from_secs(age);
            fs_err::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(at)
                .unwrap();
        };
        let json_path = |p: &Path| {
            let encoded = serde_json::to_string(p.to_str().unwrap()).unwrap();
            encoded[1..encoded.len() - 1].to_owned()
        };
        write(
            codex.join("rollout-a.jsonl"),
            CODEX.replace("/work/repo", &json_path(&one)),
            30,
        );
        write(
            roots.claude.join("projects/-two/s.jsonl"),
            CLAUDE.replace("/work/repo", &json_path(&two)),
            10,
        );
        // A session whose folder is gone cannot be opened, so it is not offered.
        write(
            roots.claude.join("projects/-gone/s.jsonl"),
            CLAUDE.replace("/work/repo", &json_path(&gone)),
            5,
        );
        let found = discover_recent(&roots, 10, &Known::default());
        let summary: Vec<(Source, Option<String>)> =
            found.iter().map(|c| (c.source, c.cwd.clone())).collect();
        assert_eq!(
            summary,
            vec![
                (Source::Claude, Some(two.to_string_lossy().into_owned())),
                (Source::Codex, Some(one.to_string_lossy().into_owned())),
            ]
        );
        assert_eq!(discover_recent(&roots, 1, &Known::default()).len(), 1);
    }

    #[test]
    fn discovery_keeps_more_than_one_hundred_sessions_searchable() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("workspace");
        fs_err::create_dir_all(&cwd).unwrap();
        let roots = Roots {
            codex: dir.path().join("codex"),
            cursor: dir.path().join("cursor"),
            claude: dir.path().join("claude"),
            claude_app: dir.path().join("claude-app"),
        };
        let codex = roots.codex.join("sessions");
        let cursor = roots
            .cursor
            .join("projects")
            .join(encode_project_path(&cwd, false))
            .join("agent-transcripts");
        fs_err::create_dir_all(&codex).unwrap();
        fs_err::create_dir_all(&cursor).unwrap();
        let cwd_json = {
            let encoded = serde_json::to_string(cwd.to_str().unwrap()).unwrap();
            encoded[1..encoded.len() - 1].to_owned()
        };
        let transcript = CODEX.replace("/work/repo", &cwd_json);
        for index in 0..110 {
            fs_err::write(codex.join(format!("rollout-{index}.jsonl")), &transcript).unwrap();
            fs_err::write(cursor.join(format!("session-{index}.jsonl")), CURSOR).unwrap();
        }
        let found = discover(&roots, &cwd, &Known::default());
        assert_eq!(found.len(), 220);
        for source in [Source::Codex, Source::Cursor] {
            assert_eq!(
                found
                    .iter()
                    .filter(|candidate| candidate.source == source)
                    .count(),
                110
            );
        }
        assert!(
            found
                .windows(2)
                .all(|pair| pair[0].modified >= pair[1].modified)
        );
    }

    #[test]
    fn project_path_encoding_matches_cursor_and_claude_conventions() {
        let path = Path::new("/Users/ada/code/mono.repo");
        assert_eq!(encode_project_path(path, false), "Users-ada-code-mono-repo");
        assert_eq!(encode_project_path(path, true), "-Users-ada-code-mono-repo");
    }

    #[test]
    fn project_is_the_repository_a_session_ran_in() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        // A repository, a folder deep inside it, and a linked worktree kept elsewhere, as
        // Claude Code and Codex make them.
        let repo = home.join("code/release-train");
        let deep = repo.join("crates/core");
        fs_err::create_dir_all(&deep).unwrap();
        fs_err::create_dir_all(repo.join(".git/worktrees/fix")).unwrap();
        fs_err::write(repo.join(".git/worktrees/fix/commondir"), "../..\n").unwrap();
        let worktree = home.join(".claude/worktrees/fix");
        fs_err::create_dir_all(&worktree).unwrap();
        fs_err::write(
            worktree.join(".git"),
            format!("gitdir: {}\n", repo.join(".git/worktrees/fix").display()),
        )
        .unwrap();
        // A plain folder, and the home folder kept in Git.
        let plain = home.join("notes");
        fs_err::create_dir_all(&plain).unwrap();
        fs_err::create_dir_all(home.join(".git")).unwrap();

        let project = |path: &Path| project_under(path, Some(&home));
        assert_eq!(project(&repo).as_deref(), Some("release-train"));
        assert_eq!(project(&deep).as_deref(), Some("release-train"));
        assert_eq!(project(&worktree).as_deref(), Some("release-train"));
        assert_eq!(project(&plain).as_deref(), Some("notes"));
        assert_eq!(project(&home), None);

        // A worktree whose main repository is gone is its own project.
        let orphan = home.join("orphan");
        fs_err::create_dir_all(&orphan).unwrap();
        fs_err::write(orphan.join(".git"), "gitdir: /nowhere/.git/worktrees/x\n").unwrap();
        assert_eq!(project(&orphan).as_deref(), Some("orphan"));
    }

    fn json_path(path: &Path) -> String {
        let encoded = serde_json::to_string(path.to_str().unwrap()).unwrap();
        encoded[1..encoded.len() - 1].to_owned()
    }

    fn written(path: &Path, text: &str, age: u64) {
        fs_err::create_dir_all(path.parent().unwrap()).unwrap();
        fs_err::write(path, text).unwrap();
        let at = SystemTime::now() - std::time::Duration::from_secs(age);
        fs_err::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(at)
            .unwrap();
    }

    /// Codex compresses older rollouts; they are offered, named and read like plain ones.
    #[test]
    fn compressed_codex_rollouts_are_found_and_read() {
        let dir = tempfile::tempdir().unwrap();
        let roots = Roots {
            codex: dir.path().join("codex"),
            cursor: dir.path().join("cursor"),
            claude: dir.path().join("claude"),
            claude_app: dir.path().join("claude-app"),
        };
        let work = dir.path().join("work");
        fs_err::create_dir_all(&work).unwrap();
        let rollout = roots
            .codex
            .join("sessions/2026/11/24/rollout-2026-11-24T14-57-11-s1.jsonl.zst");
        fs_err::create_dir_all(rollout.parent().unwrap()).unwrap();
        let text = CODEX.replace("/work/repo", &json_path(&work));
        fs_err::write(&rollout, zstd::encode_all(text.as_bytes(), 3).unwrap()).unwrap();

        let found = discover_recent(&roots, 10, &Known::default());
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].title, "Find the retry bug");
        assert_eq!(found[0].session.as_deref(), Some("s1"));
        assert_eq!(discover(&roots, &work, &Known::default()).len(), 1);
        let loaded = load(Source::Codex, &rollout).unwrap();
        assert_eq!(loaded.id.as_deref(), Some("s1"));
        assert!(!loaded.items.is_empty());
        // What the Codex app knows: a thread it archived, or one it ran for itself, is left out.
        for session in [
            AppSession {
                archived: true,
                ..AppSession::default()
            },
            AppSession {
                helper: true,
                ..AppSession::default()
            },
        ] {
            let mut known = Known::default();
            known.insert(Source::Codex, "s1".into(), session);
            assert!(discover_recent(&roots, 10, &known).is_empty());
            assert!(discover(&roots, &work, &known).is_empty());
        }
    }

    /// The Claude app's Code sessions keep the app's titles, the sections the user made (a
    /// spawned session in its parent's), the folder the app grouped the rest by, and which
    /// session each was spawned from; an archived one is left out, and one whose worktree is
    /// gone works in the folder the app started it in.
    #[test]
    fn claude_app_sessions_keep_their_titles_sections_and_nesting() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let roots = Roots {
            codex: dir.path().join("codex"),
            cursor: dir.path().join("cursor"),
            claude: home.join(".claude"),
            claude_app: dir.path().join("claude-app"),
        };
        let repo = home.join("release-train");
        let other = home.join("ledger");
        fs_err::create_dir_all(&repo).unwrap();
        fs_err::create_dir_all(&other).unwrap();
        let gone_worktree = repo.join(".claude/worktrees/gone");
        let sessions = roots.claude_app.join("claude-code-sessions/acct/org");
        let record = |local: &str, cli: &str, extra: serde_json::Value| {
            let mut body = serde_json::json!({
                "sessionId": local,
                "cliSessionId": cli,
                "cwd": repo,
                "originCwd": repo,
            });
            for (key, value) in extra.as_object().unwrap() {
                body[key] = value.clone();
            }
            fs_err::create_dir_all(&sessions).unwrap();
            fs_err::write(sessions.join(format!("{local}.json")), body.to_string()).unwrap();
        };
        record(
            "local_lead",
            "lead",
            serde_json::json!({"title": "Plan the release train"}),
        );
        record(
            "local_child",
            "child",
            serde_json::json!({"title": "Draft the rollout checklist", "spawnedFrom": {"sessionId": "local_lead"}}),
        );
        record(
            "local_fin",
            "ledger",
            serde_json::json!({"title": "Ledger", "cwd": other, "originCwd": other}),
        );
        record(
            "local_old",
            "old",
            serde_json::json!({"title": "Old", "isArchived": true}),
        );
        record(
            "local_wt",
            "wt",
            serde_json::json!({"title": "Worktree", "cwd": gone_worktree}),
        );
        fs_err::write(
            roots.claude_app.join("claude_desktop_config.json"),
            serde_json::json!({"preferences": {"epitaxyPrefs": {"dframe-group-scopes": {"acct/org": {
                "groups": [{"id": "g1", "name": "Releases", "mode": "manual"}],
                "assignments": {"code:local_lead": "g1"},
            }}}}})
            .to_string(),
        )
        .unwrap();
        for (cli, folder, age) in [
            ("lead", &repo, 50),
            ("child", &repo, 40),
            ("ledger", &other, 30),
            ("old", &repo, 20),
            ("wt", &gone_worktree, 10),
        ] {
            written(
                &roots.claude.join(format!("projects/-x/{cli}.jsonl")),
                &CLAUDE.replace("/work/repo", &json_path(folder)),
                age,
            );
        }

        let known = Known {
            sessions: claude_app_sessions(&roots.claude_app, Some(&home))
                .into_iter()
                .map(|(id, session)| ((Source::Claude, id), session))
                .collect(),
        };
        let found = discover_recent(&roots, 10, &known);
        let summary: Vec<_> = found
            .iter()
            .map(|c| {
                (
                    c.session.as_deref().unwrap(),
                    c.title.as_str(),
                    c.project.as_deref(),
                    c.parent.as_deref(),
                    c.cwd.as_deref().map(|cwd| Path::new(cwd).to_path_buf()),
                )
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                (
                    "wt",
                    "Worktree",
                    Some("release-train"),
                    None,
                    Some(repo.clone())
                ),
                (
                    "ledger",
                    "Ledger",
                    Some("ledger"),
                    None,
                    Some(other.clone())
                ),
                (
                    "child",
                    "Draft the rollout checklist",
                    Some("Releases"),
                    Some("lead"),
                    Some(repo.clone())
                ),
                (
                    "lead",
                    "Plan the release train",
                    Some("Releases"),
                    None,
                    Some(repo.clone())
                ),
            ]
        );
    }

    #[test]
    fn brought_over_items_keep_the_times_their_lines_were_written() {
        let codex = r#"{"timestamp":"2026-09-04T14:57:11.361Z","type":"session_meta","payload":{"session_id":"s1","cwd":"/work/repo"}}
{"timestamp":"2026-09-04T14:57:12.000Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Find the retry bug"}]}}
{"timestamp":"2026-09-04T14:58:00.500Z","type":"response_item","payload":{"type":"function_call","call_id":"call_1","name":"shell","arguments":"{}"}}
{"timestamp":"2026-09-04T15:01:30.000Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Found it."}]}}
"#;
        let imported = parse_codex(codex).unwrap();
        let kinds: Vec<&str> = imported.items.iter().map(Item::kind_name).collect();
        assert_eq!(
            kinds,
            vec!["user", "function_call", "function_call_output", "assistant"]
        );
        // The output added for the call that had none takes the call's time.
        let at = |time: &str| Some(format!("2026-09-04T{time}Z"));
        assert_eq!(
            imported.times,
            vec![
                at("14:57:12.000"),
                at("14:58:00.500"),
                at("14:58:00.500"),
                at("15:01:30.000")
            ]
        );

        let claude = r#"{"type":"user","timestamp":"2026-09-05T09:00:00.000Z","cwd":"/r","message":{"role":"user","content":"Fix it"}}
{"type":"assistant","timestamp":"2026-09-05T09:03:00.000Z","cwd":"/r","message":{"model":"claude-x","role":"assistant","content":[{"type":"text","text":"Fixed."}]}}
"#;
        let imported = parse_claude(claude).unwrap();
        assert_eq!(
            imported.times,
            vec![
                Some("2026-09-05T09:00:00.000Z".to_owned()),
                Some("2026-09-05T09:03:00.000Z".to_owned())
            ]
        );

        // A file that says no time, or none that reads as one, keeps an entry for each item.
        let untimed = parse_codex(CODEX).unwrap();
        assert_eq!(untimed.times.len(), untimed.items.len());
        assert!(untimed.times.iter().all(Option::is_none));
        let cursor = parse_cursor(CURSOR).unwrap();
        assert_eq!(cursor.times, vec![None; cursor.items.len()]);
    }
}
