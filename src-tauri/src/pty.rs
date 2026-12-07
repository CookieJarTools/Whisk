use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};

use crate::system::find_program;

/// Terminals: each is a real pseudo-terminal (ConPTY on Windows) running a
/// shell or a program, streamed to xterm.js in the interface.
struct Pty {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

#[derive(Default)]
pub struct PtyState {
    next_id: AtomicU32,
    ptys: Arc<Mutex<HashMap<u32, Pty>>>,
}

#[derive(Clone, Serialize)]
struct PtyOutput {
    id: u32,
    data: String,
}

#[derive(Clone, Serialize)]
struct PtyExit {
    id: u32,
    code: Option<u32>,
}

/// PowerShell 7 if it's installed, else Windows PowerShell; $SHELL elsewhere.
fn default_shell() -> String {
    #[cfg(windows)]
    {
        if find_program("pwsh").is_some() {
            return "pwsh.exe".into();
        }
        "powershell.exe".into()
    }
    #[cfg(not(windows))]
    {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into())
    }
}

fn shell_args(line: &str) -> Vec<String> {
    #[cfg(windows)]
    {
        vec!["-NoLogo".into(), "-NoProfile".into(), "-Command".into(), line.into()]
    }
    #[cfg(not(windows))]
    {
        vec!["-lc".into(), line.into()]
    }
}

/// The longest prefix of `bytes` that is whole UTF-8; the rest waits for the next read.
fn split_utf8(bytes: &[u8]) -> usize {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes.len(),
        Err(e) if e.error_len().is_none() => e.valid_up_to(),
        Err(_) => bytes.len(),
    }
}

/// What a terminal runs: an interactive shell, a program, or a command line for the shell.
pub struct Launch {
    pub cwd: String,
    pub program: Option<String>,
    pub args: Vec<String>,
    pub command_line: Option<String>,
    pub env: HashMap<String, String>,
    pub cols: u16,
    pub rows: u16,
}

/// Starts a pseudo-terminal. Output goes to `on_output` as it arrives, and
/// `on_exit` gets the exit code once the program has ended.
fn start(
    launch: Launch,
    mut on_output: impl FnMut(String) + Send + 'static,
    on_exit: impl FnOnce(Option<u32>) + Send + 'static,
) -> Result<Pty, String> {
    let pair = native_pty_system()
        .openpty(PtySize { rows: launch.rows.max(2), cols: launch.cols.max(10), pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())?;
    // A command line runs through the shell, so it's written the way you'd type it there.
    let (program, args) = match (launch.program, launch.command_line) {
        (_, Some(line)) => (default_shell(), shell_args(&line)),
        (Some(program), None) => (program, launch.args),
        (None, None) => (default_shell(), launch.args),
    };
    let resolved = find_program(&program).map(|p| p.to_string_lossy().into_owned()).unwrap_or(program.clone());
    let mut cmd = CommandBuilder::new(resolved);
    cmd.args(&args);
    cmd.cwd(&launch.cwd);
    for (key, value) in crate::system::child_env() {
        match value {
            Some(value) => cmd.env(key, value),
            None => cmd.env_remove(key),
        }
    }
    for (key, value) in crate::claude_code::terminal_env() {
        cmd.env(key, value);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    for (k, v) in launch.env {
        cmd.env(k, v);
    }
    let mut child = pair.slave.spawn_command(cmd).map_err(|e| format!("Couldn't start {program}: {e}"))?;
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let killer = child.clone_killer();

    std::thread::spawn(move || {
        let mut buf = [0u8; 16 * 1024];
        let mut pending: Vec<u8> = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    let whole = split_utf8(&pending);
                    if whole == 0 {
                        continue;
                    }
                    on_output(String::from_utf8_lossy(&pending[..whole]).into_owned());
                    pending.drain(..whole);
                }
            }
        }
    });

    // ConPTY doesn't end the output stream when the program exits, so wait on
    // the process itself.
    std::thread::spawn(move || {
        let code = child.wait().ok().map(|s| s.exit_code());
        // Give the reader a moment to pass on the last of the output.
        std::thread::sleep(std::time::Duration::from_millis(120));
        on_exit(code);
    });

    Ok(Pty { master: pair.master, writer, killer })
}

#[tauri::command]
pub fn pty_spawn(
    app: AppHandle,
    state: State<'_, PtyState>,
    cwd: String,
    program: Option<String>,
    args: Vec<String>,
    command_line: Option<String>,
    env: Option<HashMap<String, String>>,
    cols: u16,
    rows: u16,
) -> Result<u32, String> {
    let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let out_app = app.clone();
    let ptys = state.ptys.clone();
    let launch = Launch { cwd, program, args, command_line, env: env.unwrap_or_default(), cols, rows };
    let pty = start(
        launch,
        move |data| {
            let _ = out_app.emit("pty-output", PtyOutput { id, data });
        },
        move |code| {
            // Dropping the terminal closes its pipes.
            ptys.lock().unwrap().remove(&id);
            let _ = app.emit("pty-exit", PtyExit { id, code });
        },
    )?;
    state.ptys.lock().unwrap().insert(id, pty);
    Ok(id)
}

#[tauri::command]
pub fn pty_write(state: State<'_, PtyState>, id: u32, data: String) -> Result<(), String> {
    let mut ptys = state.ptys.lock().unwrap();
    let pty = ptys.get_mut(&id).ok_or("That terminal has closed")?;
    pty.writer.write_all(data.as_bytes()).and_then(|_| pty.writer.flush()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pty_resize(state: State<'_, PtyState>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let ptys = state.ptys.lock().unwrap();
    let pty = ptys.get(&id).ok_or("That terminal has closed")?;
    pty.master
        .resize(PtySize { rows: rows.max(2), cols: cols.max(10), pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pty_kill(state: State<'_, PtyState>, id: u32) -> Result<(), String> {
    if let Some(mut pty) = state.ptys.lock().unwrap().remove(&id) {
        let _ = pty.killer.kill();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{split_utf8, start, Launch};
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn runs_a_command_line_through_the_shell_and_reports_its_exit() {
        let (out_tx, out_rx) = mpsc::channel::<String>();
        let (exit_tx, exit_rx) = mpsc::channel::<Option<u32>>();
        let launch = Launch {
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            program: None,
            args: vec![],
            // Means the same in PowerShell and in sh-like shells.
            command_line: Some("echo whisk-pty-ok; exit 3".into()),
            env: Default::default(),
            cols: 80,
            rows: 24,
        };
        let mut pty = start(launch, move |data| drop(out_tx.send(data)), move |code| {
            let _ = exit_tx.send(code);
        })
        .expect("terminal starts");
        // ConPTY asks where the cursor is before running anything; xterm.js answers in the app.
        let mut output = String::new();
        let deadline = std::time::Instant::now() + Duration::from_secs(30);
        let code = loop {
            if let Ok(data) = out_rx.recv_timeout(Duration::from_millis(50)) {
                if data.contains("\x1b[6n") {
                    use std::io::Write;
                    pty.writer.write_all(b"\x1b[1;1R").unwrap();
                }
                output.push_str(&data);
            }
            if let Ok(code) = exit_rx.try_recv() {
                break code;
            }
            assert!(std::time::Instant::now() < deadline, "program didn't exit; output so far: {output:?}");
        };
        output.extend(out_rx.try_iter());
        drop(pty);
        assert!(output.contains("whisk-pty-ok"), "output was: {output:?}");
        assert_eq!(code, Some(3));
    }

    /// On Linux the program leads its own session, so when it ends the kernel hangs up on
    /// everything in its foreground group too: the vite that `npm run dev` started doesn't
    /// outlive Stop.
    #[cfg(unix)]
    #[test]
    fn stopping_ends_what_the_program_started_too() {
        // Anchored, so it matches the sleep itself and not a shell whose command line mentions it.
        let running = || std::process::Command::new("pgrep").args(["-f", "^sleep 917$"]).status().map(|s| s.success()).unwrap_or(false);
        let launch = Launch {
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            program: Some("sh".into()),
            args: vec!["-c".into(), "sleep 917 & sleep 918".into()],
            command_line: None,
            env: Default::default(),
            cols: 80,
            rows: 24,
        };
        let mut pty = start(launch, |_| {}, |_| {}).expect("terminal starts");
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while !running() {
            assert!(std::time::Instant::now() < deadline, "the background sleep never started");
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = pty.killer.kill();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while running() {
            assert!(std::time::Instant::now() < deadline, "the background sleep outlived stop()");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    #[test]
    fn keeps_a_split_character_for_the_next_read() {
        let pound = "£".as_bytes();
        let mut bytes = b"ab".to_vec();
        bytes.push(pound[0]);
        assert_eq!(split_utf8(&bytes), 2);
        bytes.push(pound[1]);
        assert_eq!(split_utf8(&bytes), 4);
    }
}
