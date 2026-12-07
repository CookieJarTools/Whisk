//! Lets Claude Code use Whisk as its IDE, the way it uses VS Code and JetBrains IDEs.
//!
//! Claude Code finds IDEs through lock files in `~/.claude/ide/<port>.lock` and connects to
//! the WebSocket server on that port, sending the lock file's token in the
//! `x-claude-code-ide-authorization` header. It then speaks MCP: it calls the tools listed in
//! `tools()` (to show its edits as diffs, read problems and open files), and Whisk tells it
//! where the selection is with `selection_changed` notifications. This side runs the server
//! and passes each tool call to the interface, which answers it with `claude_code_reply`.

use std::collections::HashMap;
use std::io::{ErrorKind, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::http::{HeaderValue, StatusCode};
use tungstenite::{Message, WebSocket};

const IDE_NAME: &str = "Whisk";
const AUTH_HEADER: &str = "x-claude-code-ide-authorization";
/// MCP versions this server speaks; it answers a newer client with the newest of them.
const PROTOCOL_VERSIONS: [&str; 4] = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a connection waits for a message before sending any replies that are ready.
const POLL: Duration = Duration::from_millis(20);
/// Claude Code listens for the selection a moment after it says it's connected; sooner is lost.
const SELECTION_DELAY: Duration = Duration::from_millis(500);

/// The running server's port, for the terminals' environment; 0 when there isn't one.
static PORT: AtomicU16 = AtomicU16::new(0);

/// What a terminal's programs need to find Whisk: Claude Code connects by itself to the
/// IDE whose lock file `CLAUDE_CODE_SSE_PORT` names. Older versions also wanted the other.
pub fn terminal_env() -> Vec<(&'static str, String)> {
    match PORT.load(Ordering::Relaxed) {
        0 => vec![],
        port => vec![("CLAUDE_CODE_SSE_PORT", port.to_string()), ("ENABLE_IDE_INTEGRATION", "true".into())],
    }
}

/// What the server tells the interface.
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum IdeEvent {
    /// A tool call, to answer with `Server::reply`.
    Call { call: u64, tool: String, args: Value },
    /// A call that no longer wants an answer: Claude Code cancelled it or went away.
    Cancel { call: u64 },
    /// How many Claude Code sessions are connected.
    Clients { count: usize },
}

struct Client {
    outbox: Sender<String>,
    /// Set once it has finished MCP's initialize exchange.
    ready: bool,
}

struct Shared {
    token: String,
    clients: Mutex<HashMap<u64, Client>>,
    /// Calls the interface hasn't answered yet: call → (client, JSON-RPC id).
    calls: Mutex<HashMap<u64, (u64, Value)>>,
    next_id: AtomicU64,
    /// The last `selection_changed`, for sessions that connect later.
    selection: Mutex<Option<Value>>,
    stopping: AtomicBool,
    on_event: Box<dyn Fn(IdeEvent) + Send + Sync>,
}

impl Shared {
    fn emit(&self, event: IdeEvent) {
        (self.on_event)(event)
    }

    fn emit_clients(&self) {
        let count = self.clients.lock().unwrap().values().filter(|c| c.ready).count();
        self.emit(IdeEvent::Clients { count });
    }
}

pub struct Server {
    port: u16,
    lock_file: PathBuf,
    shared: Arc<Shared>,
}

impl Server {
    /// Listens on 127.0.0.1 (on `port` if it's free, otherwise any port) and writes the lock file in `lock_dir`.
    pub fn start(
        lock_dir: &Path,
        folders: &[String],
        port: u16,
        on_event: impl Fn(IdeEvent) + Send + Sync + 'static,
    ) -> Result<Server, String> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port))
            .or_else(|_| TcpListener::bind((Ipv4Addr::LOCALHOST, 0)))
            .map_err(|e| format!("Couldn't listen for Claude Code: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let shared = Arc::new(Shared {
            token: new_token()?,
            clients: Mutex::default(),
            calls: Mutex::default(),
            next_id: AtomicU64::new(1),
            selection: Mutex::default(),
            stopping: AtomicBool::new(false),
            on_event: Box::new(on_event),
        });
        let server = Server { port, lock_file: lock_dir.join(format!("{port}.lock")), shared: shared.clone() };
        server.set_folders(folders)?;
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                if shared.stopping.load(Ordering::Relaxed) {
                    break;
                }
                if let Ok(stream) = stream {
                    let shared = shared.clone();
                    std::thread::spawn(move || serve(stream, shared));
                }
            }
        });
        Ok(server)
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Writes the lock file, with the folders Claude Code matches its working folder against.
    pub fn set_folders(&self, folders: &[String]) -> Result<(), String> {
        let lock = json!({
            "pid": std::process::id(),
            "workspaceFolders": folders,
            "ideName": IDE_NAME,
            "transport": "ws",
            "runningInWindows": cfg!(windows),
            "authToken": self.shared.token,
        });
        write_private(&self.lock_file, &lock.to_string())
            .map_err(|e| format!("Couldn't write {}: {e}", self.lock_file.display()))
    }

    /// Answers a tool call with an MCP tool result (`{ content: [...] }`).
    pub fn reply(&self, call: u64, result: Value) {
        let Some((client, id)) = self.shared.calls.lock().unwrap().remove(&call) else { return };
        let message = json!({ "jsonrpc": "2.0", "id": id, "result": result });
        if let Some(c) = self.shared.clients.lock().unwrap().get(&client) {
            let _ = c.outbox.send(message.to_string());
        }
    }

    /// Sends a notification to every connected session.
    pub fn notify(&self, method: &str, params: Value) {
        let message = json!({ "jsonrpc": "2.0", "method": method, "params": params }).to_string();
        if method == "selection_changed" {
            *self.shared.selection.lock().unwrap() = Some(params);
        }
        for client in self.shared.clients.lock().unwrap().values().filter(|c| c.ready) {
            let _ = client.outbox.send(message.clone());
        }
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.lock_file);
        self.shared.stopping.store(true, Ordering::Relaxed);
        // Wakes the accept loop so it sees it should stop.
        let _ = TcpStream::connect((Ipv4Addr::LOCALHOST, self.port));
        // Dropping each outbox closes its connection.
        self.shared.clients.lock().unwrap().clear();
        self.shared.calls.lock().unwrap().clear();
    }
}

/// 128 random bits, formatted like the UUIDs VS Code uses.
fn new_token() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("Couldn't make a token for Claude Code: {e}"))?;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    Ok(format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]))
}

/// Writes a file only the user can read, replacing it whole so a reader never sees half of it.
fn write_private(path: &Path, contents: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(dir)?;
    }
    let temp = path.with_extension("lock.tmp");
    let _ = std::fs::remove_file(&temp);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&temp)?;
    file.write_all(contents.as_bytes())?;
    drop(file);
    std::fs::rename(&temp, path)
}

fn same_secret(given: &[u8], expected: &[u8]) -> bool {
    given.len() == expected.len() && given.iter().zip(expected).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

fn check_handshake(request: &Request, mut response: Response, token: &str) -> Result<Response, ErrorResponse> {
    let given = request.headers().get(AUTH_HEADER).map(|v| v.as_bytes()).unwrap_or_default();
    if !same_secret(given, token.as_bytes()) {
        let mut refusal = ErrorResponse::new(Some("Unauthorized".into()));
        *refusal.status_mut() = StatusCode::UNAUTHORIZED;
        return Err(refusal);
    }
    let wants_mcp = request
        .headers()
        .get_all("sec-websocket-protocol")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .any(|v| v.split(',').any(|p| p.trim() == "mcp"));
    if wants_mcp {
        response.headers_mut().insert("sec-websocket-protocol", HeaderValue::from_static("mcp"));
    }
    Ok(response)
}

fn serve(stream: TcpStream, shared: Arc<Shared>) {
    let _ = stream.set_read_timeout(Some(HANDSHAKE_TIMEOUT));
    let _ = stream.set_nodelay(true);
    let token = shared.token.clone();
    let Ok(ws) = tungstenite::accept_hdr(stream, |req: &Request, res: Response| check_handshake(req, res, &token))
    else {
        return;
    };
    let _ = ws.get_ref().set_read_timeout(Some(POLL));
    let id = shared.next_id.fetch_add(1, Ordering::Relaxed);
    let (outbox, inbox) = mpsc::channel();
    shared.clients.lock().unwrap().insert(id, Client { outbox, ready: false });
    let mut connection = Connection { id, ws, inbox, shared, selection_at: None };
    connection.run();
    connection.closed();
}

struct Connection {
    id: u64,
    ws: WebSocket<TcpStream>,
    inbox: Receiver<String>,
    shared: Arc<Shared>,
    selection_at: Option<Instant>,
}

impl Connection {
    fn run(&mut self) {
        loop {
            loop {
                match self.inbox.try_recv() {
                    Ok(text) => {
                        if self.ws.send(Message::text(text)).is_err() {
                            return;
                        }
                    }
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => {
                        let _ = self.ws.close(None);
                        let _ = self.ws.flush();
                        return;
                    }
                }
            }
            if self.selection_at.is_some_and(|at| Instant::now() >= at) {
                self.selection_at = None;
                let selection = self.shared.selection.lock().unwrap().clone();
                if let Some(params) = selection {
                    self.send(json!({ "jsonrpc": "2.0", "method": "selection_changed", "params": params }));
                }
            }
            match self.ws.read() {
                Ok(Message::Text(text)) => self.handle(text.as_str()),
                Ok(_) => {}
                Err(tungstenite::Error::Io(e)) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
                Err(_) => return,
            }
        }
    }

    fn closed(&self) {
        let was_ready = self.shared.clients.lock().unwrap().remove(&self.id).is_some_and(|c| c.ready);
        let mut dropped = Vec::new();
        self.shared.calls.lock().unwrap().retain(|call, (client, _)| {
            let mine = *client == self.id;
            if mine {
                dropped.push(*call);
            }
            !mine
        });
        for call in dropped {
            self.shared.emit(IdeEvent::Cancel { call });
        }
        if was_ready && !self.shared.stopping.load(Ordering::Relaxed) {
            self.shared.emit_clients();
        }
    }

    fn send(&mut self, message: Value) {
        let _ = self.ws.send(Message::text(message.to_string()));
    }

    fn handle(&mut self, text: &str) {
        let Ok(message) = serde_json::from_str::<Value>(text) else {
            return self.send(error(Value::Null, -32700, "Parse error"));
        };
        let method = message.get("method").and_then(Value::as_str);
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        match (method, message.get("id").cloned()) {
            (Some(method), Some(id)) => self.request(method, id, params),
            (Some(method), None) => self.notification(method, params),
            // An answer to a request; this side never sends any.
            _ => {}
        }
    }

    fn request(&mut self, method: &str, id: Value, params: Value) {
        match method {
            "initialize" => {
                let asked = params.get("protocolVersion").and_then(Value::as_str);
                let version = asked.filter(|v| PROTOCOL_VERSIONS.contains(v)).unwrap_or(PROTOCOL_VERSIONS[3]);
                self.send(result(
                    id,
                    json!({
                        "protocolVersion": version,
                        "capabilities": { "tools": { "listChanged": true } },
                        "serverInfo": { "name": "whisk", "version": env!("CARGO_PKG_VERSION") },
                    }),
                ))
            }
            "ping" => self.send(result(id, json!({}))),
            "tools/list" => self.send(result(id, json!({ "tools": tools() }))),
            "tools/call" => self.call(id, params),
            "prompts/list" => self.send(result(id, json!({ "prompts": [] }))),
            "resources/list" => self.send(result(id, json!({ "resources": [] }))),
            _ => self.send(error(id, -32601, &format!("Method not found: {method}"))),
        }
    }

    fn notification(&mut self, method: &str, params: Value) {
        match method {
            "notifications/initialized" => {
                if let Some(client) = self.shared.clients.lock().unwrap().get_mut(&self.id) {
                    client.ready = true;
                }
                self.shared.emit_clients();
            }
            "ide_connected" => self.selection_at = Some(Instant::now() + SELECTION_DELAY),
            "notifications/cancelled" => {
                let request = params.get("requestId").cloned().unwrap_or(Value::Null);
                let mut calls = self.shared.calls.lock().unwrap();
                let found =
                    calls.iter().find(|(_, (client, id))| *client == self.id && *id == request).map(|(c, _)| *c);
                if let Some(call) = found {
                    calls.remove(&call);
                    drop(calls);
                    self.shared.emit(IdeEvent::Cancel { call });
                }
            }
            _ => {}
        }
    }

    fn call(&mut self, id: Value, params: Value) {
        let tool = params.get("name").and_then(Value::as_str).unwrap_or_default().to_string();
        if !tools().as_array().unwrap().iter().any(|t| t["name"] == tool.as_str()) {
            return self.send(error(id, -32602, &format!("Unknown tool: {tool}")));
        }
        let args = params.get("arguments").cloned().filter(Value::is_object).unwrap_or_else(|| json!({}));
        let call = self.shared.next_id.fetch_add(1, Ordering::Relaxed);
        self.shared.calls.lock().unwrap().insert(call, (self.id, id));
        self.shared.emit(IdeEvent::Call { call, tool, args });
    }
}

fn result(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn error(id: Value, code: i32, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": properties,
            "required": required,
            "additionalProperties": false,
        },
    })
}

/// The tools Claude Code calls, named and shaped as in its VS Code extension.
fn tools() -> Value {
    let path = |description: &str| json!({ "type": "string", "description": description });
    let flag = |text: &str, default: bool| json!({ "type": "boolean", "description": text, "default": default });
    json!([
        tool(
            "openFile",
            "Opens a file in Whisk, and selects text in it if startText is given",
            json!({
                "filePath": path("Path of the file to open"),
                "preview": flag("Open it as a preview tab", false),
                "startText": { "type": "string", "description": "Text where the selection starts" },
                "endText": { "type": "string", "description": "Text where the selection ends" },
                "selectToEndOfLine": flag("Extend the selection to the end of its last line", false),
                "makeFrontmost": flag("Bring the file to the front", true),
            }),
            &["filePath"],
        ),
        tool(
            "openDiff",
            "Shows proposed new contents for a file beside its current contents, and waits for the user to accept or \
             reject them",
            json!({
                "old_file_path": path("Path of the file as it is now"),
                "new_file_path": path("Path of the file with the changes"),
                "new_file_contents": { "type": "string", "description": "The proposed contents" },
                "tab_name": { "type": "string", "description": "Name of the diff's tab" },
            }),
            &["old_file_path", "new_file_path", "new_file_contents", "tab_name"],
        ),
        tool("getCurrentSelection", "Gets the selection in the active editor", json!({}), &[]),
        tool("getLatestSelection", "Gets the most recent selection in any editor", json!({}), &[]),
        tool("getOpenEditors", "Lists the files open in Whisk", json!({}), &[]),
        tool("getWorkspaceFolders", "Lists the folders open in Whisk", json!({}), &[]),
        tool(
            "getDiagnostics",
            "Gets the problems (errors and warnings) Whisk shows for a file, or for every open file",
            json!({ "uri": path("file:// URI of a file; leave it out for every open file") }),
            &[],
        ),
        tool(
            "checkDocumentDirty",
            "Checks whether a file has unsaved changes in Whisk",
            json!({ "filePath": path("Path of the file") }),
            &["filePath"],
        ),
        tool(
            "saveDocument",
            "Saves a file's unsaved changes in Whisk",
            json!({ "filePath": path("Path of the file") }),
            &["filePath"],
        ),
        tool(
            "close_tab",
            "Closes the tab with this name",
            json!({ "tab_name": { "type": "string", "description": "Name of the tab" } }),
            &["tab_name"],
        ),
        tool("closeAllDiffTabs", "Closes every diff tab Claude Code opened", json!({}), &[]),
    ])
}

/// Whether Claude Code looks installed: no point listening, or making `~/.claude`, otherwise.
fn claude_code_installed(home: &Path) -> bool {
    home.join(".claude").is_dir() || crate::system::find_program("claude").is_some()
}

#[derive(Default)]
pub struct ClaudeCodeState {
    server: Mutex<Option<Server>>,
    /// Restarting on the same port keeps terminals opened earlier pointing at Whisk.
    last_port: AtomicU16,
}

impl ClaudeCodeState {
    pub fn shutdown(&self) {
        self.server.lock().unwrap().take();
        PORT.store(0, Ordering::Relaxed);
    }
}

/// Starts listening for Claude Code, or updates the folders of the server that already is.
/// Returns its port, or nothing when Claude Code isn't installed.
#[tauri::command]
pub fn claude_code_start(
    app: AppHandle,
    state: State<'_, ClaudeCodeState>,
    folders: Vec<String>,
) -> Result<Option<u16>, String> {
    let mut server = state.server.lock().unwrap();
    if let Some(running) = server.as_ref() {
        running.set_folders(&folders)?;
        return Ok(Some(running.port()));
    }
    let home = app.path().home_dir().map_err(|e| e.to_string())?;
    if !claude_code_installed(&home) {
        return Ok(None);
    }
    let emitter = app.clone();
    let lock_dir = home.join(".claude").join("ide");
    let started = Server::start(&lock_dir, &folders, state.last_port.load(Ordering::Relaxed), move |event| {
        let _ = emitter.emit("claude-code", event);
    })?;
    let port = started.port();
    state.last_port.store(port, Ordering::Relaxed);
    PORT.store(port, Ordering::Relaxed);
    *server = Some(started);
    Ok(Some(port))
}

#[tauri::command]
pub fn claude_code_stop(state: State<'_, ClaudeCodeState>) {
    state.shutdown();
}

#[tauri::command]
pub fn claude_code_reply(state: State<'_, ClaudeCodeState>, call: u64, result: Value) {
    if let Some(server) = state.server.lock().unwrap().as_ref() {
        server.reply(call, result);
    }
}

#[tauri::command]
pub fn claude_code_notify(state: State<'_, ClaudeCodeState>, method: String, params: Value) {
    if let Some(server) = state.server.lock().unwrap().as_ref() {
        server.notify(&method, params);
    }
}

#[cfg(test)]
mod tests {
    use super::{IdeEvent, Server, AUTH_HEADER};
    use serde_json::{json, Value};
    use std::net::TcpStream;
    use std::path::PathBuf;
    use std::sync::mpsc::{self, Receiver};
    use std::time::Duration;
    use tungstenite::client::IntoClientRequest;
    use tungstenite::{Message, WebSocket};

    const WAIT: Duration = Duration::from_secs(5);

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("whisk-claude-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn start(dir: &PathBuf) -> (Server, Receiver<IdeEvent>) {
        let (tx, rx) = mpsc::channel();
        let server = Server::start(dir, &["/work/game".into()], 0, move |e| drop(tx.send(e))).expect("server starts");
        (server, rx)
    }

    fn token(server: &Server) -> String {
        let lock: Value = serde_json::from_str(&std::fs::read_to_string(&server.lock_file).unwrap()).unwrap();
        lock["authToken"].as_str().unwrap().to_string()
    }

    fn connect(port: u16, token: Option<&str>) -> Result<WebSocket<TcpStream>, tungstenite::Error> {
        let stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.set_read_timeout(Some(WAIT)).unwrap();
        let mut request = format!("ws://127.0.0.1:{port}").into_client_request().unwrap();
        request.headers_mut().insert("sec-websocket-protocol", "mcp".parse().unwrap());
        if let Some(token) = token {
            request.headers_mut().insert(AUTH_HEADER, token.parse().unwrap());
        }
        match tungstenite::client(request, stream) {
            Ok((ws, response)) => {
                assert_eq!(response.headers().get("sec-websocket-protocol").unwrap(), "mcp");
                Ok(ws)
            }
            Err(tungstenite::HandshakeError::Failure(e)) => Err(e),
            Err(tungstenite::HandshakeError::Interrupted(_)) => panic!("handshake stalled"),
        }
    }

    fn send(ws: &mut WebSocket<TcpStream>, message: Value) {
        ws.send(Message::text(message.to_string())).unwrap();
    }

    fn receive(ws: &mut WebSocket<TcpStream>) -> Value {
        loop {
            if let Message::Text(text) = ws.read().expect("a message from the server") {
                return serde_json::from_str(text.as_str()).unwrap();
            }
        }
    }

    fn event(events: &Receiver<IdeEvent>) -> IdeEvent {
        events.recv_timeout(WAIT).expect("an event from the server")
    }

    /// The exchange Claude Code starts every connection with.
    fn initialize(ws: &mut WebSocket<TcpStream>, events: &Receiver<IdeEvent>) -> Value {
        let params =
            json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "claude-code" } });
        send(ws, json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize", "params": params }));
        let reply = receive(ws);
        send(ws, json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
        assert!(matches!(event(events), IdeEvent::Clients { count: 1 }));
        reply
    }

    #[test]
    fn writes_a_private_lock_file_and_removes_it_when_stopped() {
        let dir = scratch("lock");
        let (server, _events) = start(&dir);
        let path = dir.join(format!("{}.lock", server.port()));
        let lock: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(lock["pid"], std::process::id());
        assert_eq!(lock["workspaceFolders"], json!(["/work/game"]));
        assert_eq!(lock["ideName"], "Whisk");
        assert_eq!(lock["transport"], "ws");
        assert_eq!(lock["runningInWindows"], cfg!(windows));
        assert_eq!(lock["authToken"].as_str().unwrap().len(), 36);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }

        server.set_folders(&["/work/other".into()]).unwrap();
        let lock: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(lock["workspaceFolders"], json!(["/work/other"]));

        let port = server.port();
        drop(server);
        assert!(!path.exists());
        std::thread::sleep(Duration::from_millis(100));
        assert!(TcpStream::connect(("127.0.0.1", port)).is_err(), "still listening after it stopped");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn listens_only_on_localhost() {
        let dir = scratch("local");
        let (server, _events) = start(&dir);
        // The address this machine reaches the network from, if it has one.
        let outward = std::net::UdpSocket::bind("0.0.0.0:0")
            .and_then(|s| s.connect("192.0.2.1:9").and_then(|_| s.local_addr()))
            .map(|a| a.ip())
            .ok()
            .filter(|ip| !ip.is_loopback() && !ip.is_unspecified());
        if let Some(ip) = outward {
            assert!(TcpStream::connect((ip, server.port())).is_err(), "reachable on {ip}");
        }
        drop(server);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_connections_without_the_token() {
        let dir = scratch("auth");
        let (server, events) = start(&dir);
        for wrong in [None, Some("not-the-token")] {
            match connect(server.port(), wrong) {
                Err(tungstenite::Error::Http(response)) => assert_eq!(response.status(), 401),
                Err(e) => panic!("refused the wrong way: {e}"),
                Ok(_) => panic!("connected with {wrong:?}"),
            }
        }
        assert!(events.try_recv().is_err());
        drop(server);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn answers_the_handshake_and_lists_its_tools() {
        let dir = scratch("handshake");
        let (server, events) = start(&dir);
        let mut ws = connect(server.port(), Some(&token(&server))).expect("connects with the token");
        let reply = initialize(&mut ws, &events);
        assert_eq!(reply["id"], 0);
        assert_eq!(reply["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(reply["result"]["serverInfo"]["name"], "whisk");
        assert!(reply["result"]["capabilities"]["tools"].is_object());

        send(&mut ws, json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }));
        let tools = receive(&mut ws);
        let names: Vec<&str> =
            tools["result"]["tools"].as_array().unwrap().iter().map(|t| t["name"].as_str().unwrap()).collect();
        for name in ["openFile", "openDiff", "getDiagnostics", "getCurrentSelection", "close_tab", "closeAllDiffTabs"] {
            assert!(names.contains(&name), "{name} is missing from {names:?}");
        }
        assert_eq!(tools["result"]["tools"][1]["inputSchema"]["required"][3], "tab_name");

        send(&mut ws, json!({ "jsonrpc": "2.0", "id": 2, "method": "resources/subscribe" }));
        assert_eq!(receive(&mut ws)["error"]["code"], -32601);
        drop(server);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn passes_tool_calls_to_the_interface_and_their_answers_back() {
        let dir = scratch("call");
        let (server, events) = start(&dir);
        let mut ws = connect(server.port(), Some(&token(&server))).unwrap();
        initialize(&mut ws, &events);

        let path = "/work/game/a.cs";
        let args = json!({ "old_file_path": path, "new_file_path": path, "new_file_contents": "x", "tab_name": "t" });
        let call_diff = |id: u32| {
            let params = json!({ "name": "openDiff", "arguments": args });
            json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": params })
        };
        send(&mut ws, call_diff(7));
        let IdeEvent::Call { call, tool, args: given } = event(&events) else { panic!("expected a call") };
        assert_eq!(tool, "openDiff");
        assert_eq!(given, args);
        server.reply(
            call,
            json!({ "content": [{ "type": "text", "text": "FILE_SAVED" }, { "type": "text", "text": "x" }] }),
        );
        let reply = receive(&mut ws);
        assert_eq!(reply["id"], 7);
        assert_eq!(reply["result"]["content"][0]["text"], "FILE_SAVED");

        let unknown = json!({ "name": "rm_rf", "arguments": {} });
        send(&mut ws, json!({ "jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": unknown }));
        assert_eq!(receive(&mut ws)["error"]["code"], -32602);

        // Selections reach every session, and one that connects later gets the last one.
        let selection = json!({ "text": "", "filePath": path, "selection": { "isEmpty": true } });
        server.notify("selection_changed", selection.clone());
        let note = receive(&mut ws);
        assert_eq!((note["method"].as_str(), &note["params"]), (Some("selection_changed"), &selection));
        let mut late = connect(server.port(), Some(&token(&server))).unwrap();
        send(&mut late, json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {} }));
        assert_eq!(receive(&mut late)["result"]["protocolVersion"], "2025-11-25");
        send(&mut late, json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
        assert!(matches!(event(&events), IdeEvent::Clients { count: 2 }));
        send(&mut late, json!({ "jsonrpc": "2.0", "method": "ide_connected", "params": { "pid": 1 } }));
        assert_eq!(receive(&mut late)["params"], selection);
        drop(late);
        assert!(matches!(event(&events), IdeEvent::Clients { count: 1 }));

        // A diff still waiting when Claude Code goes away is cancelled.
        send(&mut ws, call_diff(9));
        let IdeEvent::Call { call, .. } = event(&events) else { panic!("expected a call") };
        drop(ws);
        let mut seen = vec![event(&events), event(&events)];
        seen.sort_by_key(|e| matches!(e, IdeEvent::Clients { .. }));
        assert!(matches!(seen[0], IdeEvent::Cancel { call: c } if c == call));
        assert!(matches!(seen[1], IdeEvent::Clients { count: 0 }));
        drop(server);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// For trying a real Claude Code against the server: listens for `WHISK_CLAUDE_SECONDS` (default 120)
    /// as an IDE with `WHISK_CLAUDE_FOLDER` open, accepts every diff, and prints what Claude Code does.
    /// Run `claude` in that folder with `CLAUDE_CODE_SSE_PORT` set to the port it prints.
    #[test]
    #[ignore]
    fn talks_to_a_real_claude_code() {
        let folder = std::env::var("WHISK_CLAUDE_FOLDER").expect("WHISK_CLAUDE_FOLDER");
        let seconds: u64 = std::env::var("WHISK_CLAUDE_SECONDS").ok().and_then(|s| s.parse().ok()).unwrap_or(120);
        let home = PathBuf::from(std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).unwrap());
        let (server, events) = (|| {
            let (tx, rx) = mpsc::channel();
            let lock_dir = home.join(".claude").join("ide");
            (Server::start(&lock_dir, &[folder.clone()], 0, move |e| drop(tx.send(e))).unwrap(), rx)
        })();
        println!("port {}", server.port());
        let file = format!("{folder}/main.rs");
        let text = |t: &str| json!({ "content": [{ "type": "text", "text": t }] });
        let deadline = std::time::Instant::now() + Duration::from_secs(seconds);
        while std::time::Instant::now() < deadline {
            let Ok(event) = events.recv_timeout(Duration::from_millis(200)) else { continue };
            println!("event {}", serde_json::to_string(&event).unwrap());
            let IdeEvent::Call { call, tool, args } = event else {
                let (start, end) = (json!({ "line": 0, "character": 0 }), json!({ "line": 0, "character": 12 }));
                let selection = json!({ "start": start, "end": end, "isEmpty": false });
                let url = format!("file://{file}");
                let code = "fn main() {}";
                let params = json!({ "text": code, "filePath": file, "fileUrl": url, "selection": selection });
                server.notify("selection_changed", params);
                continue;
            };
            let answer = match tool.as_str() {
                "openDiff" => json!({ "content": [
                    { "type": "text", "text": "FILE_SAVED" },
                    { "type": "text", "text": args["new_file_contents"] },
                ]}),
                "close_tab" => text("TAB_CLOSED"),
                "closeAllDiffTabs" => text("CLOSED_0_DIFF_TABS"),
                "getDiagnostics" => text("[]"),
                _ => text(&json!({ "success": true }).to_string()),
            };
            server.reply(call, answer);
        }
    }

    #[test]
    fn a_cancelled_call_is_dropped() {
        let dir = scratch("cancel");
        let (server, events) = start(&dir);
        let mut ws = connect(server.port(), Some(&token(&server))).unwrap();
        initialize(&mut ws, &events);
        let editors = json!({ "name": "getOpenEditors" });
        send(&mut ws, json!({ "jsonrpc": "2.0", "id": "a", "method": "tools/call", "params": editors }));
        let IdeEvent::Call { call, args, .. } = event(&events) else { panic!("expected a call") };
        assert_eq!(args, json!({}));
        send(&mut ws, json!({ "jsonrpc": "2.0", "method": "notifications/cancelled", "params": { "requestId": "a" } }));
        assert!(matches!(event(&events), IdeEvent::Cancel { call: c } if c == call));
        // A late answer goes nowhere; the next request is answered as usual.
        server.reply(call, json!({ "content": [] }));
        send(&mut ws, json!({ "jsonrpc": "2.0", "id": "b", "method": "ping" }));
        assert_eq!(receive(&mut ws)["id"], "b");
        drop(server);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
