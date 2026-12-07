//! Project-wide text search (Find in Files), Replace in Files, and a quick declaration index
//! (Go to type / Go to symbol). They walk the folder on a worker thread.

use std::collections::HashMap;
use std::path::Path;
use std::sync::LazyLock;

use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};

use crate::fs::{BOM, hash_of};
use crate::walk::walk_files;

const MAX_FILE_BYTES: u64 = 2_000_000;
const MAX_LINE_CHARS: usize = 400;
const MAX_FILES: usize = 200_000;

/// Files the explorer hides by default; searched only when asked.
static NOISE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(\.meta|\.csproj|\.sln|\.dotsettings(\.user)?|\.lock)$|^replay_pid.*\.log$").unwrap());

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchOptions {
    root: String,
    query: String,
    case_sensitive: bool,
    whole_word: bool,
    regex: bool,
    /// Comma-separated globs on the file name, e.g. `*.cs, *.ts`. Empty means all files.
    file_mask: String,
    include_hidden: bool,
    max_results: usize,
}

#[derive(Serialize)]
pub struct SearchMatch {
    path: String,
    /// 1-based.
    line: usize,
    /// UTF-16 offset of the match in the line, to line up with the editor's positions.
    col: usize,
    len: usize,
    text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    matches: Vec<SearchMatch>,
    files_with_matches: usize,
    truncated: bool,
}

fn mask_regex(mask: &str) -> Option<Regex> {
    let globs: Vec<String> = mask
        .split([',', ';'])
        .map(str::trim)
        .filter(|g| !g.is_empty())
        .map(|g| {
            let mut re = String::from("^");
            for ch in g.chars() {
                match ch {
                    '*' => re.push_str(".*"),
                    '?' => re.push('.'),
                    c => re.push_str(&regex::escape(&c.to_string())),
                }
            }
            re.push('$');
            re
        })
        .collect();
    if globs.is_empty() {
        return None;
    }
    RegexBuilder::new(&globs.join("|")).case_insensitive(true).build().ok()
}

/// A file's bytes, unless it's too big to search or looks binary.
fn read_small_file(path: &Path) -> Option<Vec<u8>> {
    if std::fs::metadata(path).map(|m| m.len() > MAX_FILE_BYTES).unwrap_or(true) {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    if bytes.iter().take(8000).any(|b| *b == 0) {
        return None;
    }
    Some(bytes)
}

/// The text as an editor shows it: without the byte-order mark, so columns on the first line line up.
fn text_of(bytes: &[u8]) -> Option<&str> {
    std::str::from_utf8(bytes.strip_prefix(BOM).unwrap_or(bytes)).ok()
}

fn read_text_file(path: &Path) -> Option<String> {
    read_small_file(path).as_deref().and_then(text_of).map(str::to_owned)
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn regex_of(opts: &SearchOptions) -> Result<Regex, String> {
    let mut pattern = if opts.regex { opts.query.clone() } else { regex::escape(&opts.query) };
    if opts.whole_word {
        pattern = format!(r"\b(?:{pattern})\b");
    }
    RegexBuilder::new(&pattern)
        .case_insensitive(!opts.case_sensitive)
        .build()
        .map_err(|e| format!("Invalid pattern: {e}"))
}

/// Visits the files a search looks in: those the mask allows, and the explorer's hidden ones only when asked.
fn walk_searched(opts: &SearchOptions, mut visit: impl FnMut(&Path)) {
    let mask = mask_regex(&opts.file_mask);
    walk_files(Path::new(&opts.root), MAX_FILES, |path| {
        let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        if !opts.include_hidden && NOISE.is_match(&name) {
            return;
        }
        if let Some(mask) = &mask {
            if !mask.is_match(&name) {
                return;
            }
        }
        visit(path);
    });
}

fn run_search(opts: SearchOptions) -> Result<SearchResult, String> {
    let re = regex_of(&opts)?;
    let mut matches = Vec::new();
    let mut files_with_matches = 0;
    let mut truncated = false;
    walk_searched(&opts, |path| {
        if truncated {
            return;
        }
        let Some(text) = read_text_file(path) else { return };
        let mut found_here = false;
        for (index, line) in text.lines().enumerate() {
            for m in re.find_iter(line) {
                if m.as_str().is_empty() {
                    continue;
                }
                found_here = true;
                matches.push(SearchMatch {
                    path: path.to_string_lossy().to_string(),
                    line: index + 1,
                    col: utf16_len(&line[..m.start()]),
                    len: utf16_len(m.as_str()),
                    text: line.chars().take(MAX_LINE_CHARS).collect(),
                });
                if matches.len() >= opts.max_results {
                    truncated = true;
                    break;
                }
            }
            if truncated {
                break;
            }
        }
        if found_here {
            files_with_matches += 1;
        }
    });
    Ok(SearchResult { matches, files_with_matches, truncated })
}

#[tauri::command]
pub async fn search_project(options: SearchOptions) -> Result<SearchResult, String> {
    tauri::async_runtime::spawn_blocking(move || run_search(options)).await.map_err(|e| e.to_string())?
}

/// A match to replace: where it is as the editor counts (1-based line, UTF-16 column and length), where it and its
/// line are in the text as bytes, and what it becomes.
struct Found {
    line: usize,
    col: usize,
    len: usize,
    start: usize,
    end: usize,
    line_start: usize,
    line_end: usize,
    replacement: String,
}

/// Every match in `text`, line by line as Find in Files looks (so `^` and `$` are the ends of a line), up to `limit`.
/// In regex mode `$1` and `${name}` in the replacement are the match's groups; otherwise it's used as it is.
fn find_replacements(re: &Regex, text: &str, replacement: &str, regex: bool, limit: usize) -> Vec<Found> {
    let mut out = Vec::new();
    let mut line_start = 0;
    for (index, raw) in text.split('\n').enumerate() {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        for caps in re.captures_iter(line) {
            let m = caps.get(0).expect("group 0 is the whole match");
            if m.as_str().is_empty() {
                continue;
            }
            if out.len() == limit {
                return out;
            }
            let new_text = if regex {
                let mut expanded = String::new();
                caps.expand(replacement, &mut expanded);
                expanded
            } else {
                replacement.to_string()
            };
            out.push(Found {
                line: index + 1,
                col: utf16_len(&line[..m.start()]),
                len: utf16_len(m.as_str()),
                start: line_start + m.start(),
                end: line_start + m.end(),
                line_start,
                line_end: line_start + line.len(),
                replacement: new_text,
            });
        }
        line_start += raw.len() + 1;
    }
    out
}

/// `text` with the matches at the `picked` places in `found` replaced, and how many that was.
fn replace_picked(text: &str, found: &[Found], picked: &[usize]) -> (String, usize) {
    let mut picked = picked.to_vec();
    picked.sort_unstable();
    picked.dedup();
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    let mut replaced = 0;
    for f in picked.iter().filter_map(|&i| found.get(i)) {
        out.push_str(&text[copied..f.start]);
        out.push_str(&f.replacement);
        copied = f.end;
        replaced += 1;
    }
    out.push_str(&text[copied..]);
    (out, replaced)
}

const CONTEXT_BEFORE: usize = 60;
const CONTEXT_AFTER: usize = 120;

/// The first `max` characters of `s`, with an ellipsis where it was cut.
fn head(s: &str, max: usize) -> String {
    match s.char_indices().nth(max) {
        Some((at, _)) => format!("{}…", &s[..at]),
        None => s.to_string(),
    }
}

/// The last `max` characters of `s`, with an ellipsis where it was cut.
fn tail(s: &str, max: usize) -> String {
    let count = s.chars().count();
    match s.char_indices().nth(count.saturating_sub(max)) {
        Some((at, _)) if at > 0 => format!("…{}", &s[at..]),
        _ => s.to_string(),
    }
}

/// The text an editor holds for a file, saved or not.
#[derive(Deserialize)]
pub struct EditorText {
    path: String,
    text: String,
}

#[derive(Serialize)]
pub struct ReplaceMatch {
    /// 1-based.
    line: usize,
    /// UTF-16 column and length, as the editor counts.
    col: usize,
    len: usize,
    /// The line around the match: what's before it (without the indent) and after it, shortened, and the match whole,
    /// so an editor can check it still holds it.
    before: String,
    found: String,
    after: String,
    replacement: String,
}

#[derive(Serialize)]
pub struct FileReplacements {
    path: String,
    /// The hash of the file the matches were found in, or null when they were found in an editor's text.
    hash: Option<String>,
    matches: Vec<ReplaceMatch>,
}

#[derive(Serialize)]
pub struct ReplacePreview {
    files: Vec<FileReplacements>,
    truncated: bool,
}

fn preview_of(text: &str, found: Found) -> ReplaceMatch {
    ReplaceMatch {
        line: found.line,
        col: found.col,
        len: found.len,
        before: tail(text[found.line_start..found.start].trim_start(), CONTEXT_BEFORE),
        found: text[found.start..found.end].to_string(),
        after: head(text[found.end..found.line_end].trim_end(), CONTEXT_AFTER),
        replacement: found.replacement,
    }
}

/// Paths as editors tell files apart: separators and case don't count.
fn path_key(path: &str) -> String {
    path.replace('\\', "/").to_lowercase()
}

/// What Replace in Files would do, file by file. Files open in an editor are searched in the editor's text, which
/// may not be saved; the others on disk, with a hash of what was read so the replacing can tell if it changed since.
fn run_replace_preview(
    opts: SearchOptions,
    replacement: String,
    editors: Vec<EditorText>,
) -> Result<ReplacePreview, String> {
    let re = regex_of(&opts)?;
    let editors: HashMap<String, String> = editors.into_iter().map(|e| (path_key(&e.path), e.text)).collect();
    let mut files = Vec::new();
    let mut total = 0;
    let mut truncated = false;
    walk_searched(&opts, |path| {
        if truncated {
            return;
        }
        let room = opts.max_results.saturating_sub(total);
        // One more than there's room for, to tell whether there were more.
        let preview = |text: &str| -> Vec<ReplaceMatch> {
            let found = find_replacements(&re, text, &replacement, opts.regex, room + 1);
            found.into_iter().map(|f| preview_of(text, f)).collect()
        };
        let path = path.to_string_lossy().to_string();
        let (hash, mut matches) = match editors.get(&path_key(&path)) {
            Some(text) => (None, preview(text)),
            None => {
                let Some(bytes) = read_small_file(Path::new(&path)) else { return };
                let Some(text) = text_of(&bytes) else { return };
                (Some(hash_of(&bytes)), preview(text))
            }
        };
        if matches.len() > room {
            matches.truncate(room);
            truncated = true;
        }
        if matches.is_empty() {
            return;
        }
        total += matches.len();
        files.push(FileReplacements { path, hash, matches });
    });
    Ok(ReplacePreview { files, truncated })
}

#[tauri::command]
pub async fn replace_preview(
    options: SearchOptions,
    replacement: String,
    editors: Vec<EditorText>,
) -> Result<ReplacePreview, String> {
    tauri::async_runtime::spawn_blocking(move || run_replace_preview(options, replacement, editors))
        .await
        .map_err(|e| e.to_string())?
}

/// A file that isn't open, to change from a preview: its hash then, and which of its matches to replace, by their
/// place in the preview's list.
#[derive(Deserialize)]
pub struct ReplaceChoice {
    path: String,
    hash: String,
    picked: Vec<usize>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceDone {
    path: String,
    replaced: usize,
    /// Why the file was left as it was, when it was.
    left_out: Option<String>,
}

/// Replaces the picked matches in a file, as long as it's still the version the preview was made from. The matches
/// are found again in it, so they're the ones the preview showed. The byte-order mark and line endings are kept.
fn replace_in_file(re: &Regex, replacement: &str, regex: bool, choice: &ReplaceChoice) -> Result<usize, String> {
    let bytes = std::fs::read(&choice.path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => "was deleted since the preview".to_string(),
        _ => format!("couldn't be read: {e}"),
    })?;
    if hash_of(&bytes) != choice.hash {
        return Err("changed on disk since the preview".into());
    }
    let text = text_of(&bytes).ok_or("isn't UTF-8 text")?;
    let found = find_replacements(re, text, replacement, regex, usize::MAX);
    let (out, replaced) = replace_picked(text, &found, &choice.picked);
    if replaced > 0 {
        let bom: &[u8] = if bytes.starts_with(BOM) { BOM } else { &[] };
        std::fs::write(&choice.path, [bom, out.as_bytes()].concat()).map_err(|e| format!("couldn't be saved: {e}"))?;
    }
    Ok(replaced)
}

fn run_replace(
    opts: SearchOptions,
    replacement: String,
    files: Vec<ReplaceChoice>,
) -> Result<Vec<ReplaceDone>, String> {
    let re = regex_of(&opts)?;
    Ok(files
        .into_iter()
        .map(|choice| match replace_in_file(&re, &replacement, opts.regex, &choice) {
            Ok(replaced) => ReplaceDone { path: choice.path, replaced, left_out: None },
            Err(reason) => ReplaceDone { path: choice.path, replaced: 0, left_out: Some(reason) },
        })
        .collect())
}

#[tauri::command]
pub async fn replace_in_files(
    options: SearchOptions,
    replacement: String,
    files: Vec<ReplaceChoice>,
) -> Result<Vec<ReplaceDone>, String> {
    tauri::async_runtime::spawn_blocking(move || run_replace(options, replacement, files))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct IndexedSymbol {
    name: String,
    /// `type` or `function`.
    kind: &'static str,
    /// The declaring keyword, e.g. `class`, `struct`, `def`, or `method`.
    detail: String,
    path: String,
    line: usize,
}

const INDEXED_EXTENSIONS: &[&str] = &[
    "cs", "ts", "tsx", "js", "jsx", "py", "rs", "go", "java", "kt", "swift", "dart", "cpp", "cc", "h", "hpp", "scala",
];

static TYPE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^\s*(?:(?:public|private|protected|internal|static|abstract|sealed|partial|readonly|export|default|declare|data|open|final|inline|unsafe|pub(?:\([^)]*\))?)\s+)*(class|struct|interface|enum|record|trait|type|object|protocol)\s+([A-Za-z_]\w*)",
    )
    .unwrap()
});
/// `def`, `fn`, `func`, `function` and `fun` declarations, Go receivers included.
static KEYWORD_FN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^\s*(?:(?:pub(?:\([^)]*\))?|async|export|default|static|private|public|protected|override|open|suspend|inline|unsafe|const|extern)\s+)*(def|fn|func|function|fun)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)",
    )
    .unwrap()
});
/// C#/Java/C++ methods: `[modifiers] Type Name(` on a line that isn't a statement.
static METHOD_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^\s+(?:(?:public|private|protected|internal|static|virtual|override|abstract|async|sealed|extern|unsafe|new|final|synchronized|inline)\s+)*(?:[A-Za-z_][\w.]*(?:<[^()]*>)?(?:\[\])?\??)\s+([A-Za-z_]\w*)\s*(?:<[^()]*>)?\s*\([^;]*$",
    )
    .unwrap()
});
const NOT_METHODS: &[&str] = &["if", "for", "foreach", "while", "switch", "catch", "using", "lock", "return", "else", "new", "await", "nameof", "typeof"];
const NOT_RETURN_TYPES: &[&str] = &["return", "new", "else", "await", "throw", "yield", "case", "goto", "using", "var"];

fn index_file(path: &Path, text: &str, out: &mut Vec<IndexedSymbol>) {
    let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let brace_methods = matches!(ext.as_str(), "cs" | "java" | "cpp" | "cc" | "h" | "hpp" | "dart");
    let file = path.to_string_lossy().to_string();
    for (index, line) in text.lines().enumerate() {
        if let Some(c) = TYPE_RE.captures(line) {
            out.push(IndexedSymbol { name: c[2].to_string(), kind: "type", detail: c[1].to_string(), path: file.clone(), line: index + 1 });
        } else if let Some(c) = KEYWORD_FN_RE.captures(line) {
            out.push(IndexedSymbol { name: c[2].to_string(), kind: "function", detail: c[1].to_string(), path: file.clone(), line: index + 1 });
        } else if brace_methods {
            let Some(c) = METHOD_RE.captures(line) else { continue };
            let first_word = line.trim_start().split_whitespace().next().unwrap_or("");
            if NOT_METHODS.contains(&&c[1]) || NOT_RETURN_TYPES.contains(&first_word) || line.contains('=') {
                continue;
            }
            out.push(IndexedSymbol { name: c[1].to_string(), kind: "function", detail: "method".into(), path: file.clone(), line: index + 1 });
        }
    }
}

fn run_index(root: String) -> Vec<IndexedSymbol> {
    let mut out = Vec::new();
    walk_files(Path::new(&root), MAX_FILES, |path| {
        let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
        if !INDEXED_EXTENSIONS.contains(&ext.as_str()) {
            return;
        }
        if let Some(text) = read_text_file(path) {
            index_file(path, &text, &mut out);
        }
    });
    out
}

#[tauri::command]
pub async fn index_symbols(root: String) -> Result<Vec<IndexedSymbol>, String> {
    tauri::async_runtime::spawn_blocking(move || run_index(root)).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index(name: &str, src: &str) -> Vec<(String, &'static str, String)> {
        let mut out = Vec::new();
        index_file(Path::new(name), src, &mut out);
        out.into_iter().map(|s| (s.name, s.kind, s.detail)).collect()
    }

    #[test]
    fn indexes_csharp_types_and_methods() {
        let src = "namespace A\n{\n    public sealed class Player : MonoBehaviour\n    {\n        void Update()\n        {\n            var x = Foo(1);\n            return Bar();\n        }\n        public static Task<int> LoadAsync<T>(string path)\n        {\n        }\n    }\n    struct Cell { }\n}\n";
        let found = index("a.cs", src);
        assert_eq!(
            found,
            vec![
                ("Player".into(), "type", "class".into()),
                ("Update".into(), "function", "method".into()),
                ("LoadAsync".into(), "function", "method".into()),
                ("Cell".into(), "type", "struct".into()),
            ]
        );
    }

    #[test]
    fn indexes_keyword_languages() {
        assert_eq!(index("a.py", "class Ship(Base):\n    def move(self):\n        pass\n"), vec![
            ("Ship".into(), "type", "class".into()),
            ("move".into(), "function", "def".into()),
        ]);
        assert_eq!(index("a.rs", "pub struct Grid;\nimpl Grid {\n    pub fn new() -> Self {}\n}\n"), vec![
            ("Grid".into(), "type", "struct".into()),
            ("new".into(), "function", "fn".into()),
        ]);
        assert_eq!(index("a.go", "type Server struct {}\nfunc (s *Server) Start() {}\n"), vec![
            ("Server".into(), "type", "type".into()),
            ("Start".into(), "function", "func".into()),
        ]);
    }

    #[test]
    fn file_masks_match_names() {
        let re = mask_regex("*.cs, *.ts").unwrap();
        assert!(re.is_match("Player.cs"));
        assert!(re.is_match("app.TS"));
        assert!(!re.is_match("Player.cs.meta"));
        assert!(mask_regex("  ").is_none());
    }

    fn options(root: &Path, query: &str) -> SearchOptions {
        SearchOptions {
            root: root.to_string_lossy().into_owned(),
            query: query.into(),
            case_sensitive: true,
            whole_word: false,
            regex: false,
            file_mask: String::new(),
            include_hidden: false,
            max_results: 1000,
        }
    }

    fn pattern(query: &str, regex: bool, whole_word: bool) -> Regex {
        regex_of(&SearchOptions { regex, whole_word, ..options(Path::new("."), query) }).unwrap()
    }

    fn replace_all(re: &Regex, text: &str, replacement: &str, regex: bool) -> String {
        let found = find_replacements(re, text, replacement, regex, usize::MAX);
        replace_picked(text, &found, &(0..found.len()).collect::<Vec<_>>()).0
    }

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("whisk-replace-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn choose_all(file: &FileReplacements) -> ReplaceChoice {
        ReplaceChoice {
            path: file.path.clone(),
            hash: file.hash.clone().unwrap(),
            picked: (0..file.matches.len()).collect(),
        }
    }

    #[test]
    fn regex_replacements_fill_in_groups() {
        let re = pattern(r"(\w+)\.Value", true, false);
        assert_eq!(replace_all(&re, "a = speed.Value + hp.Value;", "Get($1)", true), "a = Get(speed) + Get(hp);");
        let re = pattern(r"(?P<owner>\w+)\.(?P<field>\w+)", true, false);
        assert_eq!(replace_all(&re, "player.health", "${field}Of(${owner})", true), "healthOf(player)");
        // Whole words wrap the pattern without a group of their own, so $1 is still the first group typed.
        let re = pattern(r"(\d+)f", true, true);
        assert_eq!(replace_all(&re, "x = 4f; y = 14fa;", "${1}.0f", true), "x = 4.0f; y = 14fa;");
        // Without regex, a dollar sign is just a dollar sign.
        let re = pattern("$1", false, false);
        assert_eq!(replace_all(&re, "cost: $1", "$2", false), "cost: $2");
    }

    #[test]
    fn whole_words_leave_longer_words_alone() {
        let re = pattern("speed", false, true);
        let text = "speed speedy topspeed speed_up (speed)";
        assert_eq!(replace_all(&re, text, "pace", false), "pace speedy topspeed speed_up (pace)");
    }

    #[test]
    fn columns_count_utf16_units_like_the_editor() {
        let re = pattern("speed", false, false);
        let text = "first line\n// héllo 🎉 speed = 4;\n";
        let found = find_replacements(&re, text, "pace", false, usize::MAX);
        assert_eq!(found.len(), 1);
        // "// héllo " is nine units, the emoji two more, then a space.
        assert_eq!((found[0].line, found[0].col, found[0].len), (2, 12, 5));
        assert_eq!(&text[found[0].start..found[0].end], "speed");
        let shown = preview_of(text, found.into_iter().next().unwrap());
        assert_eq!([shown.before, shown.found, shown.after], ["// héllo 🎉 ", "speed", " = 4;"]);
    }

    #[test]
    fn long_lines_are_shortened_around_the_match() {
        let re = pattern("needle", false, false);
        let text = format!("    {}needle{}", "a".repeat(100), "b".repeat(200));
        let found = find_replacements(&re, &text, "pin", false, usize::MAX);
        let shown = preview_of(&text, found.into_iter().next().unwrap());
        assert_eq!(shown.before, format!("…{}", "a".repeat(CONTEXT_BEFORE)));
        assert_eq!(shown.after, format!("{}…", "b".repeat(CONTEXT_AFTER)));
        assert_eq!(shown.col, 104);
    }

    #[test]
    fn replacing_in_files_keeps_crlf_line_endings_and_the_byte_order_mark() {
        let dir = scratch("endings");
        let crlf = dir.join("Player.cs");
        let bom = dir.join("Enemy.cs");
        std::fs::write(&crlf, "class Player\r\n{\r\n    float speed; // speed$\r\n}\r\n").unwrap();
        std::fs::write(&bom, [BOM, b"float speed;\nint speedy;\n"].concat()).unwrap();
        // `$` is the end of the line, before its \r.
        let opts = || SearchOptions { regex: true, ..options(&dir, r"speed(;|\$$)") };

        let mut files = run_replace_preview(opts(), "pace${1}".into(), Vec::new()).unwrap().files;
        files.sort_by(|a, b| a.path.cmp(&b.path));
        let [enemy, player] = &files[..] else { panic!("expected two files, got {}", files.len()) };
        // The byte-order mark isn't a column.
        assert_eq!((enemy.matches[0].line, enemy.matches[0].col), (1, 6));
        assert_eq!(player.matches.iter().map(|m| (m.line, m.col)).collect::<Vec<_>>(), vec![(3, 10), (3, 20)]);
        assert_eq!((player.matches[1].found.as_str(), player.matches[1].after.as_str()), ("speed$", ""));

        let done = run_replace(opts(), "pace${1}".into(), files.iter().map(choose_all).collect()).unwrap();
        let counts: Vec<_> = done.iter().map(|d| (d.replaced, d.left_out.is_none())).collect();
        assert_eq!(counts, vec![(1, true), (2, true)]);
        assert_eq!(std::fs::read(&crlf).unwrap(), b"class Player\r\n{\r\n    float pace; // pace$\r\n}\r\n");
        assert_eq!(std::fs::read(&bom).unwrap(), [BOM, b"float pace;\nint speedy;\n"].concat());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_file_changed_since_the_preview_is_left_out() {
        let dir = scratch("stale");
        let file = dir.join("a.txt");
        std::fs::write(&file, "speed speed\n").unwrap();
        let preview = run_replace_preview(options(&dir, "speed"), "pace".into(), Vec::new()).unwrap();
        let mut choice = choose_all(&preview.files[0]);
        choice.picked = vec![1];

        std::fs::write(&file, "speed\nspeed speed\n").unwrap();
        let done = run_replace(options(&dir, "speed"), "pace".into(), vec![choice]).unwrap();
        let path = preview.files[0].path.clone();
        let left_out = Some("changed on disk since the preview".to_string());
        assert_eq!(done, vec![ReplaceDone { path, replaced: 0, left_out }]);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "speed\nspeed speed\n");

        std::fs::remove_file(&file).unwrap();
        let choice = choose_all(&preview.files[0]);
        let done = run_replace(options(&dir, "speed"), "pace".into(), vec![choice]).unwrap();
        assert_eq!(done[0].left_out.as_deref(), Some("was deleted since the preview"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn open_files_are_previewed_from_the_editor_and_only_picked_matches_change() {
        let dir = scratch("open");
        let open = dir.join("Open.cs");
        let shut = dir.join("Shut.cs");
        std::fs::write(&open, "speed\n").unwrap();
        std::fs::write(&shut, "speed; speed; speed;\n").unwrap();
        // The editor names the file with other separators and case, as Windows allows.
        let editors = vec![EditorText {
            path: open.to_string_lossy().replace('/', "\\").to_uppercase(),
            text: "let speed = speed * 2;\n".into(),
        }];

        let preview = run_replace_preview(options(&dir, "speed"), "pace".into(), editors).unwrap();
        let from_editor = preview.files.iter().find(|f| f.path.ends_with("Open.cs")).unwrap();
        assert_eq!((from_editor.hash.as_deref(), from_editor.matches.len()), (None, 2));
        let mut choice = choose_all(preview.files.iter().find(|f| f.path.ends_with("Shut.cs")).unwrap());
        choice.picked = vec![2, 0, 2];

        let done = run_replace(options(&dir, "speed"), "pace".into(), vec![choice]).unwrap();
        assert_eq!(done[0].replaced, 2);
        assert_eq!(std::fs::read_to_string(&shut).unwrap(), "pace; speed; pace;\n");
        assert_eq!(std::fs::read_to_string(&open).unwrap(), "speed\n", "an open file is changed in its editor");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_preview_stops_at_the_most_results_and_says_so() {
        let dir = scratch("many");
        std::fs::write(dir.join("a.txt"), "x x x x x\n").unwrap();
        let most = |max_results| SearchOptions { max_results, ..options(&dir, "x") };
        let preview = run_replace_preview(most(3), "y".into(), Vec::new()).unwrap();
        assert_eq!((preview.files[0].matches.len(), preview.truncated), (3, true));
        let preview = run_replace_preview(most(5), "y".into(), Vec::new()).unwrap();
        assert_eq!((preview.files[0].matches.len(), preview.truncated), (5, false));
        let _ = std::fs::remove_dir_all(dir);
    }
}
