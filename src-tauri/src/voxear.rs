//! Talks to a running Voxear editor or game over its link. The engine writes
//! `<project>/.voxear/Editor` (the editor) or `.voxear/Game` (a game from
//! `vox run`): JSON with the loopback address it listens on, a secret and its
//! process id. A connection sends the secret on its first line, then JSON-RPC
//! calls a line each, and gets an answer a line each, in order.
//!
//! The secret stays on this side; the frontend only names the file and the
//! call. Connections are kept and reused, one for each call in flight, so
//! watching a game a few times a second opens no new ones.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::State;

const CONNECT_WAIT: Duration = Duration::from_secs(2);
/// How long a call may take to be answered: a GPU capture waits for its frame to be written.
const CALL_WAIT: Duration = Duration::from_secs(20);

/// What the link's file says.
#[derive(Clone, Debug, Deserialize, PartialEq)]
struct About {
    address: SocketAddr,
    #[serde(default)]
    secret: String,
    pid: u32,
    kind: String,
    #[serde(default)]
    headless: bool,
    #[serde(default)]
    version: String,
}

/// What the frontend is told about a link: everything but the secret.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct LinkAbout {
    pid: u32,
    kind: String,
    headless: bool,
    version: String,
    /// Whether the process that wrote the file is still running.
    alive: bool,
}

/// Why a call wasn't answered: the engine's own error kind (`no_such_call`, `not_allowed`, `failed`…), or
/// `absent` when nothing has written the file, `gone` when what wrote it no longer answers.
#[derive(Debug, Serialize, PartialEq)]
pub struct LinkFailure {
    kind: String,
    message: String,
}

impl LinkFailure {
    fn new(kind: &str, message: impl Into<String>) -> Self {
        Self { kind: kind.into(), message: message.into() }
    }
}

struct Connection {
    about: About,
    reader: BufReader<TcpStream>,
    writer: TcpStream,
    next: u64,
}

impl Connection {
    fn open(about: About) -> Result<Self, LinkFailure> {
        let gone = |e: std::io::Error| LinkFailure::new("gone", format!("nothing answers at {}: {e}", about.address));
        let stream = TcpStream::connect_timeout(&about.address, CONNECT_WAIT).map_err(gone)?;
        stream.set_read_timeout(Some(CALL_WAIT)).map_err(gone)?;
        let _ = stream.set_nodelay(true);
        let mut writer = stream.try_clone().map_err(gone)?;
        writeln!(writer, "{}", about.secret).map_err(gone)?;
        Ok(Self { about, reader: BufReader::new(stream), writer, next: 1 })
    }

    /// One call and its answer. An `Err` means the connection broke and should be dropped.
    fn call(&mut self, method: &str, params: &Value) -> std::io::Result<Result<Value, LinkFailure>> {
        let id = self.next;
        self.next += 1;
        writeln!(self.writer, "{}", json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))?;
        let mut line = String::new();
        if self.reader.read_line(&mut line)? == 0 {
            return Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "the link closed"));
        }
        let reply: Value = serde_json::from_str(&line).map_err(std::io::Error::other)?;
        if let Some(error) = reply.get("error") {
            let kind = error.pointer("/data/kind").and_then(Value::as_str).unwrap_or("failed");
            let message = error.get("message").and_then(Value::as_str).unwrap_or("the call failed");
            return Ok(Err(LinkFailure::new(kind, message)));
        }
        Ok(Ok(reply.get("result").cloned().unwrap_or(Value::Null)))
    }
}

#[derive(Default)]
pub struct VoxearState {
    /// Connections not in use, by the link file they were opened from.
    idle: Mutex<HashMap<PathBuf, Vec<Connection>>>,
}

fn read_about(file: &Path) -> Option<About> {
    serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()
}

fn process_alive(about: &About) -> bool {
    if cfg!(target_os = "linux") {
        return Path::new(&format!("/proc/{}", about.pid)).exists();
    }
    TcpStream::connect_timeout(&about.address, Duration::from_millis(300)).is_ok()
}

/// What a link file says, and whether what wrote it still runs; nothing when there is no file.
pub fn about_link(file: &Path) -> Option<LinkAbout> {
    let about = read_about(file)?;
    Some(LinkAbout {
        pid: about.pid,
        alive: process_alive(&about),
        kind: about.kind,
        headless: about.headless,
        version: about.version,
    })
}

/// Makes `call` on the link `file` describes, reusing a connection when one is free.
pub fn call_link(state: &VoxearState, file: &Path, call: &str, args: &Value) -> Result<Value, LinkFailure> {
    let Some(about) = read_about(file) else {
        state.idle.lock().unwrap().remove(file);
        return Err(LinkFailure::new("absent", format!("nothing is running here ({} is missing)", file.display())));
    };
    let reused = {
        let mut idle = state.idle.lock().unwrap();
        let free = idle.entry(file.to_path_buf()).or_default();
        // A connection to a program that has since closed, and been started again, is no use.
        free.retain(|c| c.about == about);
        free.pop()
    };
    let fresh = reused.is_none();
    let mut connection = match reused {
        Some(connection) => connection,
        None => Connection::open(about.clone())?,
    };
    let answer = match connection.call(call, args) {
        Ok(answer) => answer,
        // A kept connection may have been closed by the other side; try once more on a new one.
        Err(_) if !fresh => {
            connection = Connection::open(about)?;
            connection.call(call, args).map_err(|e| LinkFailure::new("gone", format!("the link broke: {e}")))?
        }
        Err(e) => return Err(LinkFailure::new("gone", format!("the link broke: {e}"))),
    };
    state.idle.lock().unwrap().entry(file.to_path_buf()).or_default().push(connection);
    answer
}

/// The engine a project runs with: its `vox`, the `VOXEAR_HOME` to start it with when it is an install, and how it
/// was found.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct EngineFound {
    vox: String,
    home: Option<String>,
    /// `chosen`, `environment`, `pinned`, `checkout`, `installed` or `path`.
    from: String,
    version: Option<String>,
}

const VOX: &str = if cfg!(windows) { "vox.exe" } else { "vox" };

/// The launcher's folder: `VOXUP_HOME`, or the platform's per-user data folder.
fn launcher_root() -> Option<PathBuf> {
    if let Some(root) = std::env::var_os("VOXUP_HOME").filter(|r| !r.is_empty()) {
        return Some(PathBuf::from(root));
    }
    if cfg!(windows) {
        return std::env::var_os("LOCALAPPDATA").map(|d| PathBuf::from(d).join("Voxear"));
    }
    let data = std::env::var_os("XDG_DATA_HOME")
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local").join("share")))?;
    Some(data.join("voxear"))
}

/// The engine version a project's `voxear.toml` is pinned to, if it is.
fn pinned_version(project: &str) -> Option<String> {
    // `engine = "…"` in the [project] table, up to the next table.
    let table = &project[project.find("[project]")? + "[project]".len()..];
    let table = table.split("\n[").next().unwrap_or(table);
    let pattern = regex::Regex::new(r#"(?m)^\s*engine\s*=\s*"([^"]+)""#).ok()?;
    pattern.captures(table).map(|c| c[1].trim().to_string())
}

/// Every install the launcher knows: its own in `engines/`, and those it was pointed at in `located.toml`.
fn installs(root: &Path) -> Vec<(String, PathBuf)> {
    let mut found = Vec::new();
    if let Ok(entries) = std::fs::read_dir(root.join("engines")) {
        for entry in entries.flatten() {
            found.push((entry.file_name().to_string_lossy().into_owned(), entry.path()));
        }
    }
    if let Ok(text) = std::fs::read_to_string(root.join("located.toml")) {
        let path = regex::Regex::new(r#"(?m)^\s*path\s*=\s*['"]([^'"]+)['"]"#).unwrap();
        let version = regex::Regex::new(r#"(?m)^\s*version\s*=\s*['"]([^'"]+)['"]"#).unwrap();
        for block in text.split("[[install]]").skip(1) {
            if let (Some(p), Some(v)) = (path.captures(block), version.captures(block)) {
                found.push((v[1].to_string(), PathBuf::from(p[1].replace("\\\\", "\\"))));
            }
        }
    }
    found.retain(|(_, home)| home.join("bin").join(VOX).is_file());
    found
}

/// Orders versions as numbers, part by part, a pre-release before its release.
fn version_key(version: &str) -> (Vec<u64>, bool) {
    let (core, pre) = version.split_once('-').map_or((version, false), |(core, _)| (core, true));
    (core.split('.').map(|n| n.parse().unwrap_or(0)).collect(), !pre)
}

fn newest(path: &[PathBuf]) -> Option<PathBuf> {
    path.iter().filter(|p| p.is_file()).max_by_key(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok()).cloned()
}

fn found(vox: &Path, home: Option<&Path>, from: &str, version: Option<String>) -> EngineFound {
    EngineFound {
        vox: vox.to_string_lossy().into_owned(),
        home: home.map(|h| h.to_string_lossy().into_owned()),
        from: from.into(),
        version,
    }
}

/// Finds the engine for the project at `root`, the first of: the one chosen in Whisk, `VOXEAR_HOME`, the install
/// the project is pinned to, the newest build of a Voxear checkout the project sits in, the newest install, and
/// `vox` on the PATH.
pub fn find_engine(root: &Path, chosen: Option<&Path>, launcher: Option<&Path>) -> Option<EngineFound> {
    if let Some(vox) = chosen.filter(|v| v.is_file()) {
        return Some(found(vox, None, "chosen", None));
    }
    if let Some(home) = std::env::var_os("VOXEAR_HOME").map(PathBuf::from) {
        let vox = home.join("bin").join(VOX);
        if vox.is_file() {
            return Some(found(&vox, Some(&home), "environment", None));
        }
    }
    let installs = launcher.map(installs).unwrap_or_default();
    let project = std::fs::read_to_string(root.join("voxear.toml")).unwrap_or_default();
    if let Some(pinned) = pinned_version(&project)
        && let Some((version, home)) = installs.iter().find(|(v, _)| *v == pinned)
    {
        return Some(found(&home.join("bin").join(VOX), Some(home), "pinned", Some(version.clone())));
    }
    for checkout in root.ancestors().skip(1) {
        if checkout.join("crates").join("voxear_cli").join("Cargo.toml").is_file() {
            let target = checkout.join("target");
            if let Some(vox) = newest(&[target.join("release").join(VOX), target.join("debug").join(VOX)]) {
                return Some(found(&vox, None, "checkout", None));
            }
        }
    }
    if let Some((version, home)) = installs.iter().max_by_key(|(v, _)| version_key(v)) {
        return Some(found(&home.join("bin").join(VOX), Some(home), "installed", Some(version.clone())));
    }
    crate::system::find_program("vox").map(|vox| found(&vox, None, "path", None))
}

#[tauri::command(async)]
pub fn voxear_engine(root: String, chosen: Option<String>) -> Option<EngineFound> {
    find_engine(Path::new(&root), chosen.as_deref().map(Path::new), launcher_root().as_deref())
}

#[tauri::command(async)]
pub fn voxear_call(
    state: State<'_, VoxearState>,
    file: String,
    call: String,
    args: Option<Value>,
) -> Result<Value, LinkFailure> {
    call_link(&state, Path::new(&file), &call, &args.unwrap_or_else(|| json!({})))
}

#[tauri::command]
pub fn voxear_link(file: String) -> Option<LinkAbout> {
    about_link(Path::new(&file))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("whisk-voxear-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A stand-in for the engine's link: answers each call with its method and how many connections it has taken.
    fn fake_link(file: &Path, secret: &str) -> Arc<AtomicUsize> {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let about = json!({ "address": listener.local_addr().unwrap(), "secret": secret, "pid": std::process::id(), "kind": "game", "version": "0.1.0" });
        std::fs::write(file, about.to_string()).unwrap();
        let connections = Arc::new(AtomicUsize::new(0));
        let counted = connections.clone();
        let secret = secret.to_string();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let n = counted.fetch_add(1, Ordering::SeqCst) + 1;
                let secret = secret.clone();
                std::thread::spawn(move || {
                    let mut reader = BufReader::new(stream.try_clone().unwrap());
                    let mut writer = stream;
                    let mut given = String::new();
                    reader.read_line(&mut given).unwrap();
                    if given.trim_end() != secret {
                        return;
                    }
                    for line in reader.lines() {
                        let call: Value = serde_json::from_str(&line.unwrap()).unwrap();
                        let reply = match call["method"].as_str().unwrap() {
                            "fail" => {
                                json!({ "jsonrpc": "2.0", "id": call["id"], "error": { "code": -32008, "message": "no RenderDoc", "data": { "kind": "not_allowed" } } })
                            }
                            method => {
                                json!({ "jsonrpc": "2.0", "id": call["id"], "result": { "method": method, "params": call["params"], "connection": n } })
                            }
                        };
                        writeln!(writer, "{reply}").unwrap();
                    }
                });
            }
        });
        connections
    }

    #[test]
    fn calls_go_over_one_kept_connection_and_errors_carry_the_engines_kind() {
        let dir = scratch("calls");
        let file = dir.join("Game");
        let state = VoxearState::default();
        let absent = call_link(&state, &file, "profiler.frames", &json!({})).unwrap_err();
        assert_eq!(absent.kind, "absent");
        assert!(about_link(&file).is_none());

        let connections = fake_link(&file, "s3cret");
        let about = about_link(&file).unwrap();
        assert_eq!((about.kind.as_str(), about.pid, about.alive), ("game", std::process::id(), true));
        for after in 0..3 {
            let answer = call_link(&state, &file, "profiler.frames", &json!({ "after": after })).unwrap();
            assert_eq!(answer["method"], "profiler.frames");
            assert_eq!(answer["params"]["after"], after);
        }
        assert_eq!(connections.load(Ordering::SeqCst), 1, "the connection is kept between calls");
        let refused = call_link(&state, &file, "fail", &json!({})).unwrap_err();
        assert_eq!(refused, LinkFailure::new("not_allowed", "no RenderDoc"));

        // The game closes and another starts: the old connection is dropped for one to the new game.
        let connections = fake_link(&file, "other");
        let answer = call_link(&state, &file, "console.read", &json!({})).unwrap();
        assert_eq!(answer["method"], "console.read");
        assert_eq!(connections.load(Ordering::SeqCst), 1);
        let _ = std::fs::remove_dir_all(dir);
    }

    fn executable(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
    }

    #[test]
    fn the_engine_is_the_pinned_install_then_the_checkouts_build_then_the_newest_install() {
        let dir = scratch("engines");
        let launcher = dir.join("launcher");
        for version in ["0.1.0", "0.10.0", "0.2.0"] {
            executable(&launcher.join("engines").join(version).join("bin").join(VOX));
        }
        let elsewhere = dir.join("elsewhere");
        executable(&elsewhere.join("bin").join(VOX));
        std::fs::write(
            launcher.join("located.toml"),
            format!("[[install]]\npath = {:?}\nversion = \"0.3.0\"\nchannel = \"stable\"\n", elsewhere),
        )
        .unwrap();

        let checkout = dir.join("Voxear");
        executable(&checkout.join("crates").join("voxear_cli").join("Cargo.toml"));
        let project = checkout.join("samples").join("Hello");
        std::fs::create_dir_all(&project).unwrap();
        let find = |root: &Path| find_engine(root, None, Some(&launcher)).map(|e| (e.from, e.version));

        // In a checkout with no build yet, the newest install.
        assert_eq!(find(&project), Some(("installed".into(), Some("0.10.0".into()))));
        executable(&checkout.join("target").join("release").join(VOX));
        assert_eq!(find(&project), Some(("checkout".into(), None)), "a checkout's own build comes before installs");
        std::fs::write(
            project.join("voxear.toml"),
            "[project]\nname = \"Hello\"\nengine = \"0.3.0\"\n\n[world]\nengine = \"no\"\n",
        )
        .unwrap();
        let pinned = find_engine(&project, None, Some(&launcher)).unwrap();
        assert_eq!(
            (pinned.from.as_str(), pinned.home.as_deref()),
            ("pinned", Some(elsewhere.to_string_lossy().as_ref())),
            "a located install is found by its version"
        );

        let chosen = dir.join("mine").join(VOX);
        executable(&chosen);
        assert_eq!(find_engine(&project, Some(&chosen), Some(&launcher)).unwrap().from, "chosen");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Against a real game: start `vox run` on a project, then
    /// `WHISK_VOXEAR_PROJECT=<project> cargo test --lib voxear -- --ignored --nocapture`.
    #[test]
    #[ignore = "needs a game from vox run"]
    fn a_running_game_gives_its_frames_log_and_console() {
        let project =
            PathBuf::from(std::env::var("WHISK_VOXEAR_PROJECT").expect("WHISK_VOXEAR_PROJECT names the project"));
        let file = project.join(".voxear").join("Game");
        let about = about_link(&file).expect("a game is running on the project");
        assert!(about.alive);
        println!("game: process {} on Voxear {}", about.pid, about.version);
        let state = VoxearState::default();
        let mut next = call_link(&state, &file, "profiler.frames", &json!({})).unwrap()["next"].as_u64().unwrap();
        let mut frames = Vec::new();
        let started = std::time::Instant::now();
        while frames.len() < 60 && started.elapsed() < Duration::from_secs(20) {
            std::thread::sleep(Duration::from_millis(250));
            let read = call_link(&state, &file, "profiler.frames", &json!({ "after": next })).unwrap();
            next = read["next"].as_u64().unwrap();
            frames.extend(read["frames"].as_array().unwrap().iter().cloned());
        }
        assert!(frames.len() >= 60, "only {} frames came", frames.len());
        let last = frames.last().unwrap();
        let top: Vec<String> = last["samples"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["depth"] == 0)
            .map(|s| format!("{} {}ms", s["name"], s["ms"]))
            .collect();
        println!(
            "{} frames; the last: cpu {} ms, gpu {} ms; {}",
            frames.len(),
            last["cpu_ms"],
            last["gpu_ms"],
            top.join(", ")
        );
        let passes: Vec<String> =
            last["gpu"].as_array().unwrap().iter().take(8).map(|p| format!("{} {}", p["pass"], p["ms"])).collect();
        println!("passes: {}", passes.join(", "));
        assert!(!last["gpu"].as_array().unwrap().is_empty());
        let log = call_link(&state, &file, "console.read", &json!({ "limit": 5 })).unwrap();
        for line in log["lines"].as_array().unwrap() {
            println!("log: {} {}", line["level"], line["message"]);
        }
        let said = call_link(&state, &file, "game.console", &json!({ "line": "help" })).unwrap();
        println!("help: {} lines", said["lines"].as_array().unwrap().len());
        match call_link(&state, &file, "gpu.capture", &json!({})) {
            Ok(done) => println!("captured {}", done["path"]),
            Err(refused) => println!("capture refused: {} ({})", refused.message, refused.kind),
        }
    }

    #[test]
    fn a_file_left_by_a_program_that_closed_is_gone_not_absent() {
        let dir = scratch("stale");
        let file = dir.join("Editor");
        let unused = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = unused.local_addr().unwrap();
        drop(unused);
        std::fs::write(&file, json!({ "address": address, "secret": "x", "pid": 1, "kind": "editor" }).to_string())
            .unwrap();
        let state = VoxearState::default();
        assert_eq!(call_link(&state, &file, "editor.state", &json!({})).unwrap_err().kind, "gone");
        let _ = std::fs::remove_dir_all(dir);
    }
}
