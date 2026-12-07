use std::path::PathBuf;
use std::process::Command;

use tauri::{AppHandle, Manager};

use crate::appimage;

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(unix)]
use std::os::unix::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Builds a `Command` for a program found on PATH. Windows `.cmd`/`.bat` shims
/// (how npm installs CLIs) can't be spawned directly, so they go through `cmd /c`.
pub fn resolve_command(program: &str, args: &[String]) -> Result<Command, String> {
    let path = find_program(program).ok_or_else(|| format!("{program} isn't installed or isn't on PATH"))?;
    let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let mut cmd = if ext == "cmd" || ext == "bat" {
        let mut c = Command::new("cmd");
        c.arg("/c").arg(&path);
        c
    } else {
        Command::new(&path)
    };
    cmd.args(args);
    user_env(&mut cmd);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    Ok(cmd)
}

/// Where per-user tool installers put programs, in case they aren't on PATH yet.
fn tool_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
        let home = PathBuf::from(home);
        for sub in [
            "go/bin",
            ".cargo/bin",
            ".dotnet/tools",
            ".local/bin",
            ".bun/bin",
            ".deno/bin",
            ".volta/bin",
            ".npm-global/bin",
            ".local/share/pnpm",
            ".whisk/debuggers/netcoredbg",
        ] {
            dirs.push(home.join(sub));
        }
        // Ruby keeps per-user gems in a folder for each Ruby version.
        for gems in [".local/share/gem/ruby", ".gem/ruby"] {
            if let Ok(versions) = std::fs::read_dir(home.join(gems)) {
                dirs.extend(versions.flatten().map(|v| v.path().join("bin")));
            }
        }
    }
    #[cfg(not(windows))]
    dirs.push(PathBuf::from("/usr/local/go/bin"));
    // LLVM's installer (for lldb-dap) doesn't always add itself to PATH.
    if let Some(program_files) = std::env::var_os("ProgramFiles") {
        dirs.push(PathBuf::from(program_files).join("LLVM").join("bin"));
    }
    if let Some(appdata) = std::env::var_os("APPDATA") {
        dirs.push(PathBuf::from(appdata).join("npm"));
    }
    dirs
}

/// Like `which`, but also looks in the usual per-user tool folders. Searches the user's
/// own PATH, not the one an AppImage starts Whisk with.
pub fn find_program(program: &str) -> Option<PathBuf> {
    let path_var = appimage::user_path().unwrap_or_default();
    let cwd = std::env::current_dir().ok()?;
    if let Ok(path) = which::which_in(program, Some(&path_var), &cwd) {
        return Some(path);
    }
    let mut paths: Vec<PathBuf> = tool_dirs();
    paths.extend(std::env::split_paths(&path_var));
    let joined = std::env::join_paths(paths).ok()?;
    which::which_in(program, Some(joined), cwd).ok()
}

/// What to change in the environment of every program Whisk starts: the user's own
/// environment rather than an AppImage's, and a PATH that also has the tool folders, so
/// a command finds the same `rustup` or `pyright` that Whisk's checks found.
pub fn child_env() -> Vec<(String, Option<String>)> {
    let mut changes: Vec<(String, Option<String>)> = appimage::changes().iter().filter(|(key, _)| key != "PATH").cloned().collect();
    let mut paths: Vec<PathBuf> = std::env::split_paths(&appimage::user_path().unwrap_or_default()).collect();
    for dir in tool_dirs() {
        if dir.is_dir() && !paths.contains(&dir) {
            paths.push(dir);
        }
    }
    if let Ok(path) = std::env::join_paths(paths) {
        changes.push(("PATH".into(), Some(path.to_string_lossy().into_owned())));
    }
    changes
}

/// Gives a command the environment from `child_env`.
pub fn user_env(cmd: &mut Command) -> &mut Command {
    for (key, value) in child_env() {
        match value {
            Some(value) => cmd.env(key, value),
            None => cmd.env_remove(key),
        };
    }
    cmd
}

#[tauri::command]
pub fn which_program(program: String) -> Option<String> {
    find_program(&program).map(|p| p.to_string_lossy().to_string())
}

/// Re-reads PATH from the registry (user + machine), so tools an installer just
/// added are found without restarting Whisk. Child processes inherit it too.
#[tauri::command]
pub fn refresh_path() {
    #[cfg(windows)]
    {
        let read = |key: &str| -> Option<String> {
            let out = Command::new("reg").args(["query", key, "/v", "Path"]).creation_flags(CREATE_NO_WINDOW).output().ok()?;
            let text = String::from_utf8_lossy(&out.stdout).to_string();
            let line = text.lines().find(|l| l.trim_start().starts_with("Path"))?.to_string();
            let value = line.splitn(2, "REG_").nth(1)?.splitn(2, ' ').nth(1)?.trim().to_string();
            Some(expand_env(&value))
        };
        let machine = read(r"HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment");
        let user = read(r"HKCU\Environment");
        let current = std::env::var("PATH").unwrap_or_default();
        let mut seen = std::collections::HashSet::new();
        let merged: Vec<String> = [current, machine.unwrap_or_default(), user.unwrap_or_default()]
            .iter()
            .flat_map(|p| p.split(';').map(str::to_string).collect::<Vec<_>>())
            .filter(|p| !p.trim().is_empty() && seen.insert(p.to_lowercase()))
            .collect();
        // SAFETY: called from a command handler; nothing else mutates the environment concurrently.
        unsafe { std::env::set_var("PATH", merged.join(";")) };
    }
}

#[cfg(windows)]
fn expand_env(value: &str) -> String {
    let mut out = String::new();
    let mut rest = value;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        match after.find('%') {
            Some(end) => {
                let name = &after[..end];
                out.push_str(&std::env::var(name).unwrap_or_else(|_| format!("%{name}%")));
                rest = &after[end + 1..];
            }
            None => {
                out.push_str(&rest[start..]);
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out
}

#[tauri::command]
pub fn open_external(url: String) -> Result<(), String> {
    if cfg!(windows) {
        return tauri_plugin_opener::open_url(url, None::<&str>).map_err(|e| e.to_string());
    }
    open_with_desktop(url)
}

#[tauri::command]
pub fn open_path(path: String) -> Result<(), String> {
    if cfg!(windows) {
        return tauri_plugin_opener::open_path(path, None::<&str>).map_err(|e| e.to_string());
    }
    open_with_desktop(path)
}

/// Shows a file or folder in the file manager: selected in Explorer on Windows, its folder opened elsewhere.
#[tauri::command]
pub fn reveal_path(path: String) -> Result<(), String> {
    if cfg!(windows) {
        return tauri_plugin_opener::reveal_item_in_dir(&path).map_err(|e| e.to_string());
    }
    let folder = std::path::Path::new(&path).parent().map_or(path.clone(), |p| p.to_string_lossy().into_owned());
    open_with_desktop(folder)
}

/// Opens a link or a file in the desktop's default app, through xdg-open or whichever
/// launcher is installed, with the user's own environment. The opener plugin would pass
/// on an AppImage's, and the browser or file manager may not start with its libraries.
fn open_with_desktop(target: String) -> Result<(), String> {
    use std::process::Stdio;
    for mut launcher in open::commands(&target) {
        let started = user_env(&mut launcher).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
        // The first launcher that exists does the opening; trying the next after a failure could open it twice.
        if let Ok(mut child) = started {
            std::thread::spawn(move || child.wait());
            return Ok(());
        }
    }
    Err(format!("Couldn't find an app to open {target}"))
}

/// Terminal apps to try on Linux, with the arguments that go before the program to run.
#[cfg(not(windows))]
const TERMINALS: &[(&str, &[&str])] = &[
    ("x-terminal-emulator", &["-e"]),
    ("kitty", &[]),
    ("ghostty", &["-e"]),
    ("alacritty", &["-e"]),
    ("foot", &[]),
    ("wezterm", &["start", "--"]),
    ("gnome-terminal", &["--"]),
    ("konsole", &["-e"]),
    ("xfce4-terminal", &["-x"]),
    ("xterm", &["-e"]),
];

/// $TERMINAL if it's set, else the first of the usual terminal apps that's installed.
#[cfg(not(windows))]
fn terminal_app() -> Option<(String, Vec<&'static str>)> {
    let before = |path: &str| {
        let name = std::path::Path::new(path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        TERMINALS.iter().find(|(t, _)| *t == name).map(|(_, b)| b.to_vec()).unwrap_or_else(|| vec!["-e"])
    };
    if let Some(t) = std::env::var("TERMINAL").ok().filter(|t| !t.is_empty()) {
        let b = before(&t);
        return Some((t, b));
    }
    TERMINALS.iter().find(|(t, _)| find_program(t).is_some()).map(|(t, b)| (t.to_string(), b.to_vec()))
}

/// Opens a new terminal window in `cwd` running `args` (program first).
/// Prefers Windows Terminal, falling back to a plain console. On Linux, $TERMINAL
/// or the first terminal app found.
#[tauri::command]
pub fn open_in_terminal(cwd: String, args: Vec<String>) -> Result<(), String> {
    if args.is_empty() {
        return Err("Nothing to run".into());
    }
    #[cfg(windows)]
    {
        let mut cmd = if which::which("wt").is_ok() {
            let mut c = Command::new("wt");
            c.arg("-d").arg(&cwd).args(&args);
            c
        } else {
            let mut c = Command::new("cmd");
            c.args(["/c", "start", "", "/D"]).arg(&cwd).args(["cmd", "/k"]).args(&args);
            c
        };
        cmd.current_dir(&cwd).creation_flags(CREATE_NO_WINDOW);
        cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        let (terminal, before) = terminal_app().ok_or("Couldn't find a terminal app. Set $TERMINAL to the one you use.")?;
        // Apps started from a launcher may not have the shell's PATH, so the terminal gets the full path.
        let program = find_program(&args[0]).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| args[0].clone());
        let mut cmd = Command::new(&terminal);
        user_env(&mut cmd)
            .args(before)
            .arg(program)
            .args(&args[1..])
            .current_dir(&cwd)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Couldn't open {terminal}: {e}"))
    }
}

/// Windows gives each user their own temp folder; Linux's /tmp is shared by everyone on
/// the machine, so there Whisk's temporary files go in ~/.whisk/tmp instead.
fn temp_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if cfg!(windows) {
        return Ok(std::env::temp_dir().join("whisk"));
    }
    Ok(app.path().home_dir().map_err(|e| e.to_string())?.join(".whisk").join("tmp"))
}

#[tauri::command]
pub fn write_temp(app: AppHandle, name: String, content: String) -> Result<String, String> {
    let safe: String = name.chars().map(|c| if c.is_alphanumeric() || c == '.' || c == '-' { c } else { '_' }).collect();
    let mut path: PathBuf = temp_dir(&app)?;
    std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    path.push(safe);
    std::fs::write(&path, content).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

/// Where user plugins live: `~/.whisk/plugins/<plugin>/plugin.js`. Created on first ask.
/// The home folder rather than AppData, because Windows redirects AppData for apps
/// launched from packaged (MSIX) apps, which leaves Explorer unable to open it.
#[tauri::command]
pub fn plugins_dir(app: AppHandle) -> Result<String, String> {
    let dir = app.path().home_dir().map_err(|e| e.to_string())?.join(".whisk").join("plugins");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.to_string_lossy().to_string())
}

/// Writes where this copy of Whisk is to `~/.whisk/install-path`, which is how the Unity
/// package finds it on Linux (on Windows the installer records it in the registry). An
/// AppImage can live anywhere, so this happens on every start. Development builds leave
/// it alone, so they don't take over from the installed Whisk.
pub fn record_install_path(app: &AppHandle) {
    if cfg!(windows) || cfg!(debug_assertions) {
        return;
    }
    let exe = std::env::var_os("APPIMAGE").map(PathBuf::from).or_else(|| std::env::current_exe().ok());
    let (Some(exe), Ok(home)) = (exe, app.path().home_dir()) else { return };
    let dir = home.join(".whisk");
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(dir.join("install-path"), exe.to_string_lossy().as_bytes());
}

/// Where Whisk installs debug adapters it downloads: `~/.whisk/debuggers`.
#[tauri::command]
pub fn debuggers_dir(app: AppHandle) -> Result<String, String> {
    let dir = app.path().home_dir().map_err(|e| e.to_string())?.join(".whisk").join("debuggers");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.to_string_lossy().to_string())
}

/// Where a file that ships with Whisk lives (the Unity package, the Unity debugger).
#[tauri::command]
pub fn bundled_path(app: AppHandle, name: String) -> Result<String, String> {
    let path = app.path().resource_dir().map_err(|e| e.to_string())?.join(name);
    Ok(path.to_string_lossy().trim_start_matches(r"\\?\").to_string())
}

/// Deletes one file (not folders). Missing files are fine.
#[tauri::command]
pub fn remove_file(path: String) -> Result<(), String> {
    match std::fs::remove_file(&path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

/// Copies a folder and everything in it, replacing what's at `to`.
#[tauri::command]
pub fn copy_dir(from: String, to: String) -> Result<(), String> {
    fn copy(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
        std::fs::create_dir_all(to)?;
        for entry in std::fs::read_dir(from)? {
            let entry = entry?;
            let target = to.join(entry.file_name());
            if entry.file_type()?.is_dir() {
                copy(&entry.path(), &target)?;
            } else {
                std::fs::copy(entry.path(), target)?;
            }
        }
        Ok(())
    }
    copy(std::path::Path::new(&from), std::path::Path::new(&to)).map_err(|e| e.to_string())
}

#[derive(Clone, serde::Serialize)]
pub struct FileArg {
    path: String,
    /// 1-based; 0 when not given.
    line: u32,
    col: u32,
}

#[derive(Clone, serde::Serialize)]
pub struct StartupArgs {
    folder: Option<String>,
    files: Vec<FileArg>,
}

/// Splits `F:\Game\Player.cs:42:7` into the path and its line and column.
/// Drive letters are colons too, so only trailing numbers count.
fn split_position(arg: &str) -> (&str, u32, u32) {
    let mut rest = arg;
    let mut numbers = Vec::new();
    while numbers.len() < 2 {
        match rest.rsplit_once(':') {
            Some((head, tail)) if !tail.is_empty() && tail.chars().all(|c| c.is_ascii_digit()) && head.len() > 1 => {
                numbers.push(tail.parse().unwrap_or(0));
                rest = head;
            }
            _ => break,
        }
    }
    match numbers.as_slice() {
        [line] => (rest, *line, 0),
        [col, line] => (rest, *line, *col),
        _ => (arg, 0, 0),
    }
}

/// `whisk <folder> [file[:line[:col]]…]` opens the folder, then the files, like `code .` does.
/// Relative paths are taken from `cwd`.
pub fn parse_args(args: impl IntoIterator<Item = String>, cwd: &std::path::Path) -> StartupArgs {
    let mut folder = None;
    let mut files = Vec::new();
    for arg in args {
        let (raw, line, col) = split_position(&arg);
        let path = cwd.join(raw);
        let Ok(full) = std::fs::canonicalize(&path) else { continue };
        // canonicalize() returns Windows long-path form (`\\?\F:\…`); editors and language servers want `F:\…`.
        let full = full.to_string_lossy().trim_start_matches(r"\\?\").to_string();
        if path.is_dir() && folder.is_none() {
            folder = Some(full);
        } else if path.is_file() {
            files.push(FileArg { path: full, line, col });
        }
    }
    StartupArgs { folder, files }
}

#[tauri::command]
pub fn startup_args() -> StartupArgs {
    let cwd = std::env::current_dir().unwrap_or_default();
    parse_args(std::env::args().skip(1), &cwd)
}

#[cfg(test)]
mod tests {
    use super::split_position;

    #[test]
    fn reads_line_and_column_after_a_path() {
        assert_eq!(split_position(r"F:\Game\Player.cs:42:7"), (r"F:\Game\Player.cs", 42, 7));
        assert_eq!(split_position(r"F:\Game\Player.cs:42"), (r"F:\Game\Player.cs", 42, 0));
        assert_eq!(split_position(r"F:\Game\Player.cs"), (r"F:\Game\Player.cs", 0, 0));
        assert_eq!(split_position(r"F:\Game"), (r"F:\Game", 0, 0));
        assert_eq!(split_position("src/main.rs:3"), ("src/main.rs", 3, 0));
    }
}

#[derive(Clone, serde::Serialize)]
struct InstallOutput {
    id: u32,
    line: String,
}

#[derive(Clone, serde::Serialize)]
struct InstallExit {
    id: u32,
    code: Option<i32>,
}

/// Process ids of commands started by `run_command`, so they can be stopped.
static RUNNING: std::sync::Mutex<Option<std::collections::HashMap<u32, u32>>> = std::sync::Mutex::new(None);

/// Streams a pipe line by line, keeping lines that aren't valid UTF-8 (some
/// tools print in the console's code page) rather than stopping at them.
fn stream_lines(pipe: impl std::io::Read, mut on_line: impl FnMut(String)) {
    use std::io::BufRead;
    let mut reader = std::io::BufReader::new(pipe);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let line = String::from_utf8_lossy(&buf);
                on_line(line.trim_end_matches(['\r', '\n']).to_string());
            }
        }
    }
}

/// Runs a command line (an install such as `npm install --global pyright`, a
/// project template such as `dotnet new console`, or a test run) through the
/// system shell in `cwd`, streaming its output as `install-output` events and
/// finishing with `install-exit`. Only ever called from something the user did.
#[tauri::command]
pub fn run_command(app: AppHandle, id: u32, command_line: String, cwd: Option<String>) -> Result<(), String> {
    use std::process::Stdio;
    use tauri::Emitter;

    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        // Verbatim: Rust's argument quoting escapes quotes as \", which cmd.exe doesn't understand.
        // With /s, cmd strips the outer quotes and runs the rest exactly as written.
        c.arg("/d").arg("/s").arg("/c").raw_arg(format!("\"{command_line}\"")).creation_flags(CREATE_NO_WINDOW);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("sh");
        // Its own process group, so stopping it stops everything it started too.
        c.arg("-c").arg(&command_line).process_group(0);
        c
    };
    if let Some(dir) = &cwd {
        cmd.current_dir(dir);
    }
    user_env(&mut cmd);
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Couldn't run {command_line}: {e}"))?;
    RUNNING.lock().unwrap().get_or_insert_with(Default::default).insert(id, child.id());

    let stdout = child.stdout.take().ok_or("no stdout")?;
    let stderr = child.stderr.take().ok_or("no stderr")?;
    let err_app = app.clone();
    let err_thread = std::thread::spawn(move || {
        stream_lines(stderr, |line| {
            let _ = err_app.emit("install-output", InstallOutput { id, line });
        });
    });
    std::thread::spawn(move || {
        stream_lines(stdout, |line| {
            let _ = app.emit("install-output", InstallOutput { id, line });
        });
        let _ = err_thread.join();
        let code = child.wait().ok().and_then(|s| s.code());
        if let Some(map) = RUNNING.lock().unwrap().as_mut() {
            map.remove(&id);
        }
        let _ = app.emit("install-exit", InstallExit { id, code });
    });
    Ok(())
}

/// Stops a command started by `run_command`, with everything it started.
#[tauri::command]
pub fn kill_command(id: u32) -> Result<(), String> {
    let pid = RUNNING.lock().unwrap().as_ref().and_then(|m| m.get(&id).copied());
    let Some(pid) = pid else { return Ok(()) };
    #[cfg(windows)]
    {
        Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    {
        Command::new("kill").args(["-TERM", "--", &format!("-{pid}")]).output().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn copy_text(app: AppHandle, text: String) -> Result<(), String> {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    app.clipboard().write_text(text).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn paste_text(app: AppHandle) -> Result<String, String> {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    app.clipboard().read_text().map_err(|e| e.to_string())
}

const MAX_LOG_BYTES: u64 = 1_000_000;

/// Appends a line to `~/.whisk/logs/whisk.log`, starting afresh (keeping the
/// previous file as `whisk.old.log`) once it passes 1 MB.
#[tauri::command]
pub fn append_log(app: AppHandle, line: String) -> Result<(), String> {
    use std::io::Write;
    let dir = app.path().home_dir().map_err(|e| e.to_string())?.join(".whisk").join("logs");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("whisk.log");
    if std::fs::metadata(&path).map(|m| m.len() > MAX_LOG_BYTES).unwrap_or(false) {
        let _ = std::fs::rename(&path, dir.join("whisk.old.log"));
    }
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&path).map_err(|e| e.to_string())?;
    writeln!(file, "{line}").map_err(|e| e.to_string())
}
