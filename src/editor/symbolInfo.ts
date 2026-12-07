import type { EditorState } from '@codemirror/state'
import type { Diagnostic } from '@codemirror/lint'
import type { ProblemInfo, SymbolInfo } from '../plugins/api'
import { languageFor } from '../lib/languages'
import { relativePath } from '../lib/paths'
import { useStore } from '../store/store'
import { scopeField, symbolForActions, type CodeSymbol } from './scopes'

/** A problem's declaration is shown whole up to this many lines; past it, just the lines around the problem. */
const WHOLE_DECLARATION_LINES = 60
const LINES_AROUND = 10

const FENCES: Record<string, string> = {
  typescriptreact: 'tsx',
  javascriptreact: 'jsx',
  shellscript: 'sh',
  plaintext: ''
}

export function fenceFor(path: string): string {
  const id = languageFor(path).lspId
  return FENCES[id] ?? id
}

export function toSymbolInfo(state: EditorState, path: string, symbol: CodeSymbol): SymbolInfo {
  const containers: string[] = []
  for (let p = symbol.parent; p; p = p.parent) containers.unshift(p.name)
  return {
    name: symbol.name,
    kind: symbol.kind,
    path,
    relativePath: relativePath(useStore.getState().root, path),
    language: languageFor(path).label,
    fence: fenceFor(path),
    startLine: state.doc.lineAt(symbol.from).number,
    endLine: symbol.block.closeLine,
    text: state.doc.sliceString(symbol.from, symbol.to),
    header: symbol.header,
    containers
  }
}

export function toProblemInfo(state: EditorState, path: string, diagnostic: Diagnostic & { lsp?: unknown }, from: number): ProblemInfo {
  const doc = state.doc
  const line = doc.lineAt(Math.min(from, doc.length))
  const scope = state.field(scopeField, false)
  const found = scope ? symbolForActions(scope.symbols, line.from) : null
  const symbol = found ? toSymbolInfo(state, path, found) : null
  const short = symbol && symbol.endLine - symbol.startLine < WHOLE_DECLARATION_LINES
  const startLine = short ? symbol.startLine : Math.max(1, line.number - LINES_AROUND)
  const endLine = short ? symbol.endLine : Math.min(doc.lines, line.number + LINES_AROUND)
  const code = (diagnostic.lsp as { code?: unknown } | undefined)?.code
  return {
    message: diagnostic.message,
    severity: diagnostic.severity,
    source: diagnostic.source ?? '',
    ...(code !== undefined && code !== null && { code: String(code) }),
    path,
    relativePath: relativePath(useStore.getState().root, path),
    language: languageFor(path).label,
    fence: fenceFor(path),
    line: line.number,
    column: from - line.from + 1,
    lineText: line.text,
    symbol,
    excerpt: { startLine, endLine, text: doc.sliceString(doc.line(startLine).from, doc.line(endLine).to) }
  }
}
