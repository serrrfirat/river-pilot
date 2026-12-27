//! Puts River Pilot on a new machine and starts it, with nothing but the
//! provider's own way to run a command and write a file: no SSH server, no
//! open port, no key of the user's. The layout is the one `river-pilot daemon
//! install` makes, so the machine is an ordinary host from then on.

use std::{io::Write, path::PathBuf, sync::Arc};

use anyhow::{Context, Result, bail, ensure};
use river_pilot_core::{config::Config, flavor, machines::Endpoint};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use river_pilot_core::sandbox::SETTINGS_FILE;
use river_pilot_harness::sandbox::{CHECK, FLAG};

use crate::provider::{Output, Provider, Trouble};

/// The most one file sent to a machine holds. Fly takes 16 MiB.
const PART: usize = 8 * 1024 * 1024;

/// The file in a machine's data folder that says it is one, and whose.
pub const MARK: &str = "machine.json";

/// The file whose age says when a thread last worked there.
pub const AWAKE: &str = "machine-awake";

/// How the setup script ends when what a machine needs does not install.
const NO_PACKAGES: i64 = 91;

/// How it ends when no sandbox starts on the machine.
const NO_SANDBOX: i64 = 92;

/// One build of the daemon, on this computer.
pub struct Build {
    pub path: PathBuf,
    /// What its folder on the machine is named.
    pub hash: String,
}

/// What this crate needs of the daemon it runs in.
pub trait Engine: Send + Sync {
    /// The daemon built for `platform` (`linux-x86_64`).
    fn build(&self, platform: &str) -> Result<Build>;

    /// The settings a new computer starts with: this one's, without a secret.
    fn seed(&self, config: &Config) -> Result<String>;
}

/// What the providers' machines are, unless they say otherwise once made.
pub const USUAL: &str = "linux-x86_64";

/// Who may link to the machine: this computer's daemon.
pub struct Owner {
    pub endpoint: String,
    pub name: String,
    pub host: String,
}

/// A machine that runs River Pilot.
pub struct Ready {
    pub host: String,
    pub endpoint: Endpoint,
    /// The build it runs, as [`latest`] names it.
    pub build: String,
}

/// `text` as one word of a shell command.
fn quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

/// The start of every script: strict, with `d` the data folder, `c` the
/// settings file and `b` the daemon. A provider may run a command with no
/// `HOME` set.
fn preamble() -> String {
    let installer = flavor::current().installer;
    let (slug, daemon) = (installer.slug, installer.daemon_name);
    format!(
        r#"set -eu
if [ -z "${{HOME:-}}" ]; then HOME=$(cd ~ && pwd); export HOME; fi
d="${{XDG_DATA_HOME:-$HOME/.local/share}}/{slug}"
c="${{XDG_CONFIG_HOME:-$HOME/.config}}/{slug}/config.toml"
b="$d/daemon/current/{daemon}"
"#
    )
}

/// Starts the daemon unless it runs, and waits until it answers.
const START: &str = r#"mkdir -p "$d"
touch "$d/machine-awake"
"$b" start >/dev/null
i=0
while :; do
  out=$("$b" status 2>/dev/null || true)
  case "$out" in *'"running":true'*|*'"running": true'*) break;; esac
  i=$((i+1))
  if [ "$i" -ge 60 ]; then echo "River Pilot did not start" >&2; exit 1; fi
  sleep 1
done
"#;

/// A script that wakes River Pilot on a machine that slept.
pub fn start_script() -> String {
    format!("{}{START}", preamble())
}

/// A script that starts River Pilot afresh, for a machine that runs it but
/// does not link.
pub fn restart_script() -> String {
    format!("{}\"$b\" stop >/dev/null 2>&1 || true\n{START}", preamble())
}

/// A script that runs for as long as a thread works on the machine, and
/// three minutes more. Only one runs at a time.
pub fn hold_script() -> String {
    format!(
        r#"{}mkdir "$d/machine-hold" 2>/dev/null || {{
  other=$(cat "$d/machine-hold/pid" 2>/dev/null || true)
  if [ -n "$other" ] && kill -0 "$other" 2>/dev/null; then exit 0; fi
  mkdir -p "$d/machine-hold"
}}
echo $$ > "$d/machine-hold/pid"
trap 'rm -rf "$d/machine-hold"' EXIT
while [ -n "$(find "$d/{AWAKE}" -mmin -3 2>/dev/null)" ]; do sleep 20; done
"#,
        preamble()
    )
}

async fn run(provider: &dyn Provider, id: &str, what: &str, script: &str) -> Result<Output> {
    ended(provider.run(id, script).await?, what)
}

fn ended(output: Output, what: &str) -> Result<Output> {
    if output.code != 0 {
        tracing::warn!(
            code = output.code,
            stderr = %output.stderr.trim(),
            "a step on a cloud machine failed: {what}"
        );
        let last = output
            .stderr
            .lines()
            .rev()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .unwrap_or("no reason given");
        bail!("{what} failed on the machine: {last}");
    }
    Ok(output)
}

/// The last line of `text` that is a JSON object.
fn last_json(text: &str) -> Option<Value> {
    text.lines()
        .rev()
        .map(str::trim)
        .filter(|line| line.starts_with('{'))
        .find_map(|line| serde_json::from_str(line).ok())
}

/// `u` as `uname -sm` prints it, as the daemon builds are named.
fn platform(uname: &str) -> Result<&'static str> {
    Ok(match uname {
        "Linux x86_64" | "Linux amd64" => "linux-x86_64",
        "Linux aarch64" | "Linux arm64" => "linux-aarch64",
        other => bail!("River Pilot has no build for this machine ({other})"),
    })
}

/// The daemon, compressed, in parts of at most `part` bytes, with the
/// checksum of what they unpack to.
fn pack(path: &std::path::Path, part: usize) -> Result<(Vec<Vec<u8>>, String)> {
    let bytes =
        std::fs::read(path).with_context(|| format!("reading the daemon at {}", path.display()))?;
    let sum = hex::encode(Sha256::digest(&bytes));
    let mut packed = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    packed.write_all(&bytes)?;
    let packed = packed.finish()?;
    Ok((packed.chunks(part).map(<[u8]>::to_vec).collect(), sum))
}

/// A daemon build that waits in a folder of its own on a machine.
struct Sent {
    staging: String,
    platform: &'static str,
    hash: String,
    /// What it unpacks to.
    sum: String,
}

impl Sent {
    /// Shell that makes it the machine's daemon, or fails and changes nothing.
    fn unpack(&self) -> String {
        format!(
            r#"s={staging}
h="$d/daemon/{hash}"
mkdir -p "$h"
cat "$s"/part-* | gzip -dc > "$h/{daemon}.tmp"
got=$(sha256sum "$h/{daemon}.tmp" | cut -d' ' -f1)
if [ "$got" != {sum} ]; then echo "River Pilot arrived damaged" >&2; exit 1; fi
chmod 755 "$h/{daemon}.tmp"
mv -f "$h/{daemon}.tmp" "$h/{daemon}"
"#,
            staging = self.staging,
            hash = self.hash,
            sum = self.sum,
            daemon = flavor::current().installer.daemon_name,
        )
    }

    fn build(&self) -> String {
        format!("{}/{}", self.platform, self.hash)
    }
}

/// Shell that starts what [`Sent::unpack`] put there from now on.
const USE: &str = "ln -sfn \"$h\" \"$d/daemon/current\"\n";

async fn send(
    provider: &dyn Provider,
    id: &str,
    engine: &Arc<dyn Engine>,
    say: &(dyn Fn(&'static str) + Send + Sync),
) -> Result<Sent> {
    say("Preparing the machine");
    let staging = format!("/tmp/river-pilot-{}", uuid::Uuid::new_v4().simple());
    let looked = run(
        provider,
        id,
        "Preparing it",
        &format!("umask 077; mkdir -p {staging} && uname -sm"),
    )
    .await?;
    let platform = platform(looked.stdout.trim())?;
    // Reading, hashing and packing a build takes seconds of work.
    let builds = engine.clone();
    let (hash, parts, sum) = tokio::task::spawn_blocking(move || {
        let build = builds.build(platform)?;
        let (parts, sum) = pack(&build.path, PART)?;
        Ok::<_, anyhow::Error>((build.hash, parts, sum))
    })
    .await
    .context("packing the daemon")??;
    ensure!(
        hash.bytes().all(|byte| byte.is_ascii_alphanumeric()),
        "the daemon build has an unusable name"
    );
    say("Sending River Pilot");
    for (index, part) in parts.into_iter().enumerate() {
        provider
            .put(id, &format!("{staging}/part-{index:03}"), part)
            .await?;
    }
    Ok(Sent {
        staging,
        platform,
        hash,
        sum,
    })
}

/// Installs and starts River Pilot on machine `id` of `provider` and lets
/// `owner` link to it. `say` is told each step as it starts.
///
/// Its threads are protected from the first (`river_pilot_core::sandbox`):
/// that is on before River Pilot starts there, and on a machine where no
/// sandbox runs it does not start at all.
pub async fn install(
    provider: &dyn Provider,
    provider_id: &str,
    id: &str,
    engine: &Arc<dyn Engine>,
    config: &Config,
    owner: &Owner,
    say: &(dyn Fn(&'static str) + Send + Sync),
) -> Result<Ready> {
    let sent = send(provider, id, engine, say).await?;
    let staging = &sent.staging;
    provider
        .put(
            id,
            &format!("{staging}/config.toml"),
            engine.seed(config)?.into_bytes(),
        )
        .await?;
    provider
        .put(
            id,
            &format!("{staging}/{MARK}"),
            json!({"provider": provider_id}).to_string().into_bytes(),
        )
        .await?;

    say("Starting River Pilot");
    let host = uuid::Uuid::new_v4().to_string();
    let script = format!(
        r#"{preamble}{unpack}{USE}mkdir -p "$(dirname "$c")"
[ -s "$d/remote-control-host-id" ] || printf %s {host} > "$d/remote-control-host-id"
[ -s "$c" ] || (umask 077; cat "$s/config.toml" > "$c")
cat "$s/{MARK}" > "$d/{MARK}"
p="$(dirname "$c")/{SETTINGS_FILE}"
[ -e "$p" ] || (umask 077; echo "enabled = true" > "$p")
rm -rf "$s"
needs=""
command -v git >/dev/null 2>&1 || needs="git ca-certificates"
command -v bwrap >/dev/null 2>&1 || needs="$needs bubblewrap"
if [ -n "$needs" ]; then
  up=""; [ "$(id -u)" = 0 ] || up="sudo -n"
  export DEBIAN_FRONTEND=noninteractive
  ($up apt-get update && $up apt-get install -y $needs) >/dev/null || exit {NO_PACKAGES}
fi
"$b" {FLAG} {CHECK} || exit {NO_SANDBOX}
{START}printf '{{"host":"%s"}}\n' "$(cat "$d/remote-control-host-id")"
"#,
        preamble = preamble(),
        unpack = sent.unpack(),
    );
    let output = provider.run(id, &script).await?;
    let refused = match output.code {
        NO_PACKAGES => {
            Some("Git and bubblewrap could not be installed on it, and its threads need both")
        }
        NO_SANDBOX => Some(
            "this machine can’t protect its threads: its Linux does not allow the sandbox that keeps keys out of their reach. River Pilot ran nothing there",
        ),
        _ => None,
    };
    if let Some(why) = refused {
        tracing::warn!(stderr = %output.stderr.trim(), "a cloud machine cannot run protected threads");
        bail!(Trouble::Other(why.into()));
    }
    let started = ended(output, "Starting River Pilot")?;
    let host = last_json(&started.stdout)
        .and_then(|answer| answer["host"].as_str().map(str::to_owned))
        .context("the machine did not say which computer it is")?;

    say("Linking it");
    Ok(Ready {
        host,
        endpoint: allow(provider, id, owner).await?,
        build: sent.build(),
    })
}

/// The build a machine that runs `build` should run: this computer's River
/// Pilot for the same platform.
pub async fn latest(engine: &Arc<dyn Engine>, build: &str) -> Result<String> {
    let platform = build.split('/').next().unwrap_or_default().to_owned();
    let engine = engine.clone();
    tokio::task::spawn_blocking(move || {
        let hash = engine.build(&platform)?.hash;
        Ok(format!("{platform}/{hash}"))
    })
    .await
    .context("reading the daemon")?
}

/// Has machine `id` run this computer's River Pilot from now on, and answers
/// which build that is. It is not started yet.
pub async fn update(provider: &dyn Provider, id: &str, engine: &Arc<dyn Engine>) -> Result<String> {
    let sent = send(provider, id, engine, &|_| {}).await?;
    let script = format!(
        "{}{}\"$b\" stop >/dev/null 2>&1 || true\n{USE}rm -rf \"$s\"\n",
        preamble(),
        sent.unpack(),
    );
    run(provider, id, "Updating River Pilot", &script).await?;
    Ok(sent.build())
}

/// Has River Pilot on machine `id` let `owner` link to it, and answers where
/// it is. Asked again, it says where it is now.
pub async fn allow(provider: &dyn Provider, id: &str, owner: &Owner) -> Result<Endpoint> {
    let script = format!(
        "{}\"$b\" hosts allow {} {} --native {} --json\n",
        preamble(),
        quote(&owner.endpoint),
        quote(&format!("--name={}", owner.name)),
        quote(&format!("--link-host={}", owner.host)),
    );
    let allowed = run(provider, id, "Linking it", &script).await?;
    let answer =
        last_json(&allowed.stdout).context("River Pilot on the machine did not answer the link")?;
    Endpoint::parse(&answer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_daemon_arrives_whole() {
        use std::io::Read;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("daemon");
        let bytes: Vec<u8> = (0..200_000u32)
            .flat_map(|n| n.wrapping_mul(2_654_435_761).to_le_bytes())
            .collect();
        std::fs::write(&path, &bytes).unwrap();
        let (parts, sum) = pack(&path, 100_000).unwrap();
        assert!(parts.len() > 1);
        assert!(parts.iter().all(|part| part.len() <= 100_000));
        let mut back = Vec::new();
        flate2::read::GzDecoder::new(parts.concat().as_slice())
            .read_to_end(&mut back)
            .unwrap();
        assert!(back == bytes);
        assert_eq!(sum, hex::encode(Sha256::digest(&bytes)));
    }

    #[test]
    fn names_are_words() {
        assert_eq!(quote("Ann's Mac; rm -rf"), "'Ann'\\''s Mac; rm -rf'");
        assert_eq!(platform("Linux x86_64").unwrap(), "linux-x86_64");
        assert!(platform("Darwin arm64").is_err());
    }
}
