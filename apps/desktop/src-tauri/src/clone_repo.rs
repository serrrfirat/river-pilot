//! Cloning a remote repository to work in, for setup and Settings: the window
//! asks for a repository by its URL (or `owner/name` on GitHub) instead of a
//! folder already on disk, and gets back the folder it was cloned into.
//!
//! Git runs with the user's own configuration, so the credential helper or SSH
//! key that already reaches their repositories reaches them here too. It never
//! prompts: a repository that needs a sign-in Git does not have fails with what
//! Git said, which the form shows.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use river_pilot_harness::environment::{self, Grouped, Leftovers};

/// How long a clone may take before it is given up, its processes ended.
const LIMIT: Duration = Duration::from_secs(15 * 60);

/// Where a repository is cloned when the window names no folder: `~/Projects`.
fn default_parent() -> PathBuf {
    river_pilot_core::instance::home_dir().join("Projects")
}

/// A repository, as typed, made into a URL Git can clone and the folder name
/// it takes: `owner/name` is GitHub's, a host with no scheme
/// (`github.com/owner/name`) is reached over HTTPS, and a full URL (HTTPS,
/// SSH, `git@host:owner/name`, `file://`) is kept as it is. `None` for
/// anything else, including what Git would read as an option.
pub(crate) fn parse(input: &str) -> Option<(String, String)> {
    let input = input.trim().trim_end_matches('/');
    if input.is_empty() || input.starts_with('-') || input.chars().any(char::is_whitespace) {
        return None;
    }
    let lower = input.to_ascii_lowercase();
    let url = if ["https://", "http://", "ssh://", "git://", "file://"]
        .iter()
        .any(|scheme| lower.starts_with(scheme))
        || is_scp_like(input)
    {
        input.to_owned()
    } else {
        let parts: Vec<&str> = input.split('/').collect();
        match parts.as_slice() {
            [owner, name] if segment(owner) && segment(name) => {
                format!("https://github.com/{owner}/{name}")
            }
            [host, rest @ ..] if host.contains('.') && rest.len() >= 2 => {
                format!("https://{input}")
            }
            _ => return None,
        }
    };
    let last = url.rsplit(['/', ':']).next()?;
    let name = last.strip_suffix(".git").unwrap_or(last);
    segment(name).then(|| (url.clone(), name.to_owned()))
}

/// `git@github.com:owner/name.git`: a user and host before a colon, a path after.
fn is_scp_like(input: &str) -> bool {
    match input.split_once(':') {
        Some((before, after)) => before.contains('@') && !before.contains('/') && !after.is_empty(),
        None => false,
    }
}

/// One path segment that is safe as a folder name: no separators, no `.`/`..`.
fn segment(part: &str) -> bool {
    !part.is_empty()
        && part != "."
        && part != ".."
        && part
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// What to do with the folder a clone goes into, as it is now.
enum Destination {
    /// Absent or empty: clone into it.
    Clone,
    /// Already a Git checkout (an earlier clone of it, say): use it as it is.
    Existing,
}

fn destination(target: &Path) -> Result<Destination, String> {
    match std::fs::read_dir(target) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Destination::Clone),
        Err(error) => Err(format!("Can’t use {}: {error}", target.display())),
        Ok(mut entries) => {
            if target.join(".git").exists() {
                Ok(Destination::Existing)
            } else if entries.next().is_none() {
                Ok(Destination::Clone)
            } else {
                Err(format!(
                    "{} already has files in it. Choose another location.",
                    target.display()
                ))
            }
        }
    }
}

/// The line of Git's error output worth showing: its last `fatal:` or
/// `error:` line without the prefix, or else its last line.
fn git_error(stderr: &[u8]) -> String {
    let text = String::from_utf8_lossy(stderr);
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let line = lines
        .iter()
        .rev()
        .find(|line| line.starts_with("fatal:") || line.starts_with("error:"))
        .or(lines.last())
        .copied()
        .unwrap_or("Git couldn’t clone the repository.");
    let line = line
        .strip_prefix("fatal:")
        .or_else(|| line.strip_prefix("error:"))
        .unwrap_or(line)
        .trim();
    let mut message = line.to_owned();
    if let Some(first) = message.get(..1) {
        message.replace_range(..1, &first.to_uppercase());
    }
    message
}

/// Clones `repository` into `parent` (`~/Projects` when absent) and returns
/// the folder it is in. A folder there that is already a Git checkout is
/// returned as it is, so trying again after a clone that finished is no error.
#[tauri::command]
pub async fn clone_repository(
    repository: String,
    parent: Option<String>,
) -> Result<String, String> {
    let (url, name) = parse(&repository)
        .ok_or_else(|| "Enter a repository URL, or owner/name for GitHub.".to_owned())?;
    let parent = parent
        .map(|parent| parent.trim().to_owned())
        .filter(|parent| !parent.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(default_parent);
    if !parent.is_absolute() {
        return Err("Choose a full path to clone into.".to_owned());
    }
    let target = parent.join(&name);
    let probe = target.clone();
    let found = tokio::task::spawn_blocking(move || destination(&probe))
        .await
        .map_err(|error| error.to_string())??;
    if let Destination::Existing = found {
        return Ok(target.display().to_string());
    }
    tokio::fs::create_dir_all(&parent)
        .await
        .map_err(|error| format!("Can’t create {}: {error}", parent.display()))?;
    let mut git = environment::grouped("git")
        .await
        .unwrap_or_else(|_| Grouped::new("git"));
    git.args(["clone", "--"])
        .arg(&url)
        .arg(&target)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null());
    let output = match git.output(Some(LIMIT), Leftovers::Keep).await {
        Ok(output) => output,
        Err(error) if error.kind() == std::io::ErrorKind::TimedOut => {
            return Err("The clone took too long and was stopped.".to_owned());
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err("Git isn’t installed. Install Git, then try again.".to_owned());
        }
        Err(error) => return Err(error.to_string()),
    };
    if output.status.success() {
        Ok(target.display().to_string())
    } else {
        Err(git_error(&output.stderr))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_what_people_paste() {
        let cases = [
            ("owner/repo", "https://github.com/owner/repo", "repo"),
            (
                "github.com/owner/repo",
                "https://github.com/owner/repo",
                "repo",
            ),
            (
                " https://github.com/owner/repo.git ",
                "https://github.com/owner/repo.git",
                "repo",
            ),
            (
                "https://github.com/owner/repo/",
                "https://github.com/owner/repo",
                "repo",
            ),
            (
                "git@github.com:owner/repo.git",
                "git@github.com:owner/repo.git",
                "repo",
            ),
            (
                "ssh://git@host.example/x/y.git",
                "ssh://git@host.example/x/y.git",
                "y",
            ),
            (
                "gitlab.com/group/sub/proj",
                "https://gitlab.com/group/sub/proj",
                "proj",
            ),
            ("file:///tmp/source", "file:///tmp/source", "source"),
        ];
        for (input, url, name) in cases {
            assert_eq!(
                parse(input),
                Some((url.to_owned(), name.to_owned())),
                "{input}"
            );
        }
    }

    #[test]
    fn refuses_what_is_not_a_repository() {
        for input in [
            "",
            "repo",
            "--upload-pack=touch /tmp/x",
            "owner/repo extra",
            "https://github.com/owner/..",
            "a/b/c",
            "/local/path",
        ] {
            assert_eq!(parse(input), None, "{input}");
        }
    }

    #[test]
    fn shows_gits_own_reason() {
        let stderr = b"Cloning into 'repo'...\nremote: Repository not found.\nfatal: repository 'https://github.com/o/r/' not found\n";
        assert_eq!(
            git_error(stderr),
            "Repository 'https://github.com/o/r/' not found"
        );
        assert_eq!(git_error(b""), "Git couldn\u{2019}t clone the repository.");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn clones_then_reuses_the_checkout() {
        let root = std::env::temp_dir().join(format!("clone-repo-{}", uuid::Uuid::new_v4()));
        let source = root.join("source");
        std::fs::create_dir_all(&source).unwrap();
        let git = |args: &[&str], dir: &Path| {
            let status = std::process::Command::new("git")
                .args(args)
                .current_dir(dir)
                .env("GIT_AUTHOR_NAME", "Test")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "Test")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?}");
        };
        git(&["init", "-q"], &source);
        git(&["commit", "-q", "--allow-empty", "-m", "first"], &source);
        let parent = root.join("projects");
        let url = format!("file://{}", source.display());
        let cloned = clone_repository(url.clone(), Some(parent.display().to_string()))
            .await
            .unwrap();
        assert_eq!(PathBuf::from(&cloned), parent.join("source"));
        assert!(parent.join("source/.git").exists());
        let again = clone_repository(url, Some(parent.display().to_string()))
            .await
            .unwrap();
        assert_eq!(again, cloned);

        std::fs::create_dir_all(root.join("busy/source")).unwrap();
        std::fs::write(root.join("busy/source/file"), "x").unwrap();
        let busy = clone_repository(
            format!("file://{}", source.display()),
            Some(root.join("busy").display().to_string()),
        )
        .await
        .unwrap_err();
        assert!(busy.contains("already has files"), "{busy}");
        std::fs::remove_dir_all(&root).unwrap();
    }
}
