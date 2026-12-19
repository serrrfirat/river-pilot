//! A thread's Claude Code terminal: the user's own `claude`, interactive,
//! in a pty this window shows (`ClaudeTerminal.tsx`). It resumes the same
//! Claude Code session the thread's agent runs headless
//! (`river_pilot_harness::claude_code::session_id`), so the user can step
//! into the conversation and use what only the interactive CLI offers, such
//! as publishing claude.ai artifacts.
//!
//! One terminal a thread. It outlives its tab: a tab closed or a thread
//! switched away from detaches, and opening it again replays what it showed
//! (`SCROLLBACK`) and goes on. It ends when `claude` exits, the user ends it,
//! or River Pilot quits.

use std::{
    collections::{HashMap, VecDeque},
    ffi::OsStr,
    io::{Read, Write},
    path::PathBuf,
    sync::{Arc, Mutex},
};

use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use river_pilot_harness::claude_code;
use serde::Serialize;
use tauri::{
    State,
    ipc::{Channel, InvokeResponseBody},
};

/// The most recent output kept to show again when the tab reopens.
const SCROLLBACK: usize = 1 << 20;

#[derive(Default)]
pub struct ClaudeTerminals {
    open: Mutex<HashMap<String, Arc<Terminal>>>,
    /// Opens take turns, so two at once (a tab mounting twice, say) never start
    /// two `claude` for one thread.
    opening: tokio::sync::Mutex<()>,
}

pub struct Terminal {
    writer: Mutex<Box<dyn Write + Send>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    shown: Mutex<Shown>,
}

/// Where output goes, and what it was.
struct Shown {
    output: Option<Channel<InvokeResponseBody>>,
    scrollback: VecDeque<u8>,
    /// Set once `claude` exited, with how.
    ended: Option<Ended>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ended {
    pub code: Option<u32>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    /// Whether this started `claude`; false when it reattached.
    pub started: bool,
    /// Whether it resumed the thread's earlier Claude Code session.
    pub resumed: bool,
}

impl Drop for Terminal {
    fn drop(&mut self) {
        if let Ok(child) = self.child.get_mut() {
            let _ = child.kill();
        }
    }
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows: rows.max(2),
        cols: cols.max(10),
        pixel_width: 0,
        pixel_height: 0,
    }
}

impl Terminal {
    /// Starts `command` in a pty of `size`, showing what it writes on `output`.
    fn start(
        command: CommandBuilder,
        size: PtySize,
        output: Channel<InvokeResponseBody>,
    ) -> Result<Arc<Self>, String> {
        let pair = native_pty_system()
            .openpty(size)
            .map_err(|error| format!("Couldn’t open a terminal: {error}"))?;
        let child = pair
            .slave
            .spawn_command(command)
            .map_err(|error| format!("Couldn’t start Claude Code: {error}"))?;
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().map_err(text)?;
        let writer = pair.master.take_writer().map_err(text)?;
        let terminal = Arc::new(Self {
            writer: Mutex::new(writer),
            master: Mutex::new(pair.master),
            child: Mutex::new(child),
            shown: Mutex::new(Shown {
                output: Some(output),
                scrollback: VecDeque::new(),
                ended: None,
            }),
        });
        // The pty is read on a thread of its own: its reads block. It ends
        // with the program, or once the terminal is dropped.
        let reading = Arc::downgrade(&terminal);
        std::thread::Builder::new()
            .name("claude-terminal".to_owned())
            .spawn(move || {
                let mut buffer = vec![0u8; 16 * 1024];
                loop {
                    let read = reader.read(&mut buffer).unwrap_or(0);
                    let Some(terminal) = reading.upgrade() else {
                        return;
                    };
                    if read == 0 {
                        terminal.end();
                        return;
                    }
                    terminal.show(&buffer[..read]);
                }
            })
            .map_err(text)?;
        Ok(terminal)
    }

    /// Sends what the program wrote to the output attached, keeping the most
    /// recent `SCROLLBACK` to show again.
    fn show(&self, chunk: &[u8]) {
        let Ok(mut shown) = self.shown.lock() else {
            return;
        };
        shown.scrollback.extend(chunk);
        let over = shown.scrollback.len().saturating_sub(SCROLLBACK);
        shown.scrollback.drain(..over);
        if let Some(output) = &shown.output {
            let _ = output.send(InvokeResponseBody::Raw(chunk.to_vec()));
        }
    }

    /// Records that the program exited, and says so to the output attached.
    fn end(&self) {
        let code = self
            .child
            .lock()
            .ok()
            .and_then(|mut child| child.wait().ok())
            .map(|status| status.exit_code());
        let ended = Ended { code };
        let Ok(mut shown) = self.shown.lock() else {
            return;
        };
        if let Some(output) = &shown.output
            && let Ok(json) = serde_json::to_string(&ended)
        {
            let _ = output.send(InvokeResponseBody::Json(json));
        }
        shown.ended = Some(ended);
    }

    /// Shows the terminal on `output` from here on, starting with what it
    /// showed so far. False once its program ended: there is nothing to attach.
    fn attach(&self, output: Channel<InvokeResponseBody>) -> Result<bool, String> {
        let mut shown = self.shown.lock().map_err(text)?;
        if shown.ended.is_some() {
            return Ok(false);
        }
        let replay: Vec<u8> = shown.scrollback.iter().copied().collect();
        if !replay.is_empty() {
            let _ = output.send(InvokeResponseBody::Raw(replay));
        }
        shown.output = Some(output);
        Ok(true)
    }

    fn type_text(&self, data: &str) -> Result<(), String> {
        let mut writer = self.writer.lock().map_err(text)?;
        writer
            .write_all(data.as_bytes())
            .and_then(|()| writer.flush())
            .map_err(text)
    }

    fn resize(&self, size: PtySize) -> Result<(), String> {
        self.master.lock().map_err(text)?.resize(size).map_err(text)
    }
}

/// What starts the user's `claude` on the thread's Claude Code `session`.
fn claude(
    program: PathBuf,
    session: &str,
    resumed: bool,
    model: &str,
    cwd: &str,
    path: &OsStr,
) -> CommandBuilder {
    let mut command = CommandBuilder::new(program);
    command.arg(if resumed { "--resume" } else { "--session-id" });
    command.arg(session);
    let model = model.trim();
    if !model.is_empty() && model != "default" {
        command.arg("--model");
        command.arg(model);
    }
    command.cwd(PathBuf::from(cwd));
    command.env("PATH", path);
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    command
}

/// Opens the thread's terminal, or attaches `output` to the one it has:
/// output arrives as raw bytes, and its end as `{"code": …}` JSON.
#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "a Tauri command takes its arguments one by one"
)]
pub async fn claude_terminal_open(
    thread_id: String,
    cwd: String,
    program: String,
    model: String,
    cols: u16,
    rows: u16,
    output: Channel<InvokeResponseBody>,
    terminals: State<'_, ClaudeTerminals>,
) -> Result<Opened, String> {
    let _turn = terminals.opening.lock().await;
    let existing = terminals
        .open
        .lock()
        .map_err(text)?
        .get(&thread_id)
        .cloned();
    if let Some(terminal) = existing
        && terminal.attach(output.clone())?
    {
        let _ = terminal.resize(size(cols, rows));
        return Ok(Opened {
            started: false,
            resumed: true,
        });
    }
    let session = claude_code::session_id(&thread_id);
    let path = river_pilot_harness::environment::program_path().await;
    let program_name = program.trim().to_owned();
    let (resumed, found, session) = {
        let (program_name, path) = (program_name.clone(), path.clone());
        tauri::async_runtime::spawn_blocking(move || {
            let resumed = claude_code::default_claude_home()
                .is_some_and(|home| claude_code::session_exists(&home, &session));
            let found =
                river_pilot_harness::environment::find_program(program_name.as_ref(), &path);
            (resumed, found, session)
        })
        .await
        .map_err(text)?
    };
    let program_path = found.ok_or_else(|| {
        format!(
            "Claude Code ({program_name}) is not installed on this computer. Install it from https://code.claude.com, then start again."
        )
    })?;
    let command = claude(program_path, &session, resumed, &model, &cwd, &path);
    let terminal = Terminal::start(command, size(cols, rows), output)?;
    terminals
        .open
        .lock()
        .map_err(text)?
        .insert(thread_id, terminal);
    Ok(Opened {
        started: true,
        resumed,
    })
}

fn terminal(terminals: &ClaudeTerminals, thread_id: &str) -> Result<Arc<Terminal>, String> {
    terminals
        .open
        .lock()
        .map_err(text)?
        .get(thread_id)
        .cloned()
        .ok_or_else(|| "This thread has no Claude Code terminal".to_owned())
}

/// Types `data` into the thread's terminal.
#[tauri::command]
pub fn claude_terminal_input(
    thread_id: String,
    data: String,
    terminals: State<'_, ClaudeTerminals>,
) -> Result<(), String> {
    terminal(&terminals, &thread_id)?.type_text(&data)
}

/// Fits the thread's terminal to `cols` × `rows`.
#[tauri::command]
pub fn claude_terminal_resize(
    thread_id: String,
    cols: u16,
    rows: u16,
    terminals: State<'_, ClaudeTerminals>,
) -> Result<(), String> {
    terminal(&terminals, &thread_id)?.resize(size(cols, rows))
}

/// Stops sending the thread's terminal output to `channel`, which keeps
/// `claude` running: the tab closed, or its thread is no longer shown. A
/// channel a later open attached already is left as it is.
#[tauri::command]
pub fn claude_terminal_detach(
    thread_id: String,
    channel: u32,
    terminals: State<'_, ClaudeTerminals>,
) -> Result<(), String> {
    if let Ok(terminal) = terminal(&terminals, &thread_id) {
        let mut shown = terminal.shown.lock().map_err(text)?;
        if shown
            .output
            .as_ref()
            .is_some_and(|output| output.id() == channel)
        {
            shown.output = None;
        }
    }
    Ok(())
}

/// Ends the thread's terminal and the `claude` in it.
#[tauri::command]
pub fn claude_terminal_close(
    thread_id: String,
    terminals: State<'_, ClaudeTerminals>,
) -> Result<(), String> {
    let removed = terminals.open.lock().map_err(text)?.remove(&thread_id);
    if let Some(terminal) = removed {
        let _ = terminal.child.lock().map_err(text)?.kill();
    }
    Ok(())
}

fn text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

#[cfg(all(test, unix))]
mod tests {
    use std::{
        sync::{Arc, Mutex},
        time::{Duration, Instant},
    };

    use portable_pty::CommandBuilder;
    use tauri::ipc::{Channel, InvokeResponseBody};

    use super::{Terminal, size};

    /// What a channel received: the bytes shown, and the end as JSON.
    #[derive(Default)]
    struct Received {
        shown: Vec<u8>,
        ended: Option<String>,
    }

    fn channel() -> (Channel<InvokeResponseBody>, Arc<Mutex<Received>>) {
        let received = Arc::new(Mutex::new(Received::default()));
        let into = received.clone();
        let channel = Channel::new(move |body| {
            let mut received = into.lock().expect("received");
            match body {
                InvokeResponseBody::Raw(bytes) => received.shown.extend(bytes),
                InvokeResponseBody::Json(json) => received.ended = Some(json),
            }
            Ok(())
        });
        (channel, received)
    }

    fn until(received: &Mutex<Received>, done: impl Fn(&Received) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !done(&received.lock().expect("received")) {
            assert!(Instant::now() < deadline, "the terminal never got there");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn text(received: &Received) -> String {
        String::from_utf8_lossy(&received.shown).into_owned()
    }

    #[test]
    fn a_terminal_shows_its_program_takes_typing_and_shows_it_all_again_when_reopened() {
        let mut command = CommandBuilder::new("/bin/sh");
        command.args([
            "-c",
            "printf 'ready\\n'; read line; printf 'got %s\\n' \"$line\"",
        ]);
        let (first, seen) = channel();
        let terminal = Terminal::start(command, size(80, 24), first).expect("started");
        until(&seen, |seen| text(seen).contains("ready"));

        // Its tab opens again: what it showed comes first, then what follows.
        let (second, reopened) = channel();
        assert!(terminal.attach(second).expect("attached"));
        assert!(text(&reopened.lock().expect("received")).contains("ready"));
        terminal.type_text("hello\r").expect("typed");
        until(&reopened, |seen| text(seen).contains("got hello"));
        until(&reopened, |seen| seen.ended.is_some());
        assert_eq!(
            reopened.lock().expect("received").ended.as_deref(),
            Some(r#"{"code":0}"#)
        );
        // The first tab no longer hears it.
        assert!(!text(&seen.lock().expect("received")).contains("got hello"));

        // Once the program ended there is nothing to attach to: the next open starts it again.
        let (third, _) = channel();
        assert!(!terminal.attach(third).expect("attached"));
    }

    #[test]
    fn claude_resumes_the_thread_s_session_in_its_folder_on_its_model() {
        let path = std::ffi::OsString::from("/usr/bin:/bin");
        let resumed = super::claude("/bin/claude".into(), "s-1", true, "opus", "/tmp", &path);
        let args: Vec<_> = resumed
            .get_argv()
            .iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert_eq!(args, ["/bin/claude", "--resume", "s-1", "--model", "opus"]);
        assert_eq!(
            resumed.get_cwd().map(|cwd| cwd.as_os_str()),
            Some("/tmp".as_ref())
        );
        assert_eq!(resumed.get_env("TERM"), Some("xterm-256color".as_ref()));

        let begun = super::claude("claude".into(), "s-1", false, " default ", "/tmp", &path);
        let args: Vec<_> = begun
            .get_argv()
            .iter()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert_eq!(args, ["claude", "--session-id", "s-1"]);
    }
}
