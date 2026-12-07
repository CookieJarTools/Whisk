//! Asset usages, as in Rider's Unity support: where a project's scenes, prefabs and other assets
//! use its C# scripts, and the values they give the scripts' serialized fields. Unity's assets
//! refer to a script by the guid in its `.meta` (`m_Script: {fileID: 11500000, guid: …}`), and
//! Voxear's by the type's full name (`behaviours = ["Game.Spinner"]`).
//!
//! The index is built the first time it's asked for, on a worker thread with the files read in
//! parallel, then kept. Each later question first brings it up to date from the files' sizes and
//! times (at most once a second), so only what changed is read again.

mod scripts;
mod unity;
mod voxear;

use std::collections::{HashMap, HashSet};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Instant, SystemTime};

use serde::{Deserialize, Serialize};

use crate::walk::walk_files_except;
use scripts::ClassDecl;

const MAX_FILES: usize = 400_000;
const REFRESH_AFTER_MS: u128 = 1000;
/// Enough to list; a script used more than this is shown as used this much.
const MAX_USAGES: usize = 5000;
const MAX_DEPTH: usize = 32;

/// Classes these derive from are attached to objects or saved as assets.
const UNITY_BASES: &[&str] = &[
    "MonoBehaviour",
    "ScriptableObject",
    "StateMachineBehaviour",
    "NetworkBehaviour",
    "UIBehaviour",
    "Selectable",
    "Graphic",
    "MaskableGraphic",
    "BaseMeshEffect",
    "PlayableAsset",
    "TrackAsset",
    "ScriptableRendererFeature",
    "VolumeComponent",
];
const VOXEAR_BASES: &[&str] = &["Behaviour", "Definition", "IComponent"];

#[derive(Serialize, Clone)]
pub struct Field {
    pub name: String,
    pub value: String,
    pub line: usize,
}

/// A script on an object, or a prefab instance changing one's fields (`instance`).
pub struct Use {
    pub script: String,
    pub line: usize,
    pub object: String,
    pub fields: Vec<Field>,
    pub instance: bool,
}

/// Stands in an object path for an object inside a prefab, named once every file has been read:
/// the prefab by guid or path, and the object's path of ids inside it (empty for its root).
pub fn prefab_mark(prefab: &str, inner: &str) -> String {
    format!("\u{1}{prefab}|{inner}\u{1}")
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Engine {
    Unity,
    Voxear,
}

#[derive(Clone, Copy, PartialEq)]
struct Stamp(u64, Option<SystemTime>);

fn stamp(path: &Path) -> Option<Stamp> {
    let meta = std::fs::metadata(path).ok()?;
    Some(Stamp(meta.len(), meta.modified().ok()))
}

enum Parsed {
    Unity(unity::UnityFile),
    Voxear(voxear::VoxearFile),
    Binary,
    Unreadable,
}

struct Asset {
    stamp: Stamp,
    parsed: Parsed,
}

#[derive(Clone, Copy, PartialEq)]
enum Job {
    Asset,
    Script,
    Meta,
}

enum Output {
    Asset(Parsed),
    Script(Vec<ClassDecl>),
    Meta(Option<String>),
}

struct Index {
    root: PathBuf,
    engine: Engine,
    assets: HashMap<PathBuf, Asset>,
    scripts: HashMap<PathBuf, (Stamp, Vec<ClassDecl>)>,
    /// `.meta` files by path, with their guid.
    metas: HashMap<PathBuf, (Stamp, Option<String>)>,
    /// Asset paths by guid.
    guids: HashMap<String, PathBuf>,
    serialization: &'static str,
    checked: Option<Instant>,
    scan_ms: u64,
}

#[derive(Default)]
pub struct AssetUsagesState(Arc<Mutex<Option<Index>>>);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsagesQuery {
    /// The Unity or Voxear project's folder.
    root: String,
    /// `unity` or `voxear`.
    engine: String,
    /// The C# file the types are declared in.
    path: String,
    types: Vec<TypeQuery>,
    /// Look for changed files first, even if the index looked a moment ago.
    #[serde(default)]
    refresh: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeQuery {
    name: String,
    full_name: String,
    /// As the editor has them now, which may be ahead of the file.
    #[serde(default)]
    bases: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsagesAnswer {
    types: Vec<TypeUsages>,
    /// Scenes, prefabs and assets read.
    files: usize,
    /// Unity scenes and prefabs skipped for being binary.
    binary: usize,
    /// Unity's Asset Serialization mode: `text`, `mixed` or `binary`.
    serialization: &'static str,
    /// How long the last full or partial read took.
    scan_ms: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeUsages {
    name: String,
    /// It derives from a script base class, or is used, so "not used" is worth saying.
    script: bool,
    usages: Vec<AssetUsage>,
    events: Vec<EventUsage>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetUsage {
    path: String,
    line: usize,
    /// `scene`, `prefab` or `asset`.
    kind: &'static str,
    object: String,
    /// `component` for the type itself on an object, `instance` for a prefab instance changing its
    /// fields, `derived` for a class deriving from it, named in `script`.
    how: &'static str,
    script: String,
    fields: Vec<Field>,
    bytes: u64,
}

/// A UnityEvent calling a method of the type.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EventUsage {
    method: String,
    path: String,
    line: usize,
    kind: &'static str,
    object: String,
    bytes: u64,
}

#[tauri::command]
pub async fn asset_usages(
    state: tauri::State<'_, AssetUsagesState>,
    query: UsagesQuery,
) -> Result<UsagesAnswer, String> {
    let shared = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || answer(&shared, query))
        .await
        .map_err(|e| e.to_string())?
}

fn answer(shared: &Mutex<Option<Index>>, query: UsagesQuery) -> Result<UsagesAnswer, String> {
    let engine = match query.engine.as_str() {
        "unity" => Engine::Unity,
        "voxear" => Engine::Voxear,
        other => return Err(format!("Whisk doesn’t know {other} projects’ assets.")),
    };
    let root = PathBuf::from(&query.root);
    let mut guard = shared.lock().unwrap_or_else(PoisonError::into_inner);
    if !guard.as_ref().is_some_and(|i| i.root == root && i.engine == engine) {
        *guard = Some(Index::new(root, engine));
    }
    let index = guard.as_mut().expect("just made");
    if query.refresh
        || index
            .checked
            .is_none_or(|t| t.elapsed().as_millis() >= REFRESH_AFTER_MS)
    {
        index.refresh();
    }
    Ok(index.answer(Path::new(&query.path), &query.types))
}

fn extension(path: &Path) -> String {
    path.extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

fn stem(path: &Path) -> String {
    path.file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default()
}

fn kind_of(path: &Path) -> &'static str {
    match extension(path).as_str() {
        "unity" | "scene" | "dimension" => "scene",
        "prefab" => "prefab",
        _ => "asset",
    }
}

/// The guid in a `.meta`: `guid: …` in Unity's, `guid = "…"` in Voxear's.
fn meta_guid(text: &str) -> Option<String> {
    let at = text.find("guid")?;
    let rest = text[at + 4..].trim_start_matches([' ', ':', '=', '"']);
    let guid: String = rest.chars().take_while(char::is_ascii_hexdigit).collect();
    (guid.len() == 32).then_some(guid)
}

fn read_meta(path: &Path) -> Option<String> {
    let mut head = [0u8; 512];
    let mut file = std::fs::File::open(path).ok()?;
    let read = file.read(&mut head).ok()?;
    meta_guid(&String::from_utf8_lossy(&head[..read]))
}

fn parse_asset(engine: Engine, path: &Path) -> Parsed {
    match engine {
        Engine::Unity => {
            let Ok(file) = std::fs::File::open(path) else {
                return Parsed::Unreadable;
            };
            match unity::parse(BufReader::with_capacity(1 << 16, file)) {
                Ok(Some(file)) => Parsed::Unity(file),
                Ok(None) => Parsed::Binary,
                Err(_) => Parsed::Unreadable,
            }
        }
        Engine::Voxear => {
            let Ok(text) = std::fs::read_to_string(path) else {
                return Parsed::Unreadable;
            };
            voxear::parse(&text, &stem(path)).map_or(Parsed::Unreadable, Parsed::Voxear)
        }
    }
}

fn run_job(engine: Engine, job: Job, path: &Path) -> Output {
    match job {
        Job::Asset => Output::Asset(parse_asset(engine, path)),
        Job::Script => Output::Script(
            std::fs::read_to_string(path)
                .map(|t| scripts::scan(&t))
                .unwrap_or_default(),
        ),
        Job::Meta => Output::Meta(read_meta(path)),
    }
}

/// Runs the jobs on as many threads as there are cores, up to eight.
fn run_jobs(engine: Engine, jobs: &[(PathBuf, Stamp, Job)]) -> Vec<Output> {
    let threads = std::thread::available_parallelism()
        .map_or(1, |n| n.get())
        .clamp(1, 8)
        .min(jobs.len().max(1));
    let next = AtomicUsize::new(0);
    let mut results: Vec<(usize, Output)> = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..threads)
            .map(|_| {
                scope.spawn(|| {
                    let mut done = Vec::new();
                    loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        let Some((path, _, job)) = jobs.get(i) else { break };
                        done.push((i, run_job(engine, *job, path)));
                    }
                    done
                })
            })
            .collect();
        workers.into_iter().flat_map(|w| w.join().unwrap_or_default()).collect()
    });
    results.sort_by_key(|(i, _)| *i);
    results.into_iter().map(|(_, output)| output).collect()
}

/// Unity's hidden folders end in `~`; dot folders are tools' own on both.
fn skip_dir(name: &str) -> bool {
    name.starts_with('.') || name.ends_with('~')
}

impl Index {
    fn new(root: PathBuf, engine: Engine) -> Self {
        Self {
            root,
            engine,
            assets: HashMap::new(),
            scripts: HashMap::new(),
            metas: HashMap::new(),
            guids: HashMap::new(),
            serialization: "text",
            checked: None,
            scan_ms: 0,
        }
    }

    fn job_for(&self, path: &Path) -> Option<Job> {
        let ext = extension(path);
        let asset = match self.engine {
            Engine::Unity => matches!(ext.as_str(), "unity" | "prefab" | "asset" | "controller"),
            Engine::Voxear => matches!(ext.as_str(), "scene" | "prefab" | "asset" | "dimension"),
        };
        match ext.as_str() {
            _ if asset => Some(Job::Asset),
            "cs" => Some(Job::Script),
            "meta" => Some(Job::Meta),
            _ => None,
        }
    }

    fn cached(&self, path: &Path, job: Job) -> Option<Stamp> {
        match job {
            Job::Asset => self.assets.get(path).map(|a| a.stamp),
            Job::Script => self.scripts.get(path).map(|s| s.0),
            Job::Meta => self.metas.get(path).map(|m| m.0),
        }
    }

    /// Reads what changed since last time, and forgets what's gone.
    fn refresh(&mut self) {
        let started = Instant::now();
        let folders = match self.engine {
            Engine::Unity => vec![self.root.join("Assets"), self.root.join("Packages")],
            Engine::Voxear => vec![self.root.clone()],
        };
        let mut seen = HashSet::new();
        let mut jobs = Vec::new();
        for folder in folders {
            walk_files_except(&folder, MAX_FILES, skip_dir, |path| {
                let Some(job) = self.job_for(path) else { return };
                let Some(stamp) = stamp(path) else { return };
                seen.insert(path.to_path_buf());
                if self.cached(path, job) != Some(stamp) {
                    jobs.push((path.to_path_buf(), stamp, job));
                }
            });
        }
        let gone = |path: &PathBuf| seen.contains(path);
        let metas_before = self.metas.len();
        self.assets.retain(|p, _| gone(p));
        self.scripts.retain(|p, _| gone(p));
        self.metas.retain(|p, _| gone(p));
        let metas_changed = metas_before != self.metas.len() || jobs.iter().any(|(_, _, job)| *job == Job::Meta);
        let outputs = run_jobs(self.engine, &jobs);
        for ((path, stamp, _), output) in jobs.into_iter().zip(outputs) {
            match output {
                Output::Asset(parsed) => {
                    self.assets.insert(path, Asset { stamp, parsed });
                }
                Output::Script(classes) => {
                    self.scripts.insert(path, (stamp, classes));
                }
                Output::Meta(guid) => {
                    self.metas.insert(path, (stamp, guid));
                }
            }
        }
        if metas_changed {
            self.guids = self
                .metas
                .iter()
                .filter_map(|(meta, (_, guid))| Some((guid.clone()?, meta.with_extension(""))))
                .collect();
        }
        self.serialization = match self.engine {
            Engine::Unity => unity_serialization(&self.root),
            Engine::Voxear => "text",
        };
        self.checked = Some(Instant::now());
        self.scan_ms = started.elapsed().as_millis() as u64;
    }

    fn classes_named<'a>(&'a self, name: &'a str) -> impl Iterator<Item = (&'a Path, &'a ClassDecl)> + 'a {
        self.scripts.iter().flat_map(move |(path, (_, classes))| {
            classes
                .iter()
                .filter(move |c| c.name == name)
                .map(move |c| (path.as_path(), c))
        })
    }

    /// Whether a class with these bases derives from one of `known`, through the project's own classes.
    fn derives_from(&self, bases: &[String], known: &[&str]) -> bool {
        let mut seen: HashSet<String> = HashSet::new();
        let mut pending: Vec<String> = bases.to_vec();
        for _ in 0..MAX_DEPTH {
            let mut next = Vec::new();
            for base in pending {
                if known.contains(&base.as_str()) {
                    return true;
                }
                if seen.insert(base.clone()) {
                    next.extend(self.classes_named(&base).flat_map(|(_, c)| c.bases.iter().cloned()));
                }
            }
            if next.is_empty() {
                return false;
            }
            pending = next;
        }
        false
    }

    /// The project's classes deriving from `name`, however far down, with the files they're in.
    fn derived(&self, name: &str) -> Vec<(&Path, &ClassDecl)> {
        let mut children: HashMap<&str, Vec<(&Path, &ClassDecl)>> = HashMap::new();
        for (path, (_, classes)) in &self.scripts {
            for class in classes {
                for base in &class.bases {
                    children.entry(base.as_str()).or_default().push((path.as_path(), class));
                }
            }
        }
        let mut found = Vec::new();
        let mut seen: HashSet<&str> = HashSet::from([name]);
        let mut pending = vec![name];
        while let Some(parent) = pending.pop() {
            for &(path, class) in children.get(parent).map(Vec::as_slice).unwrap_or_default() {
                if seen.insert(class.name.as_str()) {
                    found.push((path, class));
                    pending.push(class.name.as_str());
                }
            }
        }
        found
    }

    /// The guid Unity attaches a class by: its file's, when the file is named after it.
    fn unity_guid(&self, path: &Path, class: &str) -> Option<String> {
        if stem(path) != class {
            return None;
        }
        let meta = PathBuf::from(format!("{}.meta", path.display()));
        match self.metas.get(&meta) {
            Some((_, guid)) => guid.clone(),
            None => read_meta(&meta),
        }
    }

    fn bytes(&self, path: &Path) -> u64 {
        self.assets.get(path).map_or(0, |a| a.stamp.0)
    }

    fn answer(&self, path: &Path, types: &[TypeQuery]) -> UsagesAnswer {
        let types = types.iter().map(|t| self.type_usages(path, t)).collect();
        let binary = self
            .assets
            .iter()
            .filter(|(p, a)| matches!(a.parsed, Parsed::Binary) && matches!(extension(p).as_str(), "unity" | "prefab"))
            .count();
        UsagesAnswer {
            types,
            files: self.assets.len(),
            binary,
            serialization: self.serialization,
            scan_ms: self.scan_ms,
        }
    }

    fn type_usages(&self, path: &Path, query: &TypeQuery) -> TypeUsages {
        // What the assets call the type and those deriving from it: guids in Unity, full names in Voxear.
        let mut wanted: HashMap<String, (&'static str, String)> = HashMap::new();
        let mut names: HashSet<String> = HashSet::from([query.full_name.clone()]);
        match self.engine {
            Engine::Unity => {
                if let Some(guid) = self.unity_guid(path, &query.name) {
                    wanted.insert(guid, ("component", String::new()));
                }
                for (path, class) in self.derived(&query.name) {
                    names.insert(class.full_name());
                    if let Some(guid) = self.unity_guid(path, &class.name) {
                        wanted.entry(guid).or_insert(("derived", class.name.clone()));
                    }
                }
            }
            Engine::Voxear => {
                wanted.insert(query.full_name.clone(), ("component", String::new()));
                for (_, class) in self.derived(&query.name) {
                    wanted
                        .entry(class.full_name())
                        .or_insert(("derived", class.name.clone()));
                }
            }
        }
        let mut files: Vec<(&PathBuf, &Asset)> = self.assets.iter().collect();
        files.sort_by(|a, b| a.0.cmp(b.0));
        let mut usages = Vec::new();
        let mut events = Vec::new();
        for (file, asset) in files {
            if usages.len() >= MAX_USAGES {
                break;
            }
            let uses: &[Use] = match &asset.parsed {
                Parsed::Unity(parsed) => &parsed.uses,
                Parsed::Voxear(parsed) => &parsed.uses,
                _ => continue,
            };
            for found in uses {
                let Some((how, script)) = wanted.get(&found.script) else {
                    continue;
                };
                let how = if found.instance && *how == "component" {
                    "instance"
                } else {
                    how
                };
                usages.push(self.usage(file, found.line, &found.object, how, script, &found.fields));
            }
            let Parsed::Unity(parsed) = &asset.parsed else { continue };
            for change in &parsed.mods {
                let Some(component) = self.prefab_component(&change.prefab, change.target) else {
                    continue;
                };
                let Some((how, script)) = wanted.get(&component.script) else {
                    continue;
                };
                let how = if *how == "component" { "instance" } else { how };
                // The instance's path, then the object's inside the prefab, past its root.
                let inner = component.object.split_once('/').map_or("", |(_, rest)| rest);
                let object = if inner.is_empty() {
                    change.object.clone()
                } else {
                    format!("{}/{inner}", change.object)
                };
                usages.push(self.usage(file, change.line, &object, how, script, &change.fields));
            }
            for call in &parsed.events {
                let by_type = call
                    .type_name
                    .as_ref()
                    .is_some_and(|t| names.contains(t) || *t == query.name);
                let by_script = call.script.as_ref().is_some_and(|s| wanted.contains_key(s));
                if by_type || by_script {
                    events.push(EventUsage {
                        method: call.method.clone(),
                        path: file.to_string_lossy().to_string(),
                        line: call.line,
                        kind: kind_of(file),
                        object: self.named(&call.object),
                        bytes: self.bytes(file),
                    });
                }
            }
        }
        let used = usages.iter().any(|u| u.how != "derived") || !events.is_empty();
        let known = if self.engine == Engine::Unity {
            UNITY_BASES
        } else {
            VOXEAR_BASES
        };
        TypeUsages {
            name: query.name.clone(),
            script: used || self.derives_from(&query.bases, known),
            usages,
            events,
        }
    }

    fn usage(
        &self,
        file: &Path,
        line: usize,
        object: &str,
        how: &'static str,
        script: &str,
        fields: &[Field],
    ) -> AssetUsage {
        let fields = fields
            .iter()
            .map(|f| Field {
                value: self.shown_value(&f.value),
                ..f.clone()
            })
            .collect();
        AssetUsage {
            path: file.to_string_lossy().to_string(),
            line,
            kind: kind_of(file),
            object: self.named(object),
            how,
            script: script.to_string(),
            fields,
            bytes: self.bytes(file),
        }
    }

    fn prefab_component(&self, guid: &str, target: i64) -> Option<&unity::Component> {
        let asset = self.assets.get(self.guids.get(guid)?)?;
        let Parsed::Unity(prefab) = &asset.parsed else {
            return None;
        };
        prefab.components.get(&target)
    }

    /// A Unity value as shown: assets referred to by guid named by their file.
    fn shown_value(&self, value: &str) -> String {
        if self.engine == Engine::Voxear {
            return self.named(value);
        }
        if value.starts_with("{fileID: ") && value.contains("guid: ") {
            let guid = value
                .split("guid: ")
                .nth(1)
                .unwrap_or("")
                .split([',', '}'])
                .next()
                .unwrap_or("")
                .trim();
            return match self.guids.get(guid) {
                Some(path) => path
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default(),
                None if guid.chars().all(|c| c == '0') => "Built-in".into(),
                None => "Missing".into(),
            };
        }
        unity::pretty(&self.named(value))
    }

    /// Puts names to the objects inside prefabs that a path or value stands in for.
    fn named(&self, text: &str) -> String {
        if !text.contains('\u{1}') {
            return text.to_string();
        }
        let mut out = String::new();
        for (i, part) in text.split('\u{1}').enumerate() {
            if i % 2 == 0 {
                out.push_str(part);
                continue;
            }
            let (prefab, inner) = part.split_once('|').unwrap_or((part, ""));
            out.push_str(&self.inner_name(prefab, inner, 0));
        }
        out
    }

    fn prefab_path(&self, prefab: &str) -> Option<PathBuf> {
        if prefab.len() == 32 && prefab.chars().all(|c| c.is_ascii_hexdigit()) {
            return self.guids.get(prefab).cloned();
        }
        Some(self.root.join(prefab))
    }

    /// The object at `inner` (ids, `3/2`) inside a prefab, by its path there; its root by name.
    fn inner_name(&self, prefab: &str, inner: &str, depth: usize) -> String {
        let path = self.prefab_path(prefab);
        let fallback = || {
            let name = path.as_deref().map(stem).unwrap_or_else(|| prefab.to_string());
            if inner.is_empty() {
                name
            } else {
                format!("{name}#{inner}")
            }
        };
        let file = path.as_ref().and_then(|p| match &self.assets.get(p)?.parsed {
            Parsed::Voxear(file) => Some(file),
            _ => None,
        });
        let Some(file) = file.filter(|_| depth < MAX_DEPTH) else {
            return fallback();
        };
        let named = |obj: &voxear::Obj| match &obj.prefab {
            Some(nested) if obj.name.is_empty() => self.inner_name(nested, "", depth + 1),
            _ => obj.name.clone(),
        };
        if inner.is_empty() {
            return file
                .objs
                .values()
                .find(|o| o.parent.is_none())
                .map(named)
                .unwrap_or_else(fallback);
        }
        let (first, rest) = inner.split_once('/').unwrap_or((inner, ""));
        let Some(id) = first.parse::<i64>().ok().filter(|id| file.objs.contains_key(id)) else {
            return fallback();
        };
        // Up to the prefab's root, which the instance stands in for.
        let mut names = Vec::new();
        let mut at = Some(id);
        for _ in 0..MAX_DEPTH {
            let Some(obj) = at.and_then(|id| file.objs.get(&id)) else {
                break;
            };
            if obj.parent.is_none() {
                break;
            }
            names.push(named(obj));
            at = obj.parent;
        }
        names.reverse();
        let mut path = names.join("/");
        if !rest.is_empty() {
            if let Some(nested) = file.objs.get(&id).and_then(|o| o.prefab.as_deref()) {
                path = format!("{path}/{}", self.inner_name(nested, rest, depth + 1));
            }
        }
        path
    }
}

/// Unity's Asset Serialization mode, from Project Settings › Editor.
fn unity_serialization(root: &Path) -> &'static str {
    let settings =
        std::fs::read_to_string(root.join("ProjectSettings").join("EditorSettings.asset")).unwrap_or_default();
    let mode = settings
        .lines()
        .find_map(|l| l.trim().strip_prefix("m_SerializationMode:"))
        .map(str::trim);
    match mode {
        Some("0") => "mixed",
        Some("1") => "binary",
        _ => "text",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn copy_dir(from: &Path, to: &Path) {
        std::fs::create_dir_all(to).unwrap();
        for entry in std::fs::read_dir(from).unwrap().flatten() {
            let target = to.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                copy_dir(&entry.path(), &target);
            } else {
                std::fs::copy(entry.path(), target).unwrap();
            }
        }
    }

    /// A copy of a fixture project in a fresh temporary folder, for tests that change files.
    fn project(fixture: &str, name: &str) -> PathBuf {
        let from = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("src/asset_usages/fixtures")
            .join(fixture);
        let to = std::env::temp_dir().join(format!("whisk-asset-usages-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&to);
        copy_dir(&from, &to);
        to
    }

    fn ask(
        shared: &Mutex<Option<Index>>,
        root: &Path,
        engine: &str,
        script: &str,
        types: &[(&str, &str, &[&str])],
    ) -> UsagesAnswer {
        let types = types
            .iter()
            .map(|(name, full_name, bases)| TypeQuery {
                name: name.to_string(),
                full_name: full_name.to_string(),
                bases: bases.iter().map(|b| b.to_string()).collect(),
            })
            .collect();
        let query = UsagesQuery {
            root: root.to_string_lossy().to_string(),
            engine: engine.into(),
            path: root.join(script).to_string_lossy().to_string(),
            types,
            refresh: false,
        };
        answer(shared, query).unwrap()
    }

    fn rows(usages: &[AssetUsage], root: &Path) -> Vec<(String, &'static str, String, &'static str, String)> {
        usages
            .iter()
            .map(|u| {
                let path = Path::new(&u.path)
                    .strip_prefix(root)
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/");
                (path, u.kind, u.object.clone(), u.how, u.script.clone())
            })
            .collect()
    }

    fn values(usage: &AssetUsage) -> Vec<(&str, &str)> {
        usage
            .fields
            .iter()
            .map(|f| (f.name.as_str(), f.value.as_str()))
            .collect()
    }

    #[test]
    fn finds_where_unity_assets_use_a_script() {
        let root = project("unity", "unity");
        let shared = Mutex::new(None);
        let found = ask(
            &shared,
            &root,
            "unity",
            "Assets/Scripts/Player.cs",
            &[("Player", "Sample.Player", &["MonoBehaviour"])],
        );
        let player = &found.types[0];
        assert!(player.script);
        assert_eq!(
            rows(&player.usages, &root),
            vec![
                (
                    "Assets/Prefabs/Boss.prefab".into(),
                    "prefab",
                    "Boss".into(),
                    "derived",
                    "Boss".into()
                ),
                (
                    "Assets/Prefabs/Player.prefab".into(),
                    "prefab",
                    "Player".into(),
                    "component",
                    "".into()
                ),
                (
                    "Assets/Scenes/Level.unity".into(),
                    "scene",
                    "World/Spawn/Hero".into(),
                    "component",
                    "".into()
                ),
                (
                    "Assets/Scenes/Level.unity".into(),
                    "scene",
                    "World/Player (2)".into(),
                    "instance",
                    "".into()
                ),
                (
                    "Assets/Scenes/Level.unity".into(),
                    "scene",
                    "Player".into(),
                    "instance",
                    "".into()
                ),
            ]
        );
        let prefab = &player.usages[1];
        assert_eq!(
            values(prefab)[..3],
            [("speed", "4.5"), ("jumpHeight", "2"), ("weapon", "Rifle.asset")]
        );
        assert_eq!(values(prefab)[4], ("spawnPoint", "None"));
        assert_eq!(
            values(&player.usages[3]),
            vec![("speed", "7"), ("waypoints", "size = 3, [0].x = 1.5")]
        );
        let events: Vec<(&str, &str, &str)> = player
            .events
            .iter()
            .map(|e| (e.method.as_str(), e.kind, e.object.as_str()))
            .collect();
        assert_eq!(events, vec![("Die", "prefab", "Player")]);
        assert_eq!((found.serialization, found.binary), ("text", 0));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn finds_unity_scriptable_objects_events_and_children() {
        let root = project("unity", "unity-more");
        let shared = Mutex::new(None);
        let stats = ask(
            &shared,
            &root,
            "unity",
            "Assets/Scripts/WeaponStats.cs",
            &[("WeaponStats", "Sample.WeaponStats", &[])],
        );
        assert_eq!(
            rows(&stats.types[0].usages, &root),
            vec![(
                "Assets/Data/Rifle.asset".into(),
                "asset",
                "Rifle".into(),
                "component",
                "".into()
            )]
        );
        assert_eq!(
            values(&stats.types[0].usages[0]),
            vec![("damage", "12.5"), ("range", "50")]
        );
        let manager = ask(
            &shared,
            &root,
            "unity",
            "Assets/Scripts/GameManager.cs",
            &[("GameManager", "Sample.GameManager", &["MonoBehaviour"])],
        );
        assert!(manager.types[0].usages.is_empty());
        assert!(
            manager.types[0].script,
            "a MonoBehaviour, so worth saying it isn't used"
        );
        assert_eq!(
            manager.types[0]
                .events
                .iter()
                .map(|e| e.method.as_str())
                .collect::<Vec<_>>(),
            ["EndRound"]
        );
        let hand = ask(
            &shared,
            &root,
            "unity",
            "Assets/Scripts/Hand.cs",
            &[("Hand", "Sample.Hand", &["MonoBehaviour"])],
        );
        assert_eq!(rows(&hand.types[0].usages, &root)[0].2, "Player/Model/Hand");
        assert_eq!(
            hand.types[0]
                .events
                .iter()
                .map(|e| e.method.as_str())
                .collect::<Vec<_>>(),
            ["Grab"]
        );
        let tools = ask(
            &shared,
            &root,
            "unity",
            "Assets/Scripts/Tools.cs",
            &[("Tools", "Sample.Tools", &[])],
        );
        assert!(!tools.types[0].script);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn notices_changed_and_binary_unity_files() {
        let root = project("unity", "unity-changes");
        let shared = Mutex::new(None);
        let query = |shared: &Mutex<Option<Index>>| {
            ask(
                shared,
                &root,
                "unity",
                "Assets/Scripts/Player.cs",
                &[("Player", "Sample.Player", &["MonoBehaviour"])],
            )
        };
        assert_eq!(query(&shared).types[0].usages.len(), 5);
        let prefab = root.join("Assets/Prefabs/Boss.prefab");
        std::fs::remove_file(&prefab).unwrap();
        std::fs::write(root.join("Assets/Scenes/Old.unity"), b"\x00\x01\x02 binary scene").unwrap();
        let settings = root.join("ProjectSettings/EditorSettings.asset");
        let text = std::fs::read_to_string(&settings)
            .unwrap()
            .replace("m_SerializationMode: 2", "m_SerializationMode: 0");
        std::fs::write(&settings, text).unwrap();
        shared.lock().unwrap().as_mut().unwrap().checked = None;
        let after = query(&shared);
        assert_eq!(after.types[0].usages.len(), 4);
        assert_eq!((after.serialization, after.binary), ("mixed", 1));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn finds_where_voxear_scenes_and_prefabs_use_a_script() {
        let root = project("voxear", "voxear");
        let shared = Mutex::new(None);
        let found = ask(
            &shared,
            &root,
            "voxear",
            "Scripts/Firefly.cs",
            &[("Firefly", "Hello.Firefly", &["Behaviour"])],
        );
        assert_eq!(
            rows(&found.types[0].usages, &root),
            vec![
                (
                    "Prefabs/Firefly.prefab".into(),
                    "prefab",
                    "Firefly".into(),
                    "component",
                    "".into()
                ),
                (
                    "Prefabs/RareFirefly.prefab".into(),
                    "prefab",
                    "Rare firefly".into(),
                    "instance",
                    "".into()
                ),
            ]
        );
        assert_eq!(values(&found.types[0].usages[1]), vec![("lifetime", "4.5")]);
        let pulse = ask(
            &shared,
            &root,
            "voxear",
            "Scripts/Pulse.cs",
            &[("Pulse", "Hello.Pulse", &["Behaviour"])],
        );
        assert_eq!(
            rows(&pulse.types[0].usages, &root),
            vec![(
                "Prefabs/Lamp.prefab".into(),
                "prefab",
                "Lamp".into(),
                "component",
                "".into()
            )]
        );
        assert_eq!(values(&pulse.types[0].usages[0]), vec![("target", "Glow")]);
        let spawner = ask(
            &shared,
            &root,
            "voxear",
            "Scripts/FireflySpawner.cs",
            &[("FireflySpawner", "Hello.FireflySpawner", &[])],
        );
        let usage = &spawner.types[0].usages[0];
        assert_eq!((usage.kind, usage.object.as_str()), ("scene", "Fireflies"));
        assert_eq!(
            values(usage)[1],
            ("lamps", "[Violet lamp, Cyan lamp, Pink lamp, Amber lamp]")
        );
        let _ = std::fs::remove_dir_all(root);
    }

    /// `WHISK_VOXEAR_PROJECT=<engine checkout>/samples/Hello cargo test --lib asset_usages -- --ignored`
    #[test]
    #[ignore]
    fn reads_the_voxear_hello_sample() {
        let sample = PathBuf::from(std::env::var("WHISK_VOXEAR_PROJECT").expect("WHISK_VOXEAR_PROJECT"));
        let shared = Mutex::new(None);
        let found = ask(
            &shared,
            &sample,
            "voxear",
            "Scripts/Spinner.cs",
            &[("Spinner", "Hello.Spinner", &["Behaviour"])],
        );
        let objects: Vec<String> = found.types[0].usages.iter().map(|u| u.object.clone()).collect();
        assert!(objects.contains(&"Spinner B".to_string()), "{objects:?}");
        assert!(objects.contains(&"Pyramid".to_string()), "{objects:?}");
        let spinner_b = found.types[0].usages.iter().find(|u| u.object == "Spinner B").unwrap();
        assert_eq!(values(spinner_b), vec![("leader", "Spinner A")]);
    }

    /// How long a Unity project takes to index, first and then again with nothing changed:
    /// `WHISK_UNITY_PROJECT=<project> WHISK_UNITY_SCRIPT=Assets/…/Player.cs \
    /// cargo test --release --lib asset_usages -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn times_a_unity_project() {
        let root = PathBuf::from(std::env::var("WHISK_UNITY_PROJECT").expect("WHISK_UNITY_PROJECT"));
        let script = std::env::var("WHISK_UNITY_SCRIPT").expect("WHISK_UNITY_SCRIPT");
        let name = stem(Path::new(&script));
        let shared = Mutex::new(None);
        for pass in ["first", "again"] {
            let started = Instant::now();
            let found = ask(&shared, &root, "unity", &script, &[(&name, &name, &["MonoBehaviour"])]);
            let usages = &found.types[0].usages;
            let files: HashSet<&str> = usages.iter().map(|u| u.path.as_str()).collect();
            println!(
                "{pass}: {} ms ({} ms reading), {} assets, {} binary, {name} used {} times in {} files, {} events",
                started.elapsed().as_millis(),
                found.scan_ms,
                found.files,
                found.binary,
                usages.len(),
                files.len(),
                found.types[0].events.len()
            );
            for usage in usages.iter().take(if pass == "first" { 8 } else { 0 }) {
                println!(
                    "  {}:{} {} [{}] {:?}",
                    stem(Path::new(&usage.path)),
                    usage.line,
                    usage.object,
                    usage.how,
                    values(usage)
                );
            }
            shared.lock().unwrap().as_mut().unwrap().checked = None;
        }
    }

    #[test]
    fn reads_meta_guids() {
        assert_eq!(
            meta_guid("fileFormatVersion: 2\nguid: 2f4a5b6c7d8e9f001122334455667788\n").as_deref(),
            Some("2f4a5b6c7d8e9f001122334455667788")
        );
        assert_eq!(
            meta_guid("guid = \"13ebf73e558a4ea8b403e783d9cdcfbf\"\n").as_deref(),
            Some("13ebf73e558a4ea8b403e783d9cdcfbf")
        );
        assert_eq!(meta_guid("guid: short"), None);
    }
}
