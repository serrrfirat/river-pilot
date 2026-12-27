//! This computer's protected threads: which folders each sees, which door of
//! the proxy it gets, and what stands in the way when none can start.

use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, ensure};
use parking_lot::Mutex;
use river_pilot_harness::{
    ops::SandboxFor,
    sandbox::{Apart, Checkout, Git, Shared, Spec, State, checkout_of},
};
use serde_json::Value;

use super::{
    SETTINGS_FILE, Settings, TOKEN_FILE,
    proxy::{Door, Forge, Policy, Proxy},
    rules::Repository,
    settings::{Status, Token},
};
use crate::{
    app::Core,
    reset_fs::{self, Owned},
};

/// The cards on Needs you for what only the user can put right.
const CANNOT_START: &str = "Protected threads can’t start on this computer";
const TOKEN_REFUSED: &str = "GitHub no longer accepts this computer’s token";

/// The folder of the threads' home folders, in the data folder.
const HOMES: &str = "thread-homes";

/// How long a sandbox that could not start is taken as still unable to.
const TRY_AGAIN: Duration = Duration::from_secs(30);

/// The computer's settings as the proxy asks for them, read from their files
/// when they change.
struct Files {
    settings: PathBuf,
    token: PathBuf,
    read: Mutex<Option<(Option<std::time::SystemTime>, Settings)>>,
    refused: Box<dyn Fn(bool) + Send + Sync>,
    told: Mutex<Option<bool>>,
}

impl Files {
    fn settings(&self) -> Settings {
        let changed = std::fs::metadata(&self.settings)
            .and_then(|file| file.modified())
            .ok();
        let mut read = self.read.lock();
        if let Some((at, settings)) = &*read
            && *at == changed
        {
            return settings.clone();
        }
        let settings = match Settings::read(&self.settings) {
            Ok(settings) => settings.unwrap_or_default(),
            Err(error) => {
                tracing::error!(error = %format!("{error:#}"), "{SETTINGS_FILE} does not read; protected threads may use no repository");
                Settings::default()
            }
        };
        *read = Some((changed, settings.clone()));
        settings
    }
}

impl Policy for Files {
    fn repositories(&self) -> Vec<Repository> {
        self.settings()
            .repositories
            .iter()
            .filter_map(|text| Repository::parse(text))
            .collect()
    }

    fn push_to_default_branch(&self) -> bool {
        self.settings().push_to_default_branch
    }

    fn sites(&self) -> Vec<String> {
        self.settings().sites
    }

    fn token(&self) -> Option<String> {
        let token = fs_err::read_to_string(&self.token).ok()?;
        let token = token.trim();
        (!token.is_empty() && token.bytes().all(|c| c.is_ascii_graphic())).then(|| token.to_owned())
    }

    fn token_refused(&self, refused: bool) {
        let before = self.told.lock().replace(refused);
        if before != Some(refused) {
            (self.refused)(refused);
        }
    }
}

/// The repository of each Git folder as its settings named it before a
/// sandboxed command first ran there.
type Repositories = BTreeMap<PathBuf, Option<String>>;

/// When a sandbox was last tried, and what was in its way.
type Ready = (Instant, std::result::Result<(), String>);

/// Told what keeps sandboxes from starting, or `None` once they do.
type Tell = dyn Fn(Option<&str>) + Send + Sync;

pub struct Host {
    /// Everything of this feature's: `<data>/sandbox`.
    dir: PathBuf,
    /// The home folders of threads: history, and deleted as that is.
    homes: PathBuf,
    root: PathBuf,
    /// The data folder again, the one place this changes the disk.
    own: Owned,
    shared: Shared,
    /// Folders inside River Pilot's data that hold checkouts.
    worktrees: Vec<PathBuf>,
    proxy: Arc<Proxy>,
    files: Arc<Files>,
    state: Mutex<State>,
    repositories: Mutex<Repositories>,
    doors: Mutex<HashMap<PathBuf, tokio::task::JoinHandle<()>>>,
    runtime: tokio::runtime::Handle,
    /// Whether a sandbox starts here, and when that was last asked.
    ready: Mutex<Option<Ready>>,
    tell: Box<Tell>,
}

pub(super) static HOSTS: LazyLock<Mutex<HashMap<PathBuf, Arc<Host>>>> =
    LazyLock::new(Mutex::default);

/// The protected threads of the daemon whose data is at `root`; `None` where
/// they are not on.
pub fn of(root: &Path) -> Option<Arc<Host>> {
    HOSTS.lock().get(root).cloned()
}

/// Turns protected threads on for this daemon when `settings`, the folder of
/// its settings, says so. Called before any thread can start.
pub async fn start(core: &Core, settings: &Path) -> Result<()> {
    let file = settings.join(SETTINGS_FILE);
    match Settings::read(&file) {
        Ok(Some(settings)) if settings.enabled => {}
        Ok(_) => return Ok(()),
        Err(error) => {
            tracing::error!(error = %format!("{error:#}"), "{SETTINGS_FILE} does not read; threads run protected and may use no repository");
        }
    }
    let home = crate::machine::home_dir().context("HOME is not set; it can't be protected")?;
    let host = Host::new(
        core,
        Places {
            settings,
            home: Path::new(&home),
            helper: std::env::current_exe()?,
            forge: Forge::default(),
        },
    )?;
    river_pilot_harness::sandbox::install(host.dir.join("state.json"));
    HOSTS.lock().insert(core.state.root.clone(), host.clone());
    // Said at once rather than at the first command.
    tokio::spawn(async move {
        let _ = tokio::task::spawn_blocking(move || host.ready()).await;
    });
    Ok(())
}

/// Where things are on this computer, or on a test's.
pub(super) struct Places<'a> {
    /// The folder of River Pilot's settings.
    pub settings: &'a Path,
    pub home: &'a Path,
    /// The executable that is a sandbox's helper.
    pub helper: PathBuf,
    pub forge: Forge,
}

impl Host {
    pub(super) fn new(core: &Core, places: Places) -> Result<Arc<Self>> {
        let root = fs_err::canonicalize(&core.state.root)?;
        let settings = fs_err::canonicalize(places.settings)?;
        let own = Owned::resolve(&root, Some(places.home))?;
        let (dir, homes) = (root.join("sandbox"), root.join(HOMES));
        for folder in [&dir, &dir.join("doors"), &homes] {
            private_dir(&own, folder)?;
        }
        // What a thread left in its `/tmp` lasts as long as this computer's
        // own would: until it starts again.
        for entry in reset_fs::read_dir_owned(&own, &homes)? {
            let path = entry.path();
            if path.extension().is_some_and(|what| what == "tmp") {
                reset_fs::remove_owned(&own, &path)?;
            }
        }
        let home = fs_err::canonicalize(places.home)?;

        let weak = core.downgrade();
        let refused = move |refused: bool| {
            let Some(core) = weak.upgrade() else { return };
            if refused {
                crate::errors::needs_you(
                    &core,
                    TOKEN_REFUSED,
                    "Its threads can’t fetch or push until it has a new one. Make a token on GitHub for the same repositories, and save it on that computer in place of the old one.",
                );
            } else {
                crate::errors::withdraw(&core, TOKEN_REFUSED);
            }
        };
        let weak = core.downgrade();
        let tell = move |problem: Option<&str>| {
            let Some(core) = weak.upgrade() else { return };
            match problem {
                Some(problem) => {
                    tracing::error!(%problem, "protected threads can't start");
                    crate::errors::needs_you(
                        &core,
                        CANNOT_START,
                        "Its threads are meant to run where none of its sign-ins can be read, and Linux isn’t letting them. On that computer, install bubblewrap and allow it to make user namespaces. Threads there wait until then.",
                    );
                }
                None => crate::errors::withdraw(&core, CANNOT_START),
            }
        };
        let files = Arc::new(Files {
            settings: settings.join(SETTINGS_FILE),
            token: settings.join(TOKEN_FILE),
            read: Mutex::default(),
            refused: Box::new(refused),
            told: Mutex::default(),
        });
        let proxy = Proxy::new(files.clone(), places.forge)?;

        let mut hidden = river_pilot_harness::policy::ProtectedDirs::from_env().river_pilot;
        hidden.extend([root.clone(), settings]);
        hidden = hidden
            .into_iter()
            .filter_map(|path| std::fs::canonicalize(path).ok())
            .collect();
        hidden.sort();
        hidden.dedup();
        let mut worktrees = vec![root.join("worktrees")];
        reset_fs::create_dir_owned(&own, &worktrees[0])?;
        worktrees.extend(crate::config::managed_worktree_directory());
        let worktrees = worktrees
            .into_iter()
            .filter_map(|path| {
                reset_fs::make_root(&path).ok()?;
                fs_err::canonicalize(path).ok()
            })
            .collect();

        let certificates = dir.join("certificates.pem");
        fs_err::write(&certificates, super::proxy::trusted(&proxy.authority)?)?;
        let git_config = dir.join("gitconfig");
        fs_err::write(&git_config, git_settings(&home))?;
        let shared = Shared {
            home,
            hidden,
            readable: crate::user_context::skill_roots()
                .into_iter()
                .filter(|path| path.is_dir())
                .collect(),
            certificates,
            git_config,
            helper: places.helper,
        };

        let own_home = dir.join("home");
        private_dir(&own, &own_home)?;
        let own_proxy = dir.join("doors/own");
        let kept = State::read(&dir.join("state.json")).unwrap_or_default();
        let state = State {
            shared: Some(shared.clone()),
            own_home,
            own_proxy: own_proxy.clone(),
            checkouts: kept
                .checkouts
                .into_iter()
                .filter(Checkout::stands)
                .collect(),
        };
        let repositories = fs_err::read(dir.join("repositories.json"))
            .ok()
            .and_then(|raw| serde_json::from_slice(&raw).ok())
            .unwrap_or_default();
        let host = Arc::new(Self {
            dir,
            homes,
            root,
            own,
            shared,
            worktrees,
            proxy,
            files,
            state: Mutex::new(state),
            repositories: Mutex::new(repositories),
            doors: Mutex::default(),
            runtime: core.runtime(),
            ready: Mutex::default(),
            tell: Box::new(tell),
        });
        let _runtime = host.runtime.enter();
        host.open(&own_proxy, Door::Own)?;
        // River Pilot's own Git goes through the door of the checkout it works
        // in, so each known one is open before anything asks.
        let checkouts = host.state.lock().checkouts.clone();
        for checkout in checkouts {
            let door = Door::Checkout(host.repository(checkout.git.as_ref()));
            host.open(&checkout.proxy, door)?;
        }
        host.keep()?;
        Ok(host)
    }

    fn open(&self, path: &Path, door: Door) -> Result<()> {
        let mut doors = self.doors.lock();
        if doors.contains_key(path) {
            return Ok(());
        }
        // What an earlier daemon left of it.
        reset_fs::remove_owned(&self.own, path)?;
        let _runtime = self.runtime.enter();
        doors.insert(path.to_path_buf(), self.proxy.open(path, door)?);
        Ok(())
    }

    /// Writes what River Pilot's own Git is sandboxed by.
    fn keep(&self) -> Result<()> {
        let state = serde_json::to_vec_pretty(&*self.state.lock())?;
        self.replace("state.json", &state)?;
        let repositories = serde_json::to_vec_pretty(&*self.repositories.lock())?;
        self.replace("repositories.json", &repositories)
    }

    fn replace(&self, name: &str, content: &[u8]) -> Result<()> {
        let part = format!("{name}.{}.part", uuid::Uuid::new_v4().simple());
        let part = self.dir.join(part);
        fs_err::write(&part, content)?;
        reset_fs::rename_owned(&self.own, &part, &self.dir.join(name))
    }

    /// The repository of a Git folder, read once: a command may change what
    /// its settings say later.
    fn repository(&self, git: Option<&Git>) -> Option<Repository> {
        let common = &git?.common;
        let named = self
            .repositories
            .lock()
            .entry(common.clone())
            .or_insert_with(|| {
                origin(&fs_err::read_to_string(common.join("config")).ok()?)
                    .and_then(|url| Repository::parse(&url))
                    .map(|repository| repository.to_string())
            })
            .clone();
        Repository::parse(&named?)
    }

    /// The checkout `cwd` is in, recorded the first time a thread works there.
    fn checkout(&self, cwd: &Path) -> Result<Checkout> {
        let known = self.state.lock().checkout(cwd).cloned();
        let found = checkout_of(cwd);
        if let Some(known) = known {
            // A worktree kept inside its repository's own folder is one of
            // its own, on the word of the repository, which no command can
            // write there. Nothing else below a known folder is believed.
            let within = known.git.as_ref().is_some_and(|git| {
                matches!(&found, Ok((workspace, Some(other)))
                    if *workspace != known.workspace
                        && other.common == git.common
                        && other.dir != git.dir)
            });
            if !within {
                return Ok(known);
            }
        }
        let (mut workspace, mut git) = found?;
        if self
            .shared
            .check_folder(&workspace, &self.worktrees)
            .is_err()
        {
            // A home folder kept in Git, say: this folder of it alone.
            (workspace, git) = (cwd.to_path_buf(), None);
        }
        self.shared.check_folder(&workspace, &self.worktrees)?;
        if let Some(git) = &git {
            self.shared.check_folder(&git.common, &self.worktrees)?;
        }
        let repository = self.repository(git.as_ref());
        let proxy = self
            .dir
            .join("doors")
            .join(short(&workspace.to_string_lossy()));
        let checkout = Checkout {
            workspace,
            git,
            proxy: proxy.clone(),
        };
        self.open(&proxy, Door::Checkout(repository))?;
        let mut state = self.state.lock();
        state
            .checkouts
            .retain(|known| known.stands() && known.workspace != checkout.workspace);
        state.checkouts.push(checkout.clone());
        drop(state);
        self.keep()?;
        Ok(checkout)
    }

    /// The home folder thread `id` has in its sandbox.
    fn home(&self, id: &str) -> PathBuf {
        self.homes.join(short(id))
    }

    /// Another folder of thread `id`'s, beside its home folder.
    fn beside(&self, id: &str, what: &str) -> PathBuf {
        self.home(id).with_extension(what)
    }

    /// The sandbox for a tool of thread `id` in `cwd`. Reads the disk: call
    /// it off the async runtime.
    pub fn spec(&self, id: &str, cwd: &Path) -> Result<Spec> {
        self.ready()?;
        self.make(id, cwd)
    }

    fn make(&self, id: &str, cwd: &Path) -> Result<Spec> {
        let (home, tmp) = (self.home(id), self.beside(id, "tmp"));
        private_dir(&self.own, &self.homes)?;
        private_dir(&self.own, &home)?;
        private_dir(&self.own, &tmp)?;
        let cwd = fs_err::canonicalize(cwd)?;
        let checkout = if cwd == self.shared.home {
            // A thread in no project works in its own home folder.
            let proxy = self.dir.join("doors/none");
            self.open(&proxy, Door::Checkout(None))?;
            Checkout {
                workspace: home.clone(),
                git: None,
                proxy,
            }
        } else {
            self.checkout(&cwd)?
        };
        Ok(Spec {
            shared: self.shared.clone(),
            checkout,
            private_home: home,
            readable: Vec::new(),
            writable: Vec::new(),
            attachments: Some(self.root.join("attachments")),
            shown: Vec::new(),
            tmp: Some(tmp),
            read_only: false,
            git_settings: false,
        })
    }

    /// Fails while no sandbox starts here.
    fn ready(&self) -> Result<()> {
        let mut ready = self.ready.lock();
        let answer = match &*ready {
            Some((_, Ok(()))) => return Ok(()),
            Some((at, Err(error))) if at.elapsed() < TRY_AGAIN => Err(error.clone()),
            _ => {
                let spec = self.make("check", &self.shared.home)?;
                let answer = self
                    .runtime
                    .block_on(river_pilot_harness::sandbox::check(&spec))
                    .map_err(|error| format!("{error:#}"));
                let before = ready.replace((Instant::now(), answer.clone()));
                if !matches!((&before, &answer), (Some((_, Err(_))), Err(_))) {
                    (self.tell)(answer.as_ref().err().map(String::as_str));
                }
                answer
            }
        };
        answer.map_err(|error| {
            anyhow::anyhow!(
                "This computer runs threads only where its sign-ins can't be read, and that isn't working, so nothing ran ({error}). The user has a card that says what to do"
            )
        })
    }

    pub fn status(&self) -> Status {
        let settings = self.files.settings();
        Status {
            on: true,
            stuck: matches!(&*self.ready.lock(), Some((_, Err(_)))),
            repositories: settings.repositories,
            push_to_default_branch: settings.push_to_default_branch,
            token: match (self.files.token(), *self.files.told.lock()) {
                (None, _) => Token::Missing,
                (Some(_), Some(true)) => Token::Refused,
                (Some(_), _) => Token::Saved,
            },
        }
    }

    /// Saves `token` for the proxy, which reads it at the next request, once
    /// GitHub took it for each repository on the list.
    pub async fn keep_token(&self, token: &str) -> Result<()> {
        self.proxy.try_token(token).await?;
        crate::private_file::write(&self.files.token, token.as_bytes(), "the GitHub token")?;
        self.files.token_refused(false);
        Ok(())
    }

    /// Why thread `id`, whose folder is `cwd`, may not call host tool `name`.
    pub fn refusal(&self, cwd: &Path, name: &str, arguments: &Value) -> Option<&'static str> {
        super::refusal(name, arguments, |folder| {
            let folder = PathBuf::from(crate::machine::expand_home(folder));
            let common = |path: &Path| -> Option<PathBuf> {
                Some(
                    self.checkout(&fs_err::canonicalize(path).ok()?)
                        .ok()?
                        .git?
                        .common,
                )
            };
            let same = fs_err::canonicalize(&folder).ok() == fs_err::canonicalize(cwd).ok();
            same || common(&folder).is_some_and(|found| common(cwd) == Some(found))
        })
    }

    /// Removes what a deleted thread `id` kept in its home folder.
    pub fn forget(&self, id: &str) -> Result<()> {
        for folder in [
            self.home(id),
            self.beside(id, "tmp"),
            self.beside(id, "claude"),
        ] {
            reset_fs::remove_owned(&self.own, &folder)?;
        }
        Ok(())
    }

    /// What thread `id`'s Claude Code runs in, with its sign-in in `sign_in`,
    /// and what makes the sandbox of each of its commands, which only read
    /// where it is `read_only`.
    pub fn claude(
        self: &Arc<Self>,
        id: &str,
        sign_in: &Path,
        read_only: bool,
    ) -> Result<(Apart, SandboxFor)> {
        self.ready()?;
        ensure!(
            sign_in.is_dir(),
            "Claude Code isn't signed in on this computer: run `claude` there, then /login"
        );
        let written = self.beside(id, "claude");
        private_dir(&self.own, &self.homes)?;
        private_dir(&self.own, &written)?;
        let proxy = self.dir.join("doors/claude");
        self.open(&proxy, Door::Service(super::rules::CLAUDE))?;
        let apart = Apart {
            shared: self.shared.clone(),
            sign_in: fs_err::canonicalize(sign_in)?,
            proxy,
            hands: self.dir.join("doors").join(format!("{}.c", short(id))),
            written,
        };
        let (host, id) = (self.clone(), id.to_owned());
        let sandbox: SandboxFor = Arc::new(move |cwd: &Path| {
            let mut spec = host.spec(&id, cwd)?;
            if read_only {
                spec.read_only = true;
                // Nor does it change anything on GitHub.
                spec.checkout.proxy = host.dir.join("doors/none");
                host.open(&spec.checkout.proxy, Door::Checkout(None))?;
            }
            Ok(spec)
        });
        Ok((apart, sandbox))
    }

    /// The settings as they are now.
    pub fn settings(&self) -> Settings {
        self.files.settings()
    }
}

/// Makes `path` in the data folder `own` when it is missing, this user's alone.
fn private_dir(own: &Owned, path: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt as _;
    reset_fs::create_dir_owned(own, path)?;
    fs_err::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
    Ok(())
}

/// A short name for `text`: a socket's path has little room.
fn short(text: &str) -> String {
    use sha2::Digest as _;
    hex::encode(&sha2::Sha256::digest(text.as_bytes())[..8])
}

/// The address of `origin` in a repository's settings, as Git reads them,
/// without the files they may include.
fn origin(config: &str) -> Option<String> {
    let mut in_origin = false;
    let mut found = None;
    for line in config.lines().map(str::trim) {
        if line.starts_with('[') {
            in_origin = line
                .strip_prefix("[remote \"origin\"]")
                .is_some_and(|rest| rest.trim().is_empty());
        } else if in_origin
            && let Some((key, value)) = line.split_once('=')
            && key.trim().eq_ignore_ascii_case("url")
        {
            found = Some(value.trim().trim_matches('"').to_owned());
        }
    }
    found
}

/// Git's settings inside a sandbox: the user's name and address, and GitHub
/// by https, the only way out.
fn git_settings(home: &Path) -> String {
    let mut text = String::from(
        "[url \"https://github.com/\"]\n\tinsteadOf = git@github.com:\n\tinsteadOf = ssh://git@github.com/\n[safe]\n\tdirectory = *\n[init]\n\tdefaultBranch = main\n[branch]\n\tautoSetupMerge = false\n[gc]\n\tauto = 0\n",
    );
    let mut user = String::new();
    for file in [home.join(".gitconfig"), home.join(".config/git/config")] {
        let mut in_user = false;
        for line in std::fs::read_to_string(file).unwrap_or_default().lines() {
            let line = line.trim();
            if line.starts_with('[') {
                in_user = line.eq_ignore_ascii_case("[user]");
            } else if in_user
                && let Some((key, value)) = line.split_once('=')
                && ["name", "email"].contains(&key.trim().to_ascii_lowercase().as_str())
            {
                user.push_str(&format!("\t{} = {}\n", key.trim(), value.trim()));
            }
        }
    }
    if !user.is_empty() {
        text.push_str(&format!("[user]\n{user}"));
    }
    text
}
