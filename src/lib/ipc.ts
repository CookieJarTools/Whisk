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

/** Typed wrappers over the Rust commands in src-tauri/src. */
export const ipc = {
  listDir: (path: string) => invoke<DirEntry[]>('list_dir', { path }),
  readText: (path: string) => invoke<string>('read_text', { path }),
  writeText: (path: string, content: string) => invoke<void>('write_text', { path, content }),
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
  voxearEngine: (root: string, chosen: string | null) => invoke<VoxearEngine | null>('voxear_engine', { root, chosen })
}
