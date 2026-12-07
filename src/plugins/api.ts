/**
 * The plugin API. A plugin is a module whose default export is an `IdePlugin`.
 * Built-in plugins live in src/plugins; user plugins are loaded from
 * `~/.whisk/plugins/<name>/plugin.js` at startup.
 */

import type { SymbolKind } from '../editor/scopes'

export type { SymbolKind }

export interface SymbolInfo {
  name: string
  kind: SymbolKind
  /** Absolute path of the file it's in. */
  path: string
  /** Path relative to the open folder. */
  relativePath: string
  /** Display name of the language, e.g. `C#`. */
  language: string
  /** Fence tag for Markdown code blocks, e.g. `csharp`. */
  fence: string
  /** 1-based, inclusive. */
  startLine: number
  endLine: number
  /** Full source of the declaration, attributes and doc comments included. */
  text: string
  header: string
  /** Chain of enclosing declarations, outermost first, e.g. `['Game', 'Player']`. */
  containers: string[]
}

export interface ContextItem {
  title: string
  /** Where it came from, e.g. `Scripts/Player.cs:12`. */
  source: string
  fence: string
  text: string
}

export interface SymbolAction {
  id: string
  /** Short label shown in the lens row above declarations. */
  label: string
  /** Longer label for menus; defaults to `label`. */
  title?: string
  /** Which kinds of declaration get this action. Defaults to methods, functions and types. */
  kinds?: SymbolKind[]
  /** Narrows it further, e.g. to methods with a [Test] attribute. Keep it cheap: it runs as you type. */
  when?(symbol: SymbolMatch): boolean
  /** A label that changes, such as a count, in place of `label`; null leaves the action out. Keep it cheap too. */
  labelFor?(symbol: SymbolMatch): string | null
  run(symbol: SymbolInfo, ide: IdeApi): void | Promise<void>
}

/** What `when` gets to decide with. */
export interface SymbolMatch {
  name: string
  kind: SymbolKind
  path: string
  /** From the first attribute or doc comment down to the end of the header line. */
  declaration: string
  /** Enclosing declarations, outermost first. */
  containers: string[]
}

/** An error or warning in a file, from a language server or Whisk's own checks. */
export interface ProblemInfo {
  message: string
  severity: 'error' | 'warning' | 'info' | 'hint'
  /** Who reported it: the language server's name for itself, or `whisk` for Whisk's checks. */
  source: string
  /** The checker's code for it, e.g. `CS0103`, if it has one. */
  code?: string
  path: string
  relativePath: string
  language: string
  fence: string
  /** 1-based. */
  line: number
  column: number
  /** The text of the line it's on. */
  lineText: string
  /** The declaration it's in: the method or function, or failing that the type. */
  symbol: SymbolInfo | null
  /** The code to show with it: the whole declaration if that's short, otherwise the lines around it. Lines are 1-based. */
  excerpt: { startLine: number; endLine: number; text: string }
}

/** An entry in the Alt+Enter menu on a problem. */
export interface ProblemAction {
  id: string
  /** Can depend on the problem, e.g. to say “error” or “warning”. */
  label: string | ((problem: ProblemInfo) => string)
  run(problem: ProblemInfo, ide: IdeApi): void | Promise<void>
}

export interface CommandDef {
  id: string
  title: string
  /** Default shortcuts, e.g. ['Ctrl+Alt+A']. Users can rebind them in Settings › Keymap. */
  keys?: string[]
  run(ide: IdeApi): void | Promise<void>
}

export interface IdeApi {
  workspace: {
    root(): string | null
    readFile(path: string): Promise<string>
    /** Where the named types are declared (uses a text search over source files). */
    findTypes(names: string[]): Promise<{ name: string; path: string; line: number }[]>
  }
  editor: {
    activePath(): string | null
    selectedText(): string
    /** The declaration around the cursor in the active editor. */
    symbolAtCursor(): SymbolInfo | null
  }
  context: {
    /** Related code for a declaration: members of its containing type and the types it uses. */
    forSymbol(symbol: SymbolInfo): Promise<ContextItem[]>
  }
  ui: {
    toast(message: string, kind?: 'info' | 'success' | 'error'): void
    copy(text: string): Promise<void>
  }
  shell: {
    openUrl(url: string): Promise<void>
    which(program: string): Promise<string | null>
    /** Opens a terminal in Whisk's bottom panel, in `cwd`, running `args` (program first). */
    runInTerminal(cwd: string, args: string[]): Promise<void>
    /** Writes a scratch file to the temp folder and returns its path. */
    writeTemp(name: string, content: string): Promise<string>
  }
  settings: {
    get<T>(key: string, fallback: T): T
    set<T>(key: string, value: T): void
  }
}

export interface PluginContext extends IdeApi {
  registerSymbolAction(action: SymbolAction): void
  registerProblemAction(action: ProblemAction): void
  registerCommand(command: CommandDef): void
}

export interface IdePlugin {
  id: string
  name: string
  activate(ctx: PluginContext): void | Promise<void>
}
