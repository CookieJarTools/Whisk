import { invoke } from '@tauri-apps/api/core'

/** What Whisk was asked to open on the command line; line and col are 1-based, 0 when not given. */
export interface OpenArgs {
  folder: string | null
  files: { path: string; line: number; col: number }[]
}

export interface DirEntry {
  name: string
  path: string
  is_dir: boolean
}

export interface TypeLocation {
  name: string
  path: string
  line: number
}

export interface SearchOptions {
  root: string
  query: string
  caseSensitive: boolean
  wholeWord: boolean
  regex: boolean
  fileMask: string
  includeHidden: boolean
  maxResults: number
}

export interface SearchMatch {
  path: string
  /** 1-based. */
  line: number
  /** UTF-16 column of the match within the line. */
  col: number
  len: number
  text: string
}

export interface SearchResult {
  matches: SearchMatch[]
  filesWithMatches: number
  truncated: boolean
}

/** The text an editor holds for a file, saved or not. */
export interface EditorText {
  path: string
  text: string
}

export interface ReplaceMatch {
  /** 1-based. */
  line: number
  /** UTF-16 column and length of the match within the line. */
  col: number
  len: number
  /** The line around the match: what's before it (without the indent) and after it, shortened, and the match whole. */
  before: string
  found: string
  after: string
  /** What the match becomes, with any `$1` or `${name}` filled in. */
  replacement: string
}

export interface FileReplacements {
  path: string
  /** A hash of the file the matches were found in, or null when they were found in its editor's text. */
  hash: string | null
  matches: ReplaceMatch[]
}

export interface ReplacePreview {
  files: FileReplacements[]
  truncated: boolean
}

/** A file that isn't open, to change: its hash in the preview, and which of its matches to replace, by index. */
export interface ReplaceChoice {
  path: string
  hash: string
  picked: number[]
}

export interface ReplaceDone {
  path: string
  replaced: number
  /** Why the file was left as it was, when it was: "changed on disk since the preview", say. */
  leftOut: string | null
}

export interface IndexedSymbol {
  name: string
  kind: 'type' | 'function'
  detail: string
  path: string
  line: number
}

export interface Release {
  tag: string
  version: string
  name: string
  publishedAt: string
  prerelease: boolean
  notes: string
  url: string
  installable: boolean
}

/** A running Voxear editor or game, from the link file it writes in the project's `.voxear` folder. */
export interface VoxearLinkAbout {
  pid: number
  kind: string
  headless: boolean
  version: string
  /** Whether the process that wrote the file is still running. */
  alive: boolean
}

/** Why a Voxear call wasn't answered: the engine's error kind, or `absent` / `gone` when nothing answers. */
export interface VoxearFailure {
  kind: string
  message: string
}

/** The Voxear engine a project runs with. */
export interface VoxearEngine {
  vox: string
  /** The VOXEAR_HOME to start it with, for an install. */
  home: string | null
  from: 'chosen' | 'environment' | 'pinned' | 'checkout' | 'installed' | 'path'
  version: string | null
}

/** The C# types to look up asset usages for, as declared in one file. */
export interface AssetUsagesQuery {
  root: string
  engine: 'unity' | 'voxear'
  path: string
  types: { name: string; fullName: string; bases: string[] }[]
  /** Look for changed files first, even if the index looked a moment ago. */
  refresh: boolean
}

/** A value an asset gives a serialized field; `line` is where, in the asset. */
export interface AssetField {
  name: string
  value: string
  line: number
}

/** An object in a scene, prefab or asset that uses a script. */
export interface AssetUsage {
  path: string
  line: number
  kind: 'scene' | 'prefab' | 'asset'
  /** Where the object is, e.g. `Level/Enemies/Grunt`. */
  object: string
  /** `component`: the type itself; `instance`: a prefab instance changing its fields; `derived`: a class deriving from it, named in `script`. */
  how: 'component' | 'instance' | 'derived'
  script: string
  fields: AssetField[]
  /** The asset file's size. */
  bytes: number
}

/** A UnityEvent calling one of the type's methods. */
export interface AssetEventUsage {
  method: string
  path: string
  line: number
  kind: 'scene' | 'prefab' | 'asset'
  object: string
  bytes: number
}

export interface TypeAssetUsages {
  name: string
  /** Derives from a script base class, or is used, so “not used” is worth saying. */
  script: boolean
  usages: AssetUsage[]
  events: AssetEventUsage[]
}

export interface AssetUsagesAnswer {
  types: TypeAssetUsages[]
  files: number
  /** Unity scenes and prefabs skipped for being binary. */
  binary: number
  serialization: 'text' | 'mixed' | 'binary'
  scanMs: number
}

export interface UpdateInfo {
  version: string
  currentVersion: string
  notes: string | null
  date: string | null
}

/** Which version of a file an editor holds: `stamp` (size and time) for a cheap look, `hash` of its bytes to be sure. */
export interface DiskVersion {
  stamp: string
  hash: string
}

export interface OpenedFile {
  text: string
  bom: boolean
  version: DiskVersion
}

/** A file or folder moved or renamed, and whether its Unity or Voxear `.meta` went along. */
export interface Moved {
  from: string
  to: string
  meta: boolean
}

/** Why `writeFile` saved nothing. */
export interface SaveRefused {
  kind: 'changed' | 'deleted' | 'failed'
  message: string
}

/** Typed wrappers over the Rust commands in src-tauri/src. */
export const ipc = {
  listDir: (path: string) => invoke<DirEntry[]>('list_dir', { path }),
  readText: (path: string) => invoke<string>('read_text', { path }),
  writeText: (path: string, content: string) => invoke<void>('write_text', { path, content }),
  /** For editors: the text without a byte-order mark, whether it had one, and which version of the file it is. */
  readFile: (path: string) => invoke<OpenedFile>('read_file', { path }),
  /** Saves an editor's text; with `expected`, only if the file on disk is still that version (else a SaveRefused). */
  writeFile: (path: string, content: string, bom: boolean, expected: string | null) => invoke<DiskVersion>('write_file', { path, content, bom, expected }),
  diskStamps: (paths: string[]) => invoke<(string | null)[]>('disk_stamps', { paths }),
  createEntry: (path: string, isDir: boolean) => invoke<void>('create_entry', { path, isDir }),
  moveEntry: (from: string, to: string) => invoke<Moved>('move_entry', { from, to }),
  trashEntries: (paths: string[]) => invoke<string[]>('trash_entries', { paths }),
  createDir: (path: string) => invoke<void>('create_dir', { path }),
  pathState: (path: string) => invoke<'missing' | 'empty' | 'used'>('path_state', { path }),
  listFiles: (root: string) => invoke<string[]>('list_files', { root }),
  findTypeDefinitions: (root: string, names: string[], extensions: string[]) =>
    invoke<TypeLocation[]>('find_type_definitions', { root, names, extensions }),

  lspStart: (command: string, args: string[], root: string) => invoke<number>('lsp_start', { command, args, root }),
  lspSend: (id: number, message: string) => invoke<void>('lsp_send', { id, message }),
  lspStop: (id: number) => invoke<void>('lsp_stop', { id }),

  which: (program: string) => invoke<string | null>('which_program', { program }),
  openExternal: (url: string) => invoke<void>('open_external', { url }),
  openPath: (path: string) => invoke<void>('open_path', { path }),
  revealPath: (path: string) => invoke<void>('reveal_path', { path }),
  openInTerminal: (cwd: string, args: string[]) => invoke<void>('open_in_terminal', { cwd, args }),
  writeTemp: (name: string, content: string) => invoke<string>('write_temp', { name, content }),
  pluginsDir: () => invoke<string>('plugins_dir'),
  debuggersDir: () => invoke<string>('debuggers_dir'),
  bundledPath: (name: string) => invoke<string>('bundled_path', { name }),
  copyDir: (from: string, to: string) => invoke<void>('copy_dir', { from, to }),
  removeFile: (path: string) => invoke<void>('remove_file', { path }),
  appendLog: (line: string) => invoke<void>('append_log', { line }),
  copyText: (text: string) => invoke<void>('copy_text', { text }),
  pasteText: () => invoke<string>('paste_text'),
  runCommand: (id: number, commandLine: string, cwd?: string) => invoke<void>('run_command', { id, commandLine, cwd: cwd ?? null }),
  killCommand: (id: number) => invoke<void>('kill_command', { id }),
  refreshPath: () => invoke<void>('refresh_path'),
  searchProject: (options: SearchOptions) => invoke<SearchResult>('search_project', { options }),
  /** What Replace in Files would do; open files are searched in the `editors` texts given rather than on disk. */
  replacePreview: (options: SearchOptions, replacement: string, editors: EditorText[]) =>
    invoke<ReplacePreview>('replace_preview', { options, replacement, editors }),
  /** Makes the picked replacements in files that aren't open, leaving out any that changed since the preview. */
  replaceInFiles: (options: SearchOptions, replacement: string, files: ReplaceChoice[]) =>
    invoke<ReplaceDone[]>('replace_in_files', { options, replacement, files }),
  indexSymbols: (root: string) => invoke<IndexedSymbol[]>('index_symbols', { root }),
  /** Where a Unity or Voxear project's scenes, prefabs and assets use the types (src-tauri/src/asset_usages). */
  assetUsages: (query: AssetUsagesQuery) => invoke<AssetUsagesAnswer>('asset_usages', { query }),
  listReleases: () => invoke<Release[]>('list_releases'),
  checkUpdate: (tag?: string) => invoke<UpdateInfo | null>('check_update', { tag: tag ?? null }),
  downloadUpdate: () => invoke<void>('download_update'),
  installUpdate: () => invoke<void>('install_update'),
  startupArgs: () => invoke<OpenArgs>('startup_args'),
  /** A call on a running Voxear editor's or game's link; rejects with a VoxearFailure. */
  voxearCall: <T = unknown>(file: string, call: string, args?: Record<string, unknown>) => invoke<T>('voxear_call', { file, call, args: args ?? null }),
  voxearLink: (file: string) => invoke<VoxearLinkAbout | null>('voxear_link', { file }),
  voxearEngine: (root: string, chosen: string | null) => invoke<VoxearEngine | null>('voxear_engine', { root, chosen }),
  /** Listens for Claude Code with these folders open (or updates them); the port, or null when Claude Code isn't installed. */
  claudeCodeStart: (folders: string[]) => invoke<number | null>('claude_code_start', { folders }),
  claudeCodeStop: () => invoke<void>('claude_code_stop'),
  claudeCodeReply: (call: number, result: unknown) => invoke<void>('claude_code_reply', { call, result }),
  claudeCodeNotify: (method: string, params: unknown) => invoke<void>('claude_code_notify', { method, params })
}
