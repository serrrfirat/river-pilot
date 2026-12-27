//! The commands of a program that is kept apart from what it works on
//! (`Apart`). Each shell the program starts is this executable, which hands
//! the command over a socket to the daemon (`hand_over`). The daemon runs it
//! in the thread's own sandbox and sends back what it prints and how it
//! ended. When the program ends a command, its end of the socket closes, and
//! the daemon ends what it had started.
//!
//! The same socket leads to the servers River Pilot runs on this computer for
//! the program (`reach`), and to no other port.

use std::{
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncBufReadExt as _, AsyncRead, AsyncReadExt as _, AsyncWriteExt as _, BufReader},
    net::{TcpStream, UnixListener, UnixStream, unix::OwnedWriteHalf},
};

use super::{Apart, Launch, withheld};
use crate::{environment, ops::SandboxFor};

/// Longest first line of a connection, in bytes: a command is at most this
/// long.
const LONGEST: u64 = 4 << 20;

const ENDED: u8 = 0;
const OUTPUT: u8 = 1;
const ERRORS: u8 = 2;

/// What a connection is for: its first line, as JSON.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Ask {
    /// Runs a shell with these arguments.
    Run(Vec<String>),
    /// Joins this port of the computer.
    Reach(u16),
}

/// Takes a program's commands until it is dropped, which ends those running.
pub struct Hands {
    task: tokio::task::JoinHandle<()>,
    socket: PathBuf,
}

impl Drop for Hands {
    fn drop(&mut self) {
        self.task.abort();
        let _ = std::fs::remove_file(&self.socket);
    }
}

impl Hands {
    /// Takes commands on `socket` and runs them in `cwd`, each in a sandbox
    /// `sandbox` makes. `ports` are those of this computer it may join.
    pub fn open(socket: &Path, cwd: &Path, ports: &[u16], sandbox: SandboxFor) -> Result<Self> {
        let _ = std::fs::remove_file(socket);
        let listener =
            UnixListener::bind(socket).with_context(|| format!("opening {}", socket.display()))?;
        let (cwd, ports): (Arc<Path>, Arc<[u16]>) = (cwd.into(), ports.into());
        let task = tokio::spawn(async move {
            // Dropped with this task, which ends every connection's work.
            let mut taken = tokio::task::JoinSet::new();
            loop {
                tokio::select! {
                    Ok((stream, _)) = listener.accept() => {
                        let (cwd, ports, sandbox) = (cwd.clone(), ports.clone(), sandbox.clone());
                        taken.spawn(async move {
                            if let Err(error) = take(stream, &cwd, &ports, sandbox).await {
                                tracing::debug!(error = %format!("{error:#}"), "a command's connection ended");
                            }
                        });
                    }
                    Some(_) = taken.join_next() => {}
                }
            }
        });
        Ok(Self {
            task,
            socket: socket.to_path_buf(),
        })
    }
}

async fn take(stream: UnixStream, cwd: &Path, ports: &[u16], sandbox: SandboxFor) -> Result<()> {
    let (from, mut to) = stream.into_split();
    let mut from = BufReader::new(from.take(LONGEST));
    let mut line = Vec::new();
    from.read_until(b'\n', &mut line).await?;
    match serde_json::from_slice(&line).context("reading what is asked")? {
        Ask::Reach(port) => {
            ensure!(ports.contains(&port), "port {port} isn't one of its own");
            let server = TcpStream::connect(("127.0.0.1", port)).await?;
            let (mut answers, mut asks) = server.into_split();
            // The servers' answers have no end but the connection's.
            from.get_mut().set_limit(u64::MAX);
            tokio::select! {
                sent = tokio::io::copy(&mut from, &mut asks) => sent?,
                sent = tokio::io::copy(&mut answers, &mut to) => sent?,
            };
        }
        Ask::Run(args) => {
            let to = tokio::sync::Mutex::new(to);
            let ended = tokio::select! {
                ended = run(args, cwd, sandbox, &to) => ended,
                // Nothing more is sent: this is the other side going away.
                _ = from.read_u8() => return Ok(()),
            };
            let code = match ended {
                Ok(code) => code,
                Err(error) => {
                    let said = format!("River Pilot couldn't run this command: {error:#}\n");
                    send(&to, ERRORS, said.as_bytes()).await?;
                    126
                }
            };
            send(&to, ENDED, &code.to_be_bytes()).await?;
        }
    }
    Ok(())
}

async fn send(to: &tokio::sync::Mutex<OwnedWriteHalf>, kind: u8, data: &[u8]) -> Result<()> {
    let mut to = to.lock().await;
    to.write_u8(kind).await?;
    to.write_u32(u32::try_from(data.len())?).await?;
    to.write_all(data).await?;
    Ok(())
}

/// The arguments of the shell inside, which reads no login file and leaves
/// its folder where the program can't be told of it.
fn shell(args: Vec<String>) -> Vec<String> {
    args.into_iter()
        .filter(|arg| !["-l", "--login"].contains(&arg.as_str()))
        .map(|arg| match arg.rfind(">| ") {
            // Claude Code has the shell write where it ended up in a folder
            // only Claude Code itself may write.
            Some(at) => format!(
                "{}{}",
                &arg[..at],
                arg[at..].replace(Apart::WRITTEN, "/tmp")
            ),
            None => arg,
        })
        .collect()
}

async fn run(
    args: Vec<String>,
    cwd: &Path,
    sandbox: SandboxFor,
    to: &tokio::sync::Mutex<OwnedWriteHalf>,
) -> Result<i32> {
    let folder = cwd.to_path_buf();
    let spec = tokio::task::spawn_blocking(move || sandbox(&folder)).await??;
    let args = shell(args);
    let argv: Vec<&OsStr> = std::iter::once("bash")
        .chain(args.iter().map(String::as_str))
        .map(OsStr::new)
        .collect();
    let env = [("CLAUDECODE", "1"), ("GIT_EDITOR", "true")]
        .map(|(name, value)| (name.to_owned(), OsString::from(value)));
    let launch = Launch::new(&spec, cwd, &env, &args.join(" "), &argv).await?;
    let mut command = environment::Grouped::new(&launch.program);
    command
        .args(&launch.args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    for name in withheld() {
        command.env_remove(name);
    }
    let mut child = command
        .spawn(environment::Leftovers::Kill)
        .context("starting the sandbox")?;
    let output = child.take_stdout().context("its output")?;
    let errors = child.take_stderr().context("its errors")?;
    tokio::try_join!(pass_on(output, OUTPUT, to), pass_on(errors, ERRORS, to))?;
    let status = child.wait().await?;
    use std::os::unix::process::ExitStatusExt as _;
    Ok(status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0)))
}

async fn pass_on(
    mut from: impl AsyncRead + Unpin,
    kind: u8,
    to: &tokio::sync::Mutex<OwnedWriteHalf>,
) -> Result<()> {
    let mut buffer = vec![0; 64 << 10];
    loop {
        match from.read(&mut buffer).await? {
            0 => return Ok(()),
            read => send(to, kind, &buffer[..read]).await?,
        }
    }
}

/// Hands this shell's command over, prints what comes back, and returns how
/// it ended.
#[cfg(target_os = "linux")]
pub(super) fn hand_over(args: &[OsString]) -> Result<i32> {
    use std::io::{Read as _, Write as _};

    let args = args
        .iter()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    let mut daemon =
        std::os::unix::net::UnixStream::connect(Path::new(super::INSIDE).join("hands"))
            .context("River Pilot has gone")?;
    let mut ask = serde_json::to_vec(&Ask::Run(args))?;
    ask.push(b'\n');
    ensure!(ask.len() as u64 <= LONGEST, "that command is too long");
    daemon.write_all(&ask)?;
    loop {
        let mut head = [0; 5];
        daemon
            .read_exact(&mut head)
            .context("River Pilot ended this command")?;
        let length = u32::from_be_bytes([head[1], head[2], head[3], head[4]]);
        let mut data = vec![0; length as usize];
        daemon.read_exact(&mut data)?;
        match head[0] {
            OUTPUT => {
                let mut output = std::io::stdout().lock();
                output.write_all(&data)?;
                output.flush()?;
            }
            ERRORS => std::io::stderr().lock().write_all(&data)?,
            _ => {
                return Ok(i32::from_be_bytes(
                    data.try_into().ok().context("how it ended")?,
                ));
            }
        }
    }
}

/// Joins each connection to `listener` to `port` of the computer outside.
#[cfg(target_os = "linux")]
pub(super) async fn reach(listener: tokio::net::TcpListener, port: u16) {
    while let Ok((mut from, _)) = listener.accept().await {
        tokio::spawn(async move {
            let mut daemon = UnixStream::connect(Path::new(super::INSIDE).join("hands")).await?;
            let mut ask = serde_json::to_vec(&Ask::Reach(port))?;
            ask.push(b'\n');
            daemon.write_all(&ask).await?;
            tokio::io::copy_bidirectional(&mut from, &mut daemon).await?;
            anyhow::Ok(())
        });
    }
}
