use std::path::{Path, PathBuf};

use regex::Regex;
use serde::Serialize;

use crate::walk::{is_ignored_dir, walk_files};

#[derive(Serialize)]
pub struct DirEntry {
    name: String,
    path: String,
    is_dir: bool,
}

#[derive(Serialize)]
pub struct TypeLocation {
    name: String,
    path: String,
    line: usize,
}

const MAX_SEARCH_FILE_BYTES: u64 = 1_000_000;

#[tauri::command]
pub fn list_dir(path: String) -> Result<Vec<DirEntry>, String> {
    let entries = std::fs::read_dir(&path).map_err(|e| format!("Can't read {path}: {e}"))?;
    let mut out: Vec<DirEntry> = entries
        .flatten()
        .filter_map(|entry| {
            let file_type = entry.file_type().ok()?;
            // A link to a folder opens like a folder.
            let is_dir = file_type.is_dir() || (file_type.is_symlink() && entry.path().is_dir());
            let name = entry.file_name().to_string_lossy().to_string();
            if is_dir && is_ignored_dir(&name) {
                return None;
            }
            Some(DirEntry { path: entry.path().to_string_lossy().to_string(), name, is_dir })
        })
        .collect();
    out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

#[tauri::command]
pub fn read_text(path: String) -> Result<String, String> {
    let bytes = std::fs::read(&path).map_err(|e| format!("Can't open {path}: {e}"))?;
    // Strip a UTF-8 BOM so it doesn't show up as a stray character in the editor.
    let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes);
    String::from_utf8(body.to_vec()).map_err(|_| format!("{path} isn't a UTF-8 text file"))
}

#[tauri::command]
pub fn write_text(path: String, content: String) -> Result<(), String> {
    if let Some(parent) = Path::new(&path).parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Can't create {}: {e}", parent.display()))?;
    }
    std::fs::write(&path, content).map_err(|e| format!("Can't save {path}: {e}"))
}

pub(crate) const BOM: &[u8] = &[0xEF, 0xBB, 0xBF];

/// Which version of a file an editor holds. `stamp` (size and modified time) is cheap to read and moves whenever the
/// file may have changed; `hash` is of its bytes, to tell a real change from a touch.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct DiskVersion {
    stamp: String,
    hash: String,
}

/// A file opened in an editor: its text without the byte-order mark, whether it had one, and which version it is.
#[derive(Debug, Serialize)]
pub struct OpenedFile {
    text: String,
    bom: bool,
    version: DiskVersion,
}

/// Why a save didn't happen: `changed` or `deleted` since the editor's version, or `failed`.
#[derive(Debug, PartialEq, Serialize)]
pub struct SaveRefused {
    kind: &'static str,
    message: String,
}

fn stamp_of(meta: &std::fs::Metadata) -> String {
    let modified = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok());
    format!("{}:{}", meta.len(), modified.map_or(0, |d| d.as_nanos()))
}

pub(crate) fn hash_of(bytes: &[u8]) -> String {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

/// Opens a file for an editor. The stamp is taken before the bytes are read, so a write in between shows up as a
/// newer stamp later rather than going unseen.
#[tauri::command]
pub fn read_file(path: String) -> Result<OpenedFile, String> {
    let meta = std::fs::metadata(&path).map_err(|e| format!("Can't open {path}: {e}"))?;
    let bytes = std::fs::read(&path).map_err(|e| format!("Can't open {path}: {e}"))?;
    let version = DiskVersion { stamp: stamp_of(&meta), hash: hash_of(&bytes) };
    let (bom, body) = match bytes.strip_prefix(BOM) {
        Some(body) => (true, body),
        None => (false, &bytes[..]),
    };
    let text = String::from_utf8(body.to_vec()).map_err(|_| format!("{path} isn't a UTF-8 text file"))?;
    Ok(OpenedFile { text, bom, version })
}

/// Saves an editor's text, with the byte-order mark the file had. With `expected`, the hash of the version the
/// editor holds, nothing is written when the file has since changed or gone, so another program's edit isn't lost.
#[tauri::command]
pub fn write_file(
    path: String,
    content: String,
    bom: bool,
    expected: Option<String>,
) -> Result<DiskVersion, SaveRefused> {
    let failed = |message: String| SaveRefused { kind: "failed", message };
    if let Some(expected) = expected {
        match std::fs::read(&path) {
            Ok(bytes) if hash_of(&bytes) != expected => {
                return Err(SaveRefused {
                    kind: "changed",
                    message: format!("{path} changed on disk since Whisk read it"),
                });
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Err(SaveRefused { kind: "deleted", message: format!("{path} was deleted on disk") });
            }
            Err(e) => return Err(failed(format!("Can't save {path}: {e}"))),
        }
    }
    if let Some(parent) = Path::new(&path).parent() {
        std::fs::create_dir_all(parent).map_err(|e| failed(format!("Can't create {}: {e}", parent.display())))?;
    }
    let bytes = if bom { [BOM, content.as_bytes()].concat() } else { content.into_bytes() };
    std::fs::write(&path, &bytes).map_err(|e| failed(format!("Can't save {path}: {e}")))?;
    let meta = std::fs::metadata(&path).map_err(|e| failed(format!("Can't read {path} back: {e}")))?;
    Ok(DiskVersion { stamp: stamp_of(&meta), hash: hash_of(&bytes) })
}

/// The stamps of the files open in editors, null for one that's gone: cheap enough to ask every second.
#[tauri::command(async)]
pub fn disk_stamps(paths: Vec<String>) -> Vec<Option<String>> {
    paths.iter().map(|p| std::fs::metadata(p).ok().map(|meta| stamp_of(&meta))).collect()
}

#[tauri::command]
pub fn list_files(root: String) -> Vec<String> {
    let mut files = Vec::new();
    walk_files(Path::new(&root), 50_000, |p| files.push(p.to_string_lossy().to_string()));
    files
}

/// Finds where the named types are declared, by scanning source files for
/// `class Name`, `struct Name` and friends. Used when no language server is running.
#[tauri::command]
pub fn find_type_definitions(root: String, names: Vec<String>, extensions: Vec<String>) -> Result<Vec<TypeLocation>, String> {
    let names: Vec<String> = names.into_iter().filter(|n| n.chars().all(|c| c.is_alphanumeric() || c == '_')).collect();
    if names.is_empty() {
        return Ok(Vec::new());
    }
    let pattern = format!(
        r"\b(?:class|struct|interface|enum|record|trait|type)\s+({})\b",
        names.join("|")
    );
    let re = Regex::new(&pattern).map_err(|e| e.to_string())?;
    let mut found = Vec::new();
    walk_files(Path::new(&root), 100_000, |path| {
        let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
        if !extensions.iter().any(|e| *e == ext) {
            return;
        }
        if std::fs::metadata(path).map(|m| m.len() > MAX_SEARCH_FILE_BYTES).unwrap_or(true) {
            return;
        }
        let Ok(text) = std::fs::read_to_string(path) else { return };
        for (index, line) in text.lines().enumerate() {
            if let Some(caps) = re.captures(line) {
                found.push(TypeLocation {
                    name: caps[1].to_string(),
                    path: path.to_string_lossy().to_string(),
                    line: index + 1,
                });
            }
        }
    });
    Ok(found)
}

#[tauri::command]
pub fn create_dir(path: String) -> Result<(), String> {
    std::fs::create_dir_all(&path).map_err(|e| format!("Can't create {path}: {e}"))
}

/// `missing`, `empty` (an empty folder), or `used` (a file, or a folder with something in it).
#[tauri::command]
pub fn path_state(path: String) -> &'static str {
    let p = Path::new(&path);
    if !p.exists() {
        "missing"
    } else if p.is_dir() && std::fs::read_dir(p).map(|mut d| d.next().is_none()).unwrap_or(false) {
        "empty"
    } else {
        "used"
    }
}

/// Unity and Voxear keep a `.meta` beside each asset (Unity beside each folder too) holding the GUID that scenes and
/// prefabs refer to it by. It has to go wherever its asset goes, or those references break.
fn meta_of(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".meta");
    PathBuf::from(name)
}

fn exists(path: &Path) -> bool {
    path.symlink_metadata().is_ok()
}

/// Whether two paths name one file, as `player.cs` and `Player.cs` do where names ignore case.
fn same_file(a: &Path, b: &Path) -> bool {
    matches!((std::fs::canonicalize(a), std::fs::canonicalize(b)), (Ok(a), Ok(b)) if a == b)
}

fn name_of(path: &Path) -> String {
    path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned())
}

/// Makes a new empty file or folder, and any folders above it that are missing. Nothing already there is touched.
#[tauri::command]
pub fn create_entry(path: String, is_dir: bool) -> Result<(), String> {
    let target = Path::new(&path);
    if exists(target) {
        return Err(format!("{} already exists", name_of(target)));
    }
    let made = if is_dir {
        std::fs::create_dir_all(target)
    } else {
        target
            .parent()
            .map_or(Ok(()), std::fs::create_dir_all)
            .and_then(|_| std::fs::OpenOptions::new().write(true).create_new(true).open(target).map(|_| ()))
    };
    made.map_err(|e| format!("Can't create {path}: {e}"))
}

/// A file or folder that was moved or renamed, and whether its `.meta` went along.
#[derive(Debug, Serialize)]
pub struct Moved {
    from: String,
    to: String,
    meta: bool,
}

/// Moves or renames a file or folder, taking its `.meta` along. Nothing is replaced: it fails when `to` is taken,
/// except by the same file under another case, which is how a rename that only changes case looks on Windows.
#[tauri::command]
pub fn move_entry(from: String, to: String) -> Result<Moved, String> {
    let (source, target) = (Path::new(&from), Path::new(&to));
    if !exists(source) {
        return Err(format!("{} isn't there any more", name_of(source)));
    }
    if target.starts_with(source) && target != source {
        return Err(format!("Can't move {} into itself", name_of(source)));
    }
    let taken = |path: &Path, by: &Path| exists(path) && !same_file(path, by);
    if taken(target, source) {
        return Err(format!("{} already exists there", name_of(target)));
    }
    let (source_meta, target_meta) = (meta_of(source), meta_of(target));
    let meta = source_meta.is_file();
    if meta && taken(&target_meta, &source_meta) {
        return Err(format!("{} already exists there", name_of(&target_meta)));
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Can't create {}: {e}", parent.display()))?;
    }
    std::fs::rename(source, target).map_err(|e| format!("Can't move {} to {to}: {e}", name_of(source)))?;
    if meta {
        if let Err(e) = std::fs::rename(&source_meta, &target_meta) {
            // An asset apart from its .meta gets a new GUID from the engine, so put the asset back.
            let _ = std::fs::rename(target, source);
            return Err(format!("Can't move {}: {e}", name_of(&source_meta)));
        }
    }
    Ok(Moved { from, to, meta })
}

/// The paths with their `.meta` files, leaving out what isn't there and what's inside a folder already listed.
fn with_metas(paths: &[String]) -> Vec<PathBuf> {
    let mut all: Vec<PathBuf> = Vec::new();
    for path in paths.iter().map(PathBuf::from) {
        let meta = meta_of(&path);
        for item in [path, meta] {
            if exists(&item) && !all.iter().any(|done| item.starts_with(done)) {
                all.retain(|done| !done.starts_with(&item));
                all.push(item);
            }
        }
    }
    all
}

/// Moves files and folders to the Recycle Bin or the trash, each with its `.meta`. Returns everything that went.
#[tauri::command(async)]
pub fn trash_entries(paths: Vec<String>) -> Result<Vec<String>, String> {
    let all = with_metas(&paths);
    trash::delete_all(&all).map_err(|e| format!("Can't move it to the trash: {e}"))?;
    Ok(all.iter().map(|p| p.to_string_lossy().into_owned()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("whisk-fs-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_byte_order_mark_survives_opening_and_saving() {
        let dir = scratch("bom");
        let file = dir.join("Player.cs").to_string_lossy().into_owned();
        std::fs::write(&file, [BOM, b"class Player {}\r\n"].concat()).unwrap();
        let opened = read_file(file.clone()).unwrap();
        assert_eq!((opened.text.as_str(), opened.bom), ("class Player {}\r\n", true));
        write_file(file.clone(), "class Player { }\r\n".into(), opened.bom, Some(opened.version.hash)).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), [BOM, b"class Player { }\r\n"].concat());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_save_over_a_file_changed_or_deleted_on_disk_is_refused() {
        let dir = scratch("stale");
        let file = dir.join("a.txt").to_string_lossy().into_owned();
        std::fs::write(&file, "mine").unwrap();
        let opened = read_file(file.clone()).unwrap();

        std::fs::write(&file, "theirs").unwrap();
        let refused =
            write_file(file.clone(), "mine, edited".into(), false, Some(opened.version.hash.clone())).unwrap_err();
        assert_eq!(refused.kind, "changed");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "theirs", "the other program's edit is kept");

        // Saving on top of the version on disk now, or with no version (keep mine), writes.
        let theirs = read_file(file.clone()).unwrap();
        let saved = write_file(file.clone(), "merged".into(), false, Some(theirs.version.hash)).unwrap();
        assert_eq!(saved, read_file(file.clone()).unwrap().version);
        assert_eq!(disk_stamps(vec![file.clone()]), vec![Some(saved.stamp.clone())]);

        std::fs::remove_file(&file).unwrap();
        assert_eq!(write_file(file.clone(), "x".into(), false, Some(saved.hash)).unwrap_err().kind, "deleted");
        assert_eq!(disk_stamps(vec![file.clone()]), vec![None]);
        write_file(file.clone(), "again".into(), false, None).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "again");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn files_and_folders_move_and_rename_with_their_meta() {
        let dir = scratch("move");
        let at = |p: &str| dir.join(p).to_string_lossy().into_owned();
        std::fs::create_dir_all(dir.join("Assets/Scripts")).unwrap();
        std::fs::write(dir.join("Assets/Scripts/Player.cs"), "class Player {}").unwrap();
        std::fs::write(dir.join("Assets/Scripts/Player.cs.meta"), "guid: 1").unwrap();
        std::fs::write(dir.join("Assets/Scripts.meta"), "guid: 2").unwrap();

        assert!(move_entry(at("Assets/Scripts/Player.cs"), at("Assets/Scripts/Hero.cs")).unwrap().meta);
        assert_eq!(std::fs::read_to_string(dir.join("Assets/Scripts/Hero.cs.meta")).unwrap(), "guid: 1");
        assert!(!exists(&dir.join("Assets/Scripts/Player.cs.meta")));

        move_entry(at("Assets/Scripts"), at("Assets/Code/Scripts")).unwrap();
        assert!(dir.join("Assets/Code/Scripts/Hero.cs.meta").is_file(), "a folder's contents go with it");
        assert!(dir.join("Assets/Code/Scripts.meta").is_file() && !exists(&dir.join("Assets/Scripts.meta")));

        // Voxear's folders have no .meta, and nor does a plain file: they move on their own.
        std::fs::write(dir.join("notes.txt"), "").unwrap();
        assert!(!move_entry(at("notes.txt"), at("Assets/notes.txt")).unwrap().meta);

        // Only the case changes: the same file, so not taken.
        move_entry(at("Assets/notes.txt"), at("Assets/Notes.txt")).unwrap();
        assert!(std::fs::read_dir(dir.join("Assets")).unwrap().flatten().any(|e| e.file_name() == "Notes.txt"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn nothing_is_replaced_and_a_folder_cannot_go_into_itself() {
        let dir = scratch("taken");
        let at = |p: &str| dir.join(p).to_string_lossy().into_owned();
        std::fs::create_dir_all(dir.join("A/B")).unwrap();
        std::fs::write(dir.join("x.cs"), "mine").unwrap();
        std::fs::write(dir.join("y.cs"), "theirs").unwrap();
        assert!(move_entry(at("x.cs"), at("y.cs")).is_err());
        assert_eq!(std::fs::read_to_string(dir.join("y.cs")).unwrap(), "theirs");
        assert!(move_entry(at("A"), at("A/B/A")).is_err());

        // A stray .meta where the asset's would go stops the move before anything changes.
        std::fs::write(dir.join("x.cs.meta"), "guid: 1").unwrap();
        std::fs::write(dir.join("z.cs.meta"), "guid: 9").unwrap();
        assert!(move_entry(at("x.cs"), at("z.cs")).is_err());
        assert!(dir.join("x.cs").is_file() && !exists(&dir.join("z.cs")));
        assert_eq!(std::fs::read_to_string(dir.join("z.cs.meta")).unwrap(), "guid: 9");

        create_entry(at("A/New/Thing.cs"), false).unwrap();
        assert!(dir.join("A/New/Thing.cs").is_file(), "missing folders on the way are made");
        assert!(create_entry(at("x.cs"), false).is_err() && create_entry(at("A"), true).is_err());
        assert_eq!(std::fs::read_to_string(dir.join("x.cs")).unwrap(), "mine");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn what_goes_to_the_trash_takes_its_meta_once() {
        let dir = scratch("trash");
        let at = |p: &str| dir.join(p).to_string_lossy().into_owned();
        std::fs::create_dir_all(dir.join("Art")).unwrap();
        for name in ["Art.meta", "Art/Rock.png", "Art/Rock.png.meta", "Hero.cs", "Hero.cs.meta", "Lone.txt"] {
            std::fs::write(dir.join(name), "").unwrap();
        }
        let listed = with_metas(&[at("Art/Rock.png"), at("Art"), at("Hero.cs.meta"), at("Hero.cs"), at("Lone.txt")]);
        let names: Vec<String> =
            listed.iter().map(|p| p.strip_prefix(&dir).unwrap().to_string_lossy().replace('\\', "/")).collect();
        assert_eq!(names, ["Art", "Art.meta", "Hero.cs.meta", "Hero.cs", "Lone.txt"]);
        let _ = std::fs::remove_dir_all(dir);
    }
}
