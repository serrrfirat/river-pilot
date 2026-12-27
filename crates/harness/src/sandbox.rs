//! Runs a thread's commands and file tools where no sign-in or key of this
//! computer can be reached (`docs/sandbox.md`).
//!
//! Each command gets namespaces of its own from bubblewrap (`bwrap`): it sees
//! the system's programs, its own checkout, a home folder of its own and
//! nothing else of the disk, no other process, and no network but a proxy of
//! this daemon's, which holds the sign-ins and adds them on the way out
//! (`river_pilot_core::sandbox`). What a command may see is listed (`Spec`), so
//! a key kept somewhere new is hidden from the first day.
//!
//! The file tools run inside too, in a helper this executable is (`FLAG`):
//! a link a command left in its checkout then leads the tool that follows it
//! no further than the command itself could go. So do River Pilot's own `git`
//! and `gh` (`own_command`), since a checkout can carry configuration that
//! makes them run something.
//!
//! Linux only. Elsewhere a sandbox asked for is one that cannot start, and
//! the thread's tools fail rather than run without it.

use std::{
    ffi::{OsStr, OsString},
    path::{Component, Path, PathBuf},
};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

use crate::{ops::Discovery, tools::Operation};

#[cfg(unix)]
pub mod hands;

/// The argument that starts this executable as a sandbox's helper.
pub const FLAG: &str = "--river-pilot-sandbox";

/// Where the sandbox keeps what River Pilot puts in it.
const INSIDE: &str = "/run/river-pilot";
/// The port inside the sandbox that leads to the daemon's proxy.
const PORT: u16 = 3128;
/// What `gh` is given for a token: it asks for nothing without one. The proxy
/// puts the real one in its place.
const PLACEHOLDER: &str = "river-pilot-sandbox";

/// What an agent whose commands run in a sandbox is told of the way out.
pub const GITHUB: &str = "This computer protects its sign-ins. Commands run in a sandbox with no key in it, and reach GitHub and the usual package sites through River Pilot, which signs what is allowed. Work with GitHub like this: commit on a branch of your own and send it with `git push origin <branch>`, without `-u`, since the repository's settings and hooks can't be changed; open a pull request with `gh api repos/OWNER/NAME/pulls -f title=… -f head=… -f base=… -f body=…`, since `gh pr` and other GraphQL calls are refused. Unless the user allowed it, the main branch, tags and deleting a branch are refused too. What is refused says why: tell the user rather than look for a way round. Nothing a command starts in the background outlives it.";

/// The folders of `/etc` and the files in it a program needs to run. The rest
/// stays out of sight: a service's own keys are often there.
const ETC: &[&str] = &[
    "alternatives",
    "bash.bashrc",
    "ca-certificates",
    "ca-certificates.conf",
    "crypto-policies",
    "debian_version",
    "fonts",
    "group",
    "host.conf",
    "hosts",
    "inputrc",
    "java-17-openjdk",
    "java-21-openjdk",
    "ld.so.cache",
    "ld.so.conf",
    "ld.so.conf.d",
    "locale.alias",
    "localtime",
    "lsb-release",
    "magic",
    "mime.types",
    "nsswitch.conf",
    "os-release",
    "passwd",
    "pki/ca-trust",
    "pki/tls/certs",
    "profile",
    "profile.d",
    "protocols",
    "python3",
    "redhat-release",
    "services",
    "shells",
    "ssl/certs",
    "ssl/openssl.cnf",
    "timezone",
];

/// The folders of the home folder that hold programs, never a sign-in.
const TOOLCHAINS: &[&str] = &[
    ".asdf",
    ".bun/bin",
    ".cargo/bin",
    ".deno/bin",
    ".fnm",
    ".local/bin",
    ".local/lib",
    ".local/share/claude",
    ".local/share/fnm",
    ".local/share/mise",
    ".local/share/pipx",
    ".local/share/uv",
    ".nvm",
    ".pyenv",
    ".rbenv",
    ".rustup",
    ".sdkman/candidates",
    ".volta",
    "go/bin",
];

/// The variables of this process a sandboxed command gets. Any other may
/// hold a key.
const ENV: &[&str] = &[
    "BUN_INSTALL",
    "COLORTERM",
    "DENO_INSTALL",
    "GOROOT",
    "JAVA_HOME",
    "LANG",
    "LANGUAGE",
    "LOGNAME",
    "NVM_DIR",
    "PYENV_ROOT",
    "RBENV_ROOT",
    "RUSTUP_HOME",
    "RUSTUP_TOOLCHAIN",
    "SHELL",
    "TERM",
    "TZ",
    "USER",
    "VOLTA_HOME",
];

/// The folders of a checkout's Git data: the one its worktrees share, and
/// its own. The same for a checkout that is no worktree.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Git {
    pub common: PathBuf,
    pub dir: PathBuf,
}

/// A folder a thread works in: the whole checkout when it is in one.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Checkout {
    pub workspace: PathBuf,
    #[serde(default)]
    pub git: Option<Git>,
    /// The daemon's proxy as this checkout may use it.
    pub proxy: PathBuf,
}

impl Checkout {
    /// Whether it is still where it was. A worktree removed and made again
    /// elsewhere in its repository is another one.
    pub fn stands(&self) -> bool {
        self.workspace.is_dir() && self.git.as_ref().is_none_or(|git| git.dir.is_dir())
    }
}

/// What every sandbox of this computer shares.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Shared {
    /// The home folder, which every sandbox has another folder in place of.
    pub home: PathBuf,
    /// Never visible, wherever they are: River Pilot's data and settings.
    pub hidden: Vec<PathBuf>,
    /// Folders a sandbox may read beside the system's own.
    pub readable: Vec<PathBuf>,
    /// The certificates a sandbox trusts: the system's and the proxy's.
    pub certificates: PathBuf,
    /// Git's settings inside, in place of the system's.
    pub git_config: PathBuf,
    /// This executable.
    pub helper: PathBuf,
}

/// Everything one sandbox may see and change.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Spec {
    pub shared: Shared,
    pub checkout: Checkout,
    /// The folder that is the home folder inside.
    pub private_home: PathBuf,
    /// More folders to read, such as the thread's saved outputs.
    pub readable: Vec<PathBuf>,
    /// More folders to change, such as the thread's `TMPDIR`.
    pub writable: Vec<PathBuf>,
    /// The folder of files sent to threads, of which a command sees the ones
    /// it names (`named_in`): it holds every thread's.
    pub attachments: Option<PathBuf>,
    /// More to read, shown at another path than its own.
    pub shown: Vec<(PathBuf, PathBuf)>,
    /// The folder that is `/tmp` inside, where a thread's commands leave each
    /// other files; `None` for an empty one.
    pub tmp: Option<PathBuf>,
    /// Whether the checkout can only be read.
    pub read_only: bool,
    /// Whether the settings and hooks of the checkout's repository can be
    /// changed, as River Pilot's own Git must.
    pub git_settings: bool,
}

/// What a helper is asked, on its standard input or its command line.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Request {
    Run {
        cwd: PathBuf,
        operation: Operation,
    },
    Discover {
        cwd: PathBuf,
        skill_roots: Vec<PathBuf>,
    },
    ReadSkill {
        path: String,
    },
}

/// The sandbox of a computer that has one on (`install`).
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub shared: Option<Shared>,
    /// The home folder of River Pilot's own `git` and `gh`.
    pub own_home: PathBuf,
    /// The proxy as River Pilot's own `git` and `gh` use it outside a checkout
    /// of `checkouts`.
    pub own_proxy: PathBuf,
    /// Each checkout as it was before a sandboxed command first ran in it:
    /// what one says of itself after that is the thread's word.
    pub checkouts: Vec<Checkout>,
}

impl State {
    pub fn read(path: &Path) -> Result<Self> {
        let raw = fs_err::read_to_string(path)?;
        serde_json::from_str(&raw).with_context(|| format!("reading {}", path.display()))
    }

    /// The recorded checkout `path` is in.
    pub fn checkout(&self, path: &Path) -> Option<&Checkout> {
        self.checkouts
            .iter()
            .filter(|checkout| path.starts_with(&checkout.workspace) && checkout.stands())
            .max_by_key(|checkout| checkout.workspace.components().count())
    }
}

/// Where the state is that River Pilot's own `git` and `gh` are sandboxed by.
static OWN: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// From here on this process runs its own `git` and `gh` in a sandbox, by the
/// `State` at `path`.
pub fn install(path: PathBuf) {
    let _ = OWN.set(path);
}

/// The checkout `folder` is in, read from its disk: its top folder and its
/// Git data. A folder in none is itself.
pub fn checkout_of(folder: &Path) -> Result<(PathBuf, Option<Git>)> {
    let folder = fs_err::canonicalize(folder)?;
    for top in folder.ancestors() {
        let entry = top.join(".git");
        let Ok(kind) = std::fs::symlink_metadata(&entry) else {
            continue;
        };
        if kind.is_dir() {
            let git = Git {
                common: entry.clone(),
                dir: entry,
            };
            return Ok((top.to_path_buf(), Some(git)));
        }
        if !kind.is_file() {
            bail!("{} is not a folder or a file", entry.display());
        }
        let text = fs_err::read_to_string(&entry)?;
        let named = text
            .strip_prefix("gitdir:")
            .map(str::trim)
            .with_context(|| format!("{} names no Git folder", entry.display()))?;
        let dir = fs_err::canonicalize(top.join(named))?;
        let common = match std::fs::read_to_string(dir.join("commondir")) {
            Ok(common) => fs_err::canonicalize(dir.join(common.trim()))?,
            Err(_) => dir.clone(),
        };
        // Git's own record of the worktree, in the repository: a `.git` file
        // cannot claim a repository that does not know this folder.
        if common != dir {
            let back = fs_err::read_to_string(dir.join("gitdir"))?;
            let back = fs_err::canonicalize(back.trim())?;
            if back != entry || dir.parent() != Some(common.join("worktrees").as_path()) {
                bail!(
                    "{} is not a worktree of {}",
                    top.display(),
                    common.display()
                );
            }
        }
        return Ok((top.to_path_buf(), Some(Git { common, dir })));
    }
    Ok((folder, None))
}

/// Whether one path holds the other.
fn overlap(a: &Path, b: &Path) -> bool {
    a.starts_with(b) || b.starts_with(a)
}

impl Shared {
    /// Fails for a folder that holds a key, or may: a thread given it as its
    /// folder would see everything in it. `allowed` names folders inside
    /// hidden ones that hold checkouts only.
    pub fn check_folder(&self, folder: &Path, allowed: &[PathBuf]) -> Result<()> {
        let refuse = || {
            bail!(
                "{} can't be a protected thread's folder: it may hold this computer's sign-ins. Use a project's own folder",
                folder.display()
            )
        };
        let in_allowed = allowed
            .iter()
            .any(|dir| folder != dir && folder.starts_with(dir));
        if self.home.starts_with(folder) || self.hidden.iter().any(|dir| dir.starts_with(folder)) {
            return refuse();
        }
        if in_allowed {
            return Ok(());
        }
        if self.hidden.iter().any(|dir| folder.starts_with(dir)) {
            return refuse();
        }
        if let Ok(inside) = folder.strip_prefix(&self.home) {
            // Programs keep their sign-ins in the home folder's dot folders.
            let dotted = inside.components().next().is_some_and(
                |first| matches!(first, Component::Normal(name) if name.as_encoded_bytes().starts_with(b".")),
            );
            return if dotted { refuse() } else { Ok(()) };
        }
        let system = [
            "/bin", "/boot", "/dev", "/etc", "/lib", "/lib64", "/proc", "/root", "/run", "/sbin",
            "/sys", "/usr",
        ];
        if system.iter().any(|dir| folder.starts_with(dir))
            || folder.components().count() < 3
            || folder == Path::new("/var/lib")
        {
            return refuse();
        }
        Ok(())
    }

    /// The home folder's program folders that exist and lead to no hidden one.
    fn toolchains(&self) -> Vec<PathBuf> {
        TOOLCHAINS
            .iter()
            .map(|name| self.home.join(name))
            .filter(|path| {
                std::fs::symlink_metadata(path).is_ok_and(|entry| entry.is_dir())
                    && std::fs::canonicalize(path)
                        .is_ok_and(|real| !self.hidden.iter().any(|dir| overlap(&real, dir)))
            })
            .collect()
    }
}

/// The shells a program may start a command with. Where it is kept apart
/// from what it works on, each is this executable (`hands`).
const SHELLS: &[&str] = &["ash", "bash", "dash", "fish", "ksh", "sh", "zsh"];

/// A program that signs itself in, Claude Code, kept apart from what a thread
/// works on: here is its sign-in and nothing a thread can change, and every
/// command it starts runs in the thread's own sandbox, where nothing of its
/// sign-in is. River Pilot shows it the folder its sign-in is in, and never
/// looks inside.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Apart {
    pub shared: Shared,
    /// The folder it keeps its sign-in and its sessions in.
    pub sign_in: PathBuf,
    /// The daemon's proxy, as this program may use it: to its own service.
    pub proxy: PathBuf,
    /// The socket its commands are taken from (`hands::Hands`).
    pub hands: PathBuf,
    /// What it writes down of its commands' output, for them to read.
    pub written: PathBuf,
}

impl Apart {
    /// Where it finds the folder with its sign-in.
    pub const SIGN_IN: &str = "/run/river-pilot/claude";
    /// Where it writes its commands' output, and they read it.
    pub const WRITTEN: &str = "/run/river-pilot/claude-tmp";
    /// The file of the MCP servers River Pilot serves it.
    pub const SERVERS: &str = "/run/river-pilot/servers.json";

    /// bubblewrap's arguments for `program` with `args`, told it is in `cwd`,
    /// an empty folder here. `servers` is the file with the MCP servers it is
    /// served, on `ports` of this computer.
    pub fn arguments(
        &self,
        cwd: &Path,
        path: &OsStr,
        servers: Option<&Path>,
        ports: &[u16],
        program: &Path,
        args: &[String],
    ) -> Result<Vec<OsString>> {
        let shared = &self.shared;
        let program = std::fs::canonicalize(program)
            .with_context(|| format!("finding {}", program.display()))?;
        let mut out = Arguments::system();
        for path in shared.toolchains() {
            out.mount("--ro-bind", &path);
        }
        out.mount("--ro-bind", &program);
        out.hide(shared);
        out.add("--tmpfs", &[cwd.as_os_str()]);

        // Any shell it starts hands the command over instead.
        let mut shells: Vec<PathBuf> = SHELLS
            .iter()
            .flat_map(|name| {
                ["/usr/bin", "/bin", "/usr/local/bin"].map(|dir| Path::new(dir).join(name))
            })
            .filter_map(|shell| std::fs::canonicalize(shell).ok())
            .collect();
        shells.sort();
        shells.dedup();
        for shell in shells {
            out.mount_at("--ro-bind", &shared.helper, &shell);
        }

        let inside = Path::new(INSIDE);
        out.mount_at("--ro-bind", &shared.helper, &inside.join("helper"));
        out.mount_at("--ro-bind", &self.proxy, &inside.join("proxy"));
        out.mount_at("--ro-bind", &self.hands, &inside.join("hands"));
        out.mount_at("--bind", &self.sign_in, Path::new(Self::SIGN_IN));
        out.mount_at("--bind", &self.written, Path::new(Self::WRITTEN));
        if let Some(servers) = servers {
            out.mount_at("--ro-bind", servers, Path::new(Self::SERVERS));
        }

        out.variables();
        out.set("PATH", path);
        out.set("HOME", "/tmp");
        out.set("SHELL", "/bin/bash");
        out.proxied();
        for (name, value) in [
            ("CLAUDE_CONFIG_DIR", Self::SIGN_IN),
            ("CLAUDE_CODE_TMPDIR", Self::WRITTEN),
            // It has a folder of nothing and can reach only its own service.
            ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
            ("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1"),
            ("CLAUDE_CODE_DISABLE_CLAUDE_MDS", "1"),
            ("ENABLE_CLAUDEAI_MCP_SERVERS", "false"),
            // A message that says `@` and a path would be sent with that file.
            ("CLAUDE_CODE_DISABLE_ATTACHMENTS", "1"),
        ] {
            out.set(name, value);
        }

        out.add("--chdir", &[cwd.as_os_str()]);
        out.add("--", &[]);
        let ports: Vec<String> = ports.iter().map(u16::to_string).collect();
        out.0.extend([
            inside.join("helper").into_os_string(),
            FLAG.into(),
            "apart".into(),
            ports.join(",").into(),
            program.into_os_string(),
        ]);
        out.0.extend(args.iter().map(OsString::from));
        Ok(out.0)
    }
}

/// Whether this process is a shell started by a program kept apart, which
/// hands its command over.
#[cfg(target_os = "linux")]
fn is_hand() -> bool {
    std::env::args_os()
        .next()
        .as_deref()
        .and_then(|name| Path::new(name).file_name()?.to_str())
        .is_some_and(|name| SHELLS.contains(&name.trim_start_matches('-')))
        && Path::new(INSIDE).join("hands").exists()
}

/// The files directly in `folder` that `text` names by their whole path.
fn named_in(folder: &Path, text: &str) -> Vec<PathBuf> {
    let Some(prefix) = folder.to_str().map(|folder| format!("{folder}/")) else {
        return Vec::new();
    };
    text.match_indices(&prefix)
        .filter_map(|(at, _)| {
            let rest = &text[at + prefix.len()..];
            let end = rest
                .find(|c: char| !(c.is_ascii_alphanumeric() || "-_.".contains(c)))
                .unwrap_or(rest.len());
            let name = rest[..end].trim_end_matches('.');
            let path = folder.join(name);
            (!name.is_empty()
                && std::fs::symlink_metadata(&path).is_ok_and(|entry| entry.is_file()))
            .then_some(path)
        })
        .collect()
}

/// bubblewrap's arguments, as they are put together.
struct Arguments(Vec<OsString>);

impl Arguments {
    /// A process apart from every other, with no network, no variable and no
    /// file but the system's programs.
    fn system() -> Self {
        let mut args = Self(Vec::new());
        for option in [
            "--unshare-user",
            "--unshare-pid",
            "--unshare-net",
            "--unshare-ipc",
            "--unshare-uts",
            "--unshare-cgroup-try",
            "--die-with-parent",
            "--clearenv",
        ] {
            args.add(option, &[]);
        }
        args.add("--cap-drop", &[OsStr::new("ALL")]);

        // The system's programs.
        args.mount("--ro-bind", Path::new("/usr"));
        for name in ["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"] {
            let path = Path::new(name);
            if let Ok(target) = std::fs::read_link(path) {
                args.mount_at("--symlink", &target, path);
            } else if path.is_dir() {
                args.mount("--ro-bind", path);
            }
        }
        for name in ETC {
            args.mount("--ro-bind-try", &Path::new("/etc").join(name));
        }
        args.mount("--ro-bind-try", Path::new("/opt"));
        args.add("--proc", &[OsStr::new("/proc")]);
        args.add("--dev", &[OsStr::new("/dev")]);
        for dir in ["/tmp", "/run", "/var/tmp"] {
            args.add("--tmpfs", &[OsStr::new(dir)]);
        }
        args
    }

    fn add(&mut self, option: &str, values: &[&OsStr]) {
        self.0.push(option.into());
        self.0
            .extend(values.iter().map(|value| (*value).to_owned()));
    }

    /// The variables of this process that hold no key.
    fn variables(&mut self) {
        for name in ENV {
            if let Some(value) = std::env::var_os(name) {
                self.set(name, value);
            }
        }
        for (name, value) in std::env::vars_os() {
            if let Some(name) = name.to_str()
                && name.starts_with("LC_")
            {
                self.set(name, value);
            }
        }
    }

    /// Sends what is asked of the network to the port the way out is at.
    fn proxied(&mut self) {
        let proxy = format!("http://127.0.0.1:{PORT}");
        for name in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"] {
            self.set(name, &proxy);
            self.set(&name.to_lowercase(), &proxy);
        }
        for name in ["NO_PROXY", "no_proxy"] {
            self.set(name, "localhost,127.0.0.1,::1");
        }
    }

    /// Whatever of what is shown so far holds River Pilot's own data or
    /// settings does not show it.
    fn hide(&mut self, shared: &Shared) {
        for path in &shared.hidden {
            let shown = [Path::new("/usr"), Path::new("/opt")]
                .into_iter()
                .chain(shared.readable.iter().map(PathBuf::as_path))
                .any(|dir| path.starts_with(dir));
            if shown && path.is_dir() {
                self.add("--tmpfs", &[path.as_os_str()]);
            }
        }
    }

    fn mount(&mut self, option: &str, path: &Path) {
        self.add(option, &[path.as_os_str(), path.as_os_str()]);
    }

    fn mount_at(&mut self, option: &str, from: &Path, to: &Path) {
        self.add(option, &[from.as_os_str(), to.as_os_str()]);
    }

    fn set(&mut self, name: &str, value: impl AsRef<OsStr>) {
        self.add("--setenv", &[OsStr::new(name), value.as_ref()]);
    }
}

impl Spec {
    /// bubblewrap's arguments for `argv` run in `cwd`, after its name.
    /// `mentioned` is what the command says, for the attachments it names.
    pub fn arguments(
        &self,
        cwd: &Path,
        path: &OsStr,
        env: &[(String, OsString)],
        mentioned: &str,
        argv: &[&OsStr],
    ) -> Result<Vec<OsString>> {
        let shared = &self.shared;
        let mut args = Arguments::system();
        if let Some(tmp) = &self.tmp {
            args.mount_at("--bind", tmp, Path::new("/tmp"));
        }

        // A home folder of its own, with the real one's programs.
        args.mount_at("--bind", &self.private_home, &shared.home);
        for path in shared.toolchains() {
            plain_inside(&self.private_home, path.strip_prefix(&shared.home)?)?;
            args.mount("--ro-bind", &path);
        }
        for path in shared.readable.iter().chain(&self.readable) {
            args.mount("--ro-bind-try", path);
        }
        args.hide(shared);
        for path in &self.readable {
            // Again, for those inside a folder just hidden.
            args.mount("--ro-bind-try", path);
        }

        // What it works on.
        for path in &self.writable {
            args.mount("--bind", path);
        }
        if self.read_only {
            args.mount("--ro-bind", &self.checkout.workspace);
            if let Some(git) = &self.checkout.git {
                args.mount("--ro-bind", &git.common);
                args.mount("--ro-bind", &git.dir);
            }
        } else {
            args.mount("--bind", &self.checkout.workspace);
            if let Some(git) = &self.checkout.git {
                self.git(&mut args, git)?;
            }
        }
        if let Some(folder) = &self.attachments {
            for file in named_in(folder, mentioned) {
                args.mount("--ro-bind", &file);
            }
        }

        // River Pilot's own: the way out, and what it needs.
        let inside = Path::new(INSIDE);
        for (from, to) in &self.shown {
            args.mount_at("--ro-bind-try", from, to);
        }
        args.mount_at("--ro-bind", &shared.helper, &inside.join("helper"));
        args.mount_at("--ro-bind", &self.checkout.proxy, &inside.join("proxy"));
        let certificates = inside.join("certificates.pem");
        args.mount_at("--ro-bind", &shared.certificates, &certificates);
        args.mount_at("--ro-bind", &shared.git_config, &inside.join("gitconfig"));
        // For a program that reads the system's certificates and no variable.
        for system in [
            "/etc/ssl/certs/ca-certificates.crt",
            "/etc/pki/tls/certs/ca-bundle.crt",
        ] {
            if std::fs::symlink_metadata(system).is_ok_and(|entry| entry.is_file()) {
                args.mount_at("--ro-bind", &shared.certificates, Path::new(system));
            }
        }

        args.variables();
        for (name, value) in env {
            args.set(name, value);
        }
        // Last, so that nothing given above leads elsewhere.
        args.set("PATH", path);
        args.set("HOME", &shared.home);
        args.proxied();
        args.set("NODE_USE_ENV_PROXY", "1");
        for name in [
            "SSL_CERT_FILE",
            "GIT_SSL_CAINFO",
            "CURL_CA_BUNDLE",
            "REQUESTS_CA_BUNDLE",
            "PIP_CERT",
            "NODE_EXTRA_CA_CERTS",
            "CARGO_HTTP_CAINFO",
        ] {
            args.set(name, &certificates);
        }
        args.set("GIT_CONFIG_SYSTEM", inside.join("gitconfig"));
        args.set("GIT_TERMINAL_PROMPT", "0");
        args.set("GH_TOKEN", PLACEHOLDER);
        args.set("GH_PROMPT_DISABLED", "1");
        args.add("--chdir", &[cwd.as_os_str()]);
        args.add("--", &[]);
        let helper = inside.join("helper");
        args.0
            .extend([helper.into_os_string(), FLAG.into(), "init".into()]);
        args.0.extend(argv.iter().map(|arg| (*arg).to_owned()));
        Ok(args.0)
    }

    /// The checkout's Git data. A thread can commit, and make and move
    /// branches; the repository's settings and hooks, which name programs
    /// anyone's next Git command there runs, stay as they were.
    fn git(&self, args: &mut Arguments, git: &Git) -> Result<()> {
        let worktree = git.dir != git.common;
        if self.git_settings {
            args.mount("--bind", &git.common);
            return Ok(());
        }
        let hooks = git.common.join("hooks");
        if std::fs::symlink_metadata(&hooks).is_err() {
            // Nothing to keep as it is would be something to add to.
            fs_err::create_dir(&hooks)?;
        }
        args.mount("--bind", &git.common);
        for name in ["config", "hooks", "config.worktree"] {
            let path = git.common.join(name);
            if path.exists() {
                args.mount("--ro-bind", &path);
            }
        }
        let worktrees = git.common.join("worktrees");
        if worktrees.is_dir() {
            args.mount("--ro-bind", &worktrees);
        }
        if worktree {
            args.mount("--bind", &git.dir);
            for name in ["commondir", "gitdir", "config.worktree"] {
                let path = git.dir.join(name);
                if path.exists() {
                    args.mount("--ro-bind", &path);
                }
            }
            args.mount("--ro-bind", &self.checkout.workspace.join(".git"));
        }
        Ok(())
    }
}

/// Makes the folders of `inside` below `home`, where something is mounted
/// next, refusing a link a command left in their place.
fn plain_inside(home: &Path, inside: &Path) -> Result<()> {
    let mut at = home.to_path_buf();
    let mut parts = inside.components().peekable();
    while let Some(part) = parts.next() {
        at.push(part);
        match std::fs::symlink_metadata(&at) {
            Ok(entry) if entry.is_dir() => {}
            Ok(entry) if entry.is_file() && parts.peek().is_none() => {}
            Ok(_) => {
                fs_err::remove_file(&at)?;
                if parts.peek().is_some() {
                    fs_err::create_dir(&at)?;
                }
            }
            // The last one is bubblewrap's to make: a file or a folder.
            Err(_) if parts.peek().is_none() => {}
            Err(_) => fs_err::create_dir(&at)?,
        }
    }
    Ok(())
}

/// bubblewrap, found along `path` or where a package puts it.
pub(crate) fn bwrap(path: &OsStr) -> Result<PathBuf> {
    crate::environment::find_program(OsStr::new("bwrap"), path)
        .or_else(|| Some(PathBuf::from("/usr/bin/bwrap")).filter(|path| path.is_file()))
        .context("bubblewrap (bwrap) is not installed on this computer")
}

/// A sandboxed command: the program to start and its arguments. It starts
/// with none of this process's variables but those of `ENV`.
pub struct Launch {
    pub program: PathBuf,
    pub args: Vec<OsString>,
}

impl Launch {
    /// `argv` in the sandbox `spec` describes.
    pub async fn new(
        spec: &Spec,
        cwd: &Path,
        env: &[(String, OsString)],
        mentioned: &str,
        argv: &[&OsStr],
    ) -> Result<Self> {
        let path = crate::environment::program_path().await;
        Ok(Self {
            program: bwrap(&path)?,
            args: spec.arguments(cwd, &path, env, mentioned, argv)?,
        })
    }
}

/// The variables of this process that a program outside the sandbox but on
/// the way to it must not carry: bubblewrap is a process inside too.
pub fn withheld() -> Vec<OsString> {
    std::env::vars_os()
        .map(|(name, _)| name)
        .filter(|name| {
            !name.to_str().is_some_and(|name| {
                ENV.contains(&name)
                    || name.starts_with("LC_")
                    || [
                        "PATH",
                        "HOME",
                        "XDG_RUNTIME_DIR",
                        "DBUS_SESSION_BUS_ADDRESS",
                    ]
                    .contains(&name)
            })
        })
        .collect()
}

/// Asks a helper in the sandbox `spec` describes, for at most `limit`.
pub async fn ask<T: serde::de::DeserializeOwned>(
    spec: &Spec,
    cwd: &Path,
    request: &Request,
    limit: std::time::Duration,
) -> Result<T> {
    let mentioned = match request {
        Request::Run {
            operation: Operation::ReadFile { path, .. } | Operation::ViewImage { path, .. },
            ..
        } => path.as_str(),
        _ => "",
    };
    let argv = [
        OsStr::new("/run/river-pilot/helper"),
        OsStr::new(FLAG),
        OsStr::new("ask"),
    ];
    let launch = Launch::new(spec, cwd, &[], mentioned, &argv).await?;
    let mut command = crate::environment::Grouped::new(&launch.program);
    command
        .args(&launch.args)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    for name in withheld() {
        command.env_remove(name);
    }
    let bytes = serde_json::to_vec(request)?;
    let mut child = command
        .spawn(crate::environment::Leftovers::Kill)
        .context("starting the sandbox")?;
    let stdin = child.take_stdin();
    let output = tokio::time::timeout(limit, async {
        let write = async move {
            if let Some(mut stdin) = stdin {
                // A helper that failed to start says why on its stderr.
                let _ = tokio::io::AsyncWriteExt::write_all(&mut stdin, &bytes).await;
            }
        };
        tokio::join!(write, child.output()).1
    })
    .await
    .context("the sandbox took too long")??;
    if !output.status.success() {
        bail!(
            "the sandbox did not start: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    let answer: std::result::Result<serde_json::Value, String> =
        serde_json::from_slice(&output.stdout).context("reading the sandbox's answer")?;
    Ok(serde_json::from_value(answer.map_err(anyhow::Error::msg)?)?)
}

/// Fails unless a sandbox runs on this computer, saying what is in its way.
pub async fn check(spec: &Spec) -> Result<()> {
    let folder = spec.checkout.workspace.clone();
    let request = Request::Discover {
        cwd: folder.clone(),
        skill_roots: Vec::new(),
    };
    ask::<Discovery>(spec, &folder, &request, std::time::Duration::from_secs(20))
        .await
        .map(|_| ())
}

/// Whether a sandbox runs on this computer, asked before River Pilot runs on
/// it: `<this executable> --river-pilot-sandbox check` starts one and exits 0,
/// or says what is in its way.
pub const CHECK: &str = "check";

/// Keeps rights this process was started with from what it starts.
///
/// A cloud machine may give its user "ambient" capabilities, which every
/// program it starts then has too, and bubblewrap refuses to run with any.
/// A thread has no use for them either. Per thread of a process, so call it
/// before any other starts.
#[cfg(target_os = "linux")]
pub fn give_up_rights() -> std::io::Result<()> {
    use nix::libc;
    // SAFETY: takes numbers alone and changes only this thread's own rights.
    let done = unsafe {
        libc::prctl(
            libc::PR_CAP_AMBIENT,
            libc::PR_CAP_AMBIENT_CLEAR_ALL as libc::c_ulong,
            0 as libc::c_ulong,
            0 as libc::c_ulong,
            0 as libc::c_ulong,
        )
    };
    if done == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

/// River Pilot's own `program` in a sandbox, when this process has one on
/// (`install`) and `program` is one a checkout can lead astray. The helper
/// that starts it reads its folder and arguments (`own`), known only once it
/// starts.
pub(crate) fn own_command(program: &OsStr, path: &OsStr) -> Option<crate::environment::Grouped> {
    let state = OWN.get()?;
    let name = Path::new(program).file_stem()?.to_str()?;
    if !["git", "gh", "ssh"].contains(&name) {
        return None;
    }
    // One that is not installed fails as it would without a sandbox.
    let found = crate::environment::find_program(program, path)?;
    let helper = State::read(state)
        .ok()
        .and_then(|state| state.shared)
        .map_or_else(
            // Without the state nothing is known to be safe: this fails to
            // start, and says so.
            || PathBuf::from("/nonexistent/river-pilot-sandbox"),
            |shared| shared.helper,
        );
    let mut command = crate::environment::Grouped::new(helper);
    for name in withheld() {
        command.env_remove(name);
    }
    command.env("PATH", path).args([
        OsStr::new(FLAG),
        OsStr::new("own"),
        state.as_os_str(),
        found.as_os_str(),
    ]);
    Some(command)
}

/// Runs this process as a sandbox's helper when it was started as one, and
/// then exits. Call it first thing in `main`, before any thread starts.
pub fn run_as_helper() {
    #[cfg(target_os = "linux")]
    if is_hand() {
        let args: Vec<OsString> = std::env::args_os().skip(1).collect();
        std::process::exit(hands::hand_over(&args).unwrap_or_else(|error| {
            eprintln!("river-pilot sandbox: {error:#}");
            126
        }));
    }
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(OsStr::new(FLAG)) {
        return;
    }
    let mode = args.next().unwrap_or_default();
    let rest: Vec<OsString> = args.collect();
    #[cfg(target_os = "linux")]
    let code = match mode.to_str() {
        Some("init") => linux::init(&rest),
        Some("apart") => linux::apart(&rest),
        Some("ask") => linux::answer(),
        Some("own") => linux::own(&rest),
        Some(CHECK) => linux::check(),
        // What `check` starts inside.
        Some("here") => Ok(0),
        _ => Err(anyhow::anyhow!("unknown sandbox helper {}", mode.display())),
    };
    #[cfg(not(target_os = "linux"))]
    let code: Result<i32> = {
        let _ = (mode, rest);
        Err(anyhow::anyhow!("sandboxes need Linux"))
    };
    std::process::exit(code.unwrap_or_else(|error| {
        eprintln!("river-pilot sandbox: {error:#}");
        126
    }));
}

#[cfg(target_os = "linux")]
mod linux {
    use std::os::unix::process::{CommandExt as _, ExitStatusExt as _};

    use super::*;

    pub(super) fn runtime() -> Result<tokio::runtime::Runtime> {
        Ok(tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?)
    }

    /// Starts this executable in a sandbox made as a thread's is, but of the
    /// system alone, and fails unless it runs there.
    pub(super) fn check() -> Result<i32> {
        give_up_rights().context("giving up the rights this was started with")?;
        let path = std::env::var_os("PATH").unwrap_or_default();
        let helper = Path::new(INSIDE).join("helper");
        let mut args = Arguments::system();
        args.mount_at("--ro-bind", &std::env::current_exe()?, &helper);
        args.add("--chdir", &[OsStr::new("/")]);
        args.add("--", &[]);
        args.0
            .extend([helper.into_os_string(), FLAG.into(), "here".into()]);
        let output = river_pilot_process::Grouped::new(bwrap(&path)?)
            .args(&args.0)
            .output_blocking(
                Some(std::time::Duration::from_secs(30)),
                river_pilot_process::Leftovers::Kill,
            )
            .context("starting the sandbox")?;
        if !output.status.success() {
            bail!(
                "the sandbox did not start: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            );
        }
        Ok(0)
    }

    /// Joins the port programs inside use to the daemon's proxy.
    async fn relay(listener: tokio::net::TcpListener) {
        while let Ok((mut from, _)) = listener.accept().await {
            tokio::spawn(async move {
                let proxy = Path::new(INSIDE).join("proxy");
                if let Ok(mut to) = tokio::net::UnixStream::connect(proxy).await {
                    let _ = tokio::io::copy_bidirectional(&mut from, &mut to).await;
                }
            });
        }
    }

    /// The first program inside: starts the way out, then the command, and
    /// leaves as the command does.
    pub(super) fn init(argv: &[OsString]) -> Result<i32> {
        let (program, args) = argv.split_first().context("no command to run")?;
        if program == Path::new(INSIDE).join("helper").as_os_str() && args[1..] == ["ask"] {
            // The file tools use no network.
            return answer();
        }
        start(program, args, &[])
    }

    /// The first program where one is kept apart: the ports of this computer
    /// it is served on, then the program.
    pub(super) fn apart(argv: &[OsString]) -> Result<i32> {
        let [ports, program, args @ ..] = argv else {
            bail!("no program to run");
        };
        let ports = ports
            .to_str()
            .context("no ports")?
            .split(',')
            .filter(|port| !port.is_empty())
            .map(str::parse)
            .collect::<std::result::Result<Vec<u16>, _>>()?;
        start(program, args, &ports)
    }

    /// Opens the ways out, runs `program`, and leaves as it does.
    fn start(program: &OsStr, args: &[OsString], ports: &[u16]) -> Result<i32> {
        runtime()?.block_on(async {
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", PORT))
                .await
                .context("opening the way to the proxy")?;
            tokio::spawn(relay(listener));
            for &port in ports {
                let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
                    .await
                    .context("opening the way to River Pilot's servers")?;
                tokio::spawn(hands::reach(listener, port));
            }
            #[expect(
                clippy::disallowed_methods,
                reason = "tool machinery: the command inside its sandbox, whose end ends every process in it"
            )]
            let status = tokio::process::Command::new(program)
                .args(args)
                .status()
                .await;
            Ok(match status {
                Ok(status) => status
                    .code()
                    .unwrap_or_else(|| 128 + status.signal().unwrap_or(0)),
                Err(error) => {
                    eprintln!("{}: {error}", program.display());
                    127
                }
            })
        })
    }

    /// Answers one `Request` from standard input on standard output.
    pub(super) fn answer() -> Result<i32> {
        let mut raw = Vec::new();
        std::io::Read::read_to_end(&mut std::io::stdin(), &mut raw)?;
        let request: Request = serde_json::from_slice(&raw)?;
        let answer = runtime()?
            .block_on(run(request))
            .map_err(|error| format!("{error:#}"));
        serde_json::to_writer(std::io::stdout().lock(), &answer)?;
        Ok(0)
    }

    async fn run(request: Request) -> Result<serde_json::Value> {
        use crate::ops::{Executor as _, LocalExecutor};
        let scratch = std::env::temp_dir().join("captures");
        Ok(match request {
            Request::Run { cwd, operation } => {
                if matches!(operation, Operation::Shell { .. }) {
                    bail!("a command is not a file tool");
                }
                let executor = LocalExecutor::new(scratch, Vec::new(), Vec::new());
                serde_json::to_value(executor.execute(&cwd, "sandboxed", operation).await)?
            }
            Request::Discover { cwd, skill_roots } => {
                let executor = LocalExecutor::new(scratch, skill_roots, Vec::new());
                serde_json::to_value(executor.discover(&cwd).await?)?
            }
            Request::ReadSkill { path } => serde_json::to_value(crate::skills::read(&path)?)?,
        })
    }

    /// Starts River Pilot's own `git` or `gh` in a sandbox, in place of this
    /// process: `state`, the program, then its arguments.
    pub(super) fn own(argv: &[OsString]) -> Result<i32> {
        let [state, program, args @ ..] = argv else {
            bail!("no command to run");
        };
        let state = State::read(Path::new(state))?;
        let shared = state
            .shared
            .clone()
            .context("this sandbox has no settings")?;
        let cwd = std::env::current_dir()?;
        let forge = Path::new(program).file_stem() == Some(OsStr::new("gh"));
        let recorded = state.checkout(&cwd).cloned();
        let mut hidden_cwd = false;
        let mut checkout = match recorded {
            Some(checkout) => checkout,
            None => {
                let (workspace, git) = match checkout_of(&cwd) {
                    Ok(found) if holds_no_key(&shared, &found.0) => found,
                    _ => {
                        hidden_cwd = true;
                        (state.own_home.clone(), None)
                    }
                };
                Checkout {
                    workspace,
                    git,
                    proxy: state.own_proxy.clone(),
                }
            }
        };
        if forge {
            // `gh` reads the repository, not its settings, and asks the forge
            // what a thread's own commands may not.
            checkout.proxy = state.own_proxy.clone();
        }
        // The folders the command itself names, outside its checkout: where a
        // clone or a worktree goes, a bundle, a temporary index.
        let named = args
            .iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .chain(
                std::env::vars()
                    .filter(|(name, _)| name.starts_with("GIT_"))
                    .map(|(_, value)| value),
            );
        let (mut writable, mut readable) = (Vec::new(), Vec::new());
        for text in named {
            let text = text
                .rsplit_once('=')
                .map_or(text.as_str(), |(_, value)| value);
            let text = text.strip_prefix("file://").unwrap_or(text);
            let path = Path::new(text);
            if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
                continue;
            }
            match path.parent() {
                Some(parent) if parent.is_dir() && holds_no_key(&shared, parent) => {
                    writable.push(parent.to_path_buf());
                }
                _ if holds_no_key(&shared, path) && path.is_dir() => {
                    writable.push(path.to_path_buf());
                }
                // One file River Pilot itself put beside its data.
                _ if path.is_file()
                    && path.extension() == Some(OsStr::new("bundle"))
                    && shared.hidden.iter().any(|dir| path.starts_with(dir)) =>
                {
                    readable.push(path.to_path_buf());
                }
                _ => {}
            }
        }
        writable.dedup();
        let own: Vec<(String, OsString)> = std::env::vars_os()
            .filter_map(|(name, value)| Some((name.into_string().ok()?, value)))
            .filter(|(name, _)| {
                ![
                    "HOME",
                    "PATH",
                    "XDG_RUNTIME_DIR",
                    "DBUS_SESSION_BUS_ADDRESS",
                ]
                .contains(&name.as_str())
            })
            .collect();
        let path = std::env::var_os("PATH").unwrap_or_default();
        let spec = Spec {
            shared,
            private_home: state.own_home.clone(),
            checkout,
            readable,
            writable,
            attachments: None,
            shown: Vec::new(),
            tmp: None,
            read_only: false,
            git_settings: true,
        };
        let argv: Vec<&OsStr> = std::iter::once(program.as_os_str())
            .chain(args.iter().map(OsString::as_os_str))
            .collect();
        let at = if hidden_cwd { &spec.shared.home } else { &cwd };
        let args = spec.arguments(at, &path, &own, "", &argv)?;
        #[expect(
            clippy::disallowed_methods,
            reason = "exec: it takes this helper's place, in the group River Pilot started it in"
        )]
        let error = std::process::Command::new(bwrap(&path)?).args(args).exec();
        Err(error).context("starting the sandbox")
    }

    /// Whether River Pilot's own `git` may be given `folder`: it is no hidden
    /// folder and holds none, but for the checkouts River Pilot keeps in its own.
    fn holds_no_key(shared: &Shared, folder: &Path) -> bool {
        let Ok(folder) = std::fs::canonicalize(folder) else {
            return false;
        };
        let kept: Vec<PathBuf> = shared
            .hidden
            .iter()
            .map(|dir| dir.join("worktrees"))
            .collect();
        kept.contains(&folder) || shared.check_folder(&folder, &kept).is_ok()
    }
}

#[cfg(test)]
#[path = "sandbox_tests.rs"]
mod tests;
