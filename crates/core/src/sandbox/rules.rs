//! What a sandboxed thread may ask of GitHub: the decisions alone, on
//! requests as the proxy (`super::proxy`) reads them. The sign-in goes out
//! with a request only when one of these says so.

use anyhow::{Context, Result, bail, ensure};

/// A GitHub repository, its owner and name as GitHub compares them.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Repository {
    owner: String,
    name: String,
}

impl Repository {
    pub fn new(owner: &str, name: &str) -> Option<Self> {
        let plain = |part: &str| {
            !part.is_empty()
                && part.len() <= 100
                && !part.starts_with('.')
                && part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_.".contains(&c))
        };
        (plain(owner) && plain(name)).then(|| Self {
            owner: owner.to_ascii_lowercase(),
            name: name.to_ascii_lowercase(),
        })
    }

    /// `owner/name`, or any address of the repository on github.com.
    pub fn parse(text: &str) -> Option<Self> {
        let page = crate::github_files::repository(text.trim());
        let path = page
            .as_deref()
            .and_then(|page| page.strip_prefix("https://github.com/"))
            .unwrap_or(text.trim());
        let (owner, name) = path.split_once('/')?;
        Self::new(owner, name)
    }
}

impl std::fmt::Display for Repository {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}/{}", self.owner, self.name)
    }
}

/// Which way a Git request goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Service {
    Fetch,
    Push,
}

/// What a request to github.com asks for.
#[derive(Debug, PartialEq, Eq)]
pub enum Web {
    /// The first request of a fetch or a push: what the repository has.
    Refs(Repository, Service),
    Pack(Repository, Service),
    /// A page or a download, as anyone gets it.
    Page,
}

/// Whether a path means one thing to everyone who reads it: `..`, in any
/// spelling, could name another repository than the one checked here.
fn plain_path(path: &str) -> bool {
    let Ok(decoded) = urlencoding::decode(path) else {
        return false;
    };
    path.starts_with('/')
        && !path.contains("//")
        && !decoded.contains(['\\', '\0', '\r', '\n'])
        && decoded.split('/').all(|part| !matches!(part, "." | ".."))
}

/// Reads a request to github.com; an error says why it goes nowhere.
pub fn web(method: &str, path: &str, query: &str) -> Result<Web> {
    ensure!(plain_path(path), "That address can't be read safely");
    let parts: Vec<&str> = path[1..].split('/').collect();
    let repository = |name: &str| {
        Repository::new(parts[0], name.strip_suffix(".git").unwrap_or(name))
            .context("That is no repository on GitHub")
    };
    match (method, parts.as_slice()) {
        ("GET", [_, name, "info", "refs"]) => match query {
            "service=git-upload-pack" => Ok(Web::Refs(repository(name)?, Service::Fetch)),
            "service=git-receive-pack" => Ok(Web::Refs(repository(name)?, Service::Push)),
            _ => bail!("Git's old protocol isn't supported"),
        },
        ("POST", [_, name, "git-upload-pack"]) => Ok(Web::Pack(repository(name)?, Service::Fetch)),
        ("POST", [_, name, "git-receive-pack"]) => Ok(Web::Pack(repository(name)?, Service::Push)),
        ("GET" | "HEAD", _) => Ok(Web::Page),
        _ => bail!("Only fetching, pushing and reading pages work from a protected thread"),
    }
}

/// How a request to GitHub's API goes out.
#[derive(Debug, PartialEq, Eq)]
pub enum Api {
    /// With this computer's sign-in, if it may be used for the repository.
    Signed(Repository),
    /// With it, about nothing in particular.
    Account,
    /// As anyone.
    Anonymous,
    /// A question in GitHub's query language, whose text is yet to be read.
    Query,
}

/// Reads a request to GitHub's API. `allowed` says whether the sign-in may
/// be used for a repository; what may be written is a short list, since the
/// rest of the API can merge, delete, and change who has access.
pub fn api(method: &str, path: &str, allowed: impl Fn(&Repository) -> bool) -> Result<Api> {
    ensure!(plain_path(path), "That address can't be read safely");
    let path = path.trim_end_matches('/');
    let parts: Vec<&str> = path.split('/').skip(1).collect();
    let reads = matches!(method, "GET" | "HEAD");
    match parts.as_slice() {
        [] | [""] | ["rate_limit"] if reads => return Ok(Api::Account),
        ["graphql"] if method == "POST" => return Ok(Api::Query),
        _ => {}
    }
    let ["repos", owner, name, rest @ ..] = parts.as_slice() else {
        if reads {
            return Ok(Api::Anonymous);
        }
        bail!("Only a repository's own pull requests and comments can be written from here");
    };
    let repository = Repository::new(owner, name).context("That is no repository on GitHub")?;
    if !allowed(&repository) {
        ensure!(
            reads,
            "{repository} isn't a repository this thread may write to"
        );
        return Ok(Api::Anonymous);
    }
    let number = |text: &str| !text.is_empty() && text.bytes().all(|c| c.is_ascii_digit());
    let writes = match (method, rest) {
        ("POST", ["pulls"]) => true,
        ("PATCH", ["pulls", n]) => number(n),
        ("POST", ["issues", n, "comments"]) => number(n),
        ("PATCH", ["issues", "comments", n]) => number(n),
        ("POST", ["pulls", n, "comments"]) => number(n),
        ("POST", ["pulls", n, "comments", m, "replies"]) => number(n) && number(m),
        _ => false,
    };
    ensure!(
        reads || writes,
        "A protected thread can read {repository}, push branches, and open and comment on pull requests; it can't do this"
    );
    Ok(Api::Signed(repository))
}

/// Whether a question in GitHub's query language only reads: it holds no
/// other operation than queries, whichever of them would run.
pub fn only_reads(query: &str) -> bool {
    let mut chars = query.char_indices().peekable();
    let mut depth = 0usize;
    while let Some((at, c)) = chars.next() {
        match c {
            '#' => while chars.next_if(|(_, c)| !matches!(c, '\n' | '\r')).is_some() {},
            '"' => {
                let block = query[at..].starts_with("\"\"\"");
                let start = at + if block { 3 } else { 1 };
                let mut end = None;
                let mut from = start;
                while let Some(found) = query[from..].find('"') {
                    let found = from + found;
                    let escaped = if block {
                        query[..found].ends_with('\\')
                    } else {
                        (query.as_bytes()[start..found]
                            .iter()
                            .rev()
                            .take_while(|&&b| b == b'\\')
                            .count())
                            % 2
                            == 1
                    };
                    if !escaped && (!block || query[found..].starts_with("\"\"\"")) {
                        end = Some(found + if block { 3 } else { 1 });
                        break;
                    }
                    from = found + 1;
                }
                let Some(end) = end else {
                    return false;
                };
                while chars.next_if(|(at, _)| *at < end).is_some() {}
            }
            '{' | '(' | '[' => depth += 1,
            '}' | ')' | ']' => match depth.checked_sub(1) {
                Some(less) => depth = less,
                None => return false,
            },
            c if c.is_ascii_alphabetic() || c == '_' => {
                let mut end = at + 1;
                while let Some((at, _)) =
                    chars.next_if(|(_, c)| c.is_ascii_alphanumeric() || *c == '_')
                {
                    end = at + 1;
                }
                if depth == 0 && matches!(&query[at..end], "mutation" | "subscription") {
                    return false;
                }
            }
            _ => {}
        }
    }
    depth == 0
}

/// One change a push asks for.
#[derive(Debug, PartialEq, Eq)]
pub struct Change {
    pub name: String,
    pub deletes: bool,
}

/// Reads the changes a push asks for from the start of its body: `None`
/// while there is more of them to come.
pub fn changes(body: &[u8]) -> Result<Option<Vec<Change>>> {
    let mut changes = Vec::new();
    let mut at = 0;
    loop {
        let Some(length) = body.get(at..at + 4) else {
            return Ok(None);
        };
        let length = std::str::from_utf8(length)
            .ok()
            .filter(|text| text.bytes().all(|c| c.is_ascii_hexdigit()))
            .and_then(|text| usize::from_str_radix(text, 16).ok())
            .context("That push can't be read")?;
        if length == 0 {
            return Ok(Some(changes));
        }
        ensure!(length > 4, "That push can't be read");
        let Some(line) = body.get(at + 4..at + length) else {
            return Ok(None);
        };
        at += length;
        let line = line.split(|&byte| byte == 0).next().unwrap_or_default();
        let line = std::str::from_utf8(line)
            .context("That push names a branch that isn't text")?
            .trim_end_matches('\n');
        let id = |text: &str| {
            matches!(text.len(), 40 | 64) && text.bytes().all(|c| c.is_ascii_hexdigit())
        };
        if line.strip_prefix("shallow ").is_some_and(id) {
            continue;
        }
        let mut words = line.splitn(3, ' ');
        let (Some(old), Some(new), Some(name)) = (words.next(), words.next(), words.next()) else {
            bail!("That kind of push can't be checked, so it isn't sent");
        };
        ensure!(
            id(old) && id(new),
            "That kind of push can't be checked, so it isn't sent"
        );
        changes.push(Change {
            name: name.to_owned(),
            deletes: new.bytes().all(|c| c == b'0'),
        });
    }
}

/// Whether a push may go out: to branches, never removing one, and to the
/// default branch only when the computer's owner said so. `default` is `None`
/// when nobody could say which it is.
pub fn push(changes: &[Change], default: Option<&str>, to_default: bool) -> Result<()> {
    for change in changes {
        let Some(branch) = change.name.strip_prefix("refs/heads/") else {
            bail!(
                "Protected threads push branches only, and {} is not one",
                change.name
            );
        };
        ensure!(
            !change.deletes,
            "Protected threads can't delete branches on GitHub ({branch})"
        );
        if to_default {
            continue;
        }
        let default = default.context(
            "GitHub didn't say which branch is the main one, so nothing is pushed. Try again in a minute",
        )?;
        ensure!(
            branch != default && !matches!(branch, "main" | "master"),
            "Protected threads can't push to {branch}. Push another branch and open a pull request"
        );
    }
    Ok(())
}

/// The answer that tells Git why a push was turned away, as a server that took
/// none of its changes would: what a plain error says never reaches whoever
/// pushed. `start` is the push's own beginning, which names how it reads one.
pub fn turned_away(start: &[u8], changes: &[Change], why: &str) -> Vec<u8> {
    let line = |text: &[u8]| {
        let mut line = format!("{:04x}", text.len() + 4).into_bytes();
        line.extend_from_slice(text);
        line
    };
    let why = why.replace(char::is_control, " ");
    let mut report = line(b"unpack ok\n");
    for change in changes {
        // A line holds less than 64 KiB, and a name far less than that.
        report.extend(line(format!("ng {} {why}\n", change.name).as_bytes()));
    }
    report.extend(b"0000");
    let first = start
        .split(|&byte| byte == b'\n')
        .next()
        .unwrap_or_default();
    let banded = String::from_utf8_lossy(first)
        .split(['\0', ' '])
        .any(|word| word == "side-band-64k");
    if !banded {
        return report;
    }
    let mut answer = Vec::new();
    for part in report.chunks(60_000) {
        let mut band = vec![1];
        band.extend_from_slice(part);
        answer.extend(line(&band));
    }
    answer.extend(b"0000");
    answer
}

/// The sites a protected thread may reach beside GitHub, for the packages
/// and tools a build fetches.
pub const SITES: &[&str] = &[
    "codeload.github.com",
    "crates.io",
    "files.pythonhosted.org",
    "index.crates.io",
    "nodejs.org",
    "objects.githubusercontent.com",
    "proxy.golang.org",
    "pypi.org",
    "raw.githubusercontent.com",
    "registry.npmjs.org",
    "registry.yarnpkg.com",
    "release-assets.githubusercontent.com",
    "repo.maven.apache.org",
    "rubygems.org",
    "static.crates.io",
    "static.rust-lang.org",
    "sum.golang.org",
];

/// Where Claude Code signs in and asks its models.
pub const CLAUDE: &[&str] = &[
    "api.anthropic.com",
    "claude.ai",
    "console.anthropic.com",
    "platform.claude.com",
];

/// Whether `host` is `site`, or under it for a site written `*.example.com`.
pub fn is_site(host: &str, site: &str) -> bool {
    let (host, site) = (host.to_ascii_lowercase(), site.trim().to_ascii_lowercase());
    match site.strip_prefix("*.") {
        Some(parent) => host
            .strip_suffix(parent)
            .is_some_and(|rest| rest.len() > 1 && rest.ends_with('.')),
        None => host == site,
    }
}

/// Whether an address is on the internet: a name can be made to lead to this
/// computer, its network, or the service that hands a cloud machine its keys.
pub fn is_public(ip: std::net::IpAddr) -> bool {
    use std::net::IpAddr;
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !(ip.is_unspecified()
                || ip.is_loopback()
                || ip.is_private()
                || ip.is_link_local()
                || ip.is_multicast()
                || ip.is_broadcast()
                || ip.is_documentation()
                || a == 0
                || a >= 240
                || (a == 100 && (64..128).contains(&b))
                || (a == 192 && b == 0 && c == 0)
                || (a == 198 && (18..20).contains(&b)))
        }
        IpAddr::V6(ip) => {
            if let Some(v4) = ip.to_ipv4_mapped() {
                return is_public(IpAddr::V4(v4));
            }
            // Everything given out so far is under 2000::/3; of that, the
            // tunnels to IPv4 (2002::/16, 2001::/32) and the documentation's.
            let [a, b, ..] = ip.segments();
            (a & 0xe000) == 0x2000 && a != 0x2002 && !(a == 0x2001 && (b == 0 || b == 0xdb8))
        }
    }
}

#[cfg(test)]
#[path = "rules_tests.rs"]
mod tests;
