import type { Text } from '@codemirror/state'
import { dominantLineEnding } from '../editor/lineEnding'

/**
 * The shapes Claude Code's IDE tools answer with, as its VS Code extension
 * answers them. Lines and characters are 0-based, characters in UTF-16 units.
 */

/** An MCP tool result. Claude Code reads the text parts, some of them as JSON. */
export interface ToolResult {
  content: { type: 'text'; text: string }[]
  isError?: boolean
}

export const textResult = (...texts: string[]): ToolResult => ({ content: texts.map((text) => ({ type: 'text' as const, text })) })
export const jsonResult = (value: unknown): ToolResult => textResult(JSON.stringify(value))
export const errorResult = (message: string): ToolResult => ({ ...textResult(message), isError: true })

/** What openDiff answers when the user accepts: the contents to write, which Claude Code then writes. */
export const acceptedResult = (contents: string) => textResult('FILE_SAVED', contents)
export const rejectedResult = (tabName: string) => textResult('DIFF_REJECTED', tabName)

/**
 * `file://` and the path as it is. Claude Code sends `file://<path>` unescaped and
 * compares what comes back the same way, so `%20` for a space would never match.
 */
export function fileUri(path: string): string {
  const forward = path.replace(/\\/g, '/')
  return forward.startsWith('/') ? `file://${forward}` : `file:///${forward}`
}

/** The path in a `file://` URI, whether it's escaped or not. */
export function pathFromUri(uri: string): string {
  let path = uri.replace(/^file:\/\//i, '')
  if (/%[0-9A-Fa-f]{2}/.test(path)) {
    try {
      path = decodeURIComponent(path)
    } catch {
      // A literal % in the name.
    }
  }
  return /^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path
}

export interface Position {
  line: number
  character: number
}

export function toPosition(doc: Text, pos: number): Position {
  const line = doc.lineAt(Math.max(0, Math.min(pos, doc.length)))
  return { line: line.number - 1, character: Math.min(pos, doc.length) - line.from }
}

export interface SelectionParams {
  text: string
  filePath: string
  fileUrl: string
  selection: { start: Position; end: Position; isEmpty: boolean }
}

/** A selection as `selection_changed` and getCurrentSelection describe it. Empty means "the file I'm in". */
export function selectionParams(doc: Text, path: string, from: number, to: number): SelectionParams {
  return {
    text: doc.sliceString(from, to),
    filePath: path,
    fileUrl: fileUri(path),
    selection: { start: toPosition(doc, from), end: toPosition(doc, to), isEmpty: from === to }
  }
}

/** `at_mentioned`'s lines: the ones the selection touches, without a last line it only reaches the start of. */
export function mentionedLines(doc: Text, from: number, to: number): { lineStart: number; lineEnd: number } | null {
  if (from === to) return null
  const start = doc.lineAt(from).number - 1
  const end = doc.lineAt(to)
  return { lineStart: start, lineEnd: Math.max(start, (to === end.from ? end.number - 1 : end.number) - 1) }
}

export interface DiagnosticLike {
  from: number
  to: number
  severity: 'error' | 'warning' | 'info' | 'hint'
  message: string
  source?: string
  code?: unknown
}

const SEVERITY = { error: 'Error', warning: 'Warning', info: 'Info', hint: 'Hint' } as const

export function toClaudeDiagnostic(doc: Text, d: DiagnosticLike) {
  return {
    message: d.message,
    severity: SEVERITY[d.severity] ?? 'Error',
    range: { start: toPosition(doc, d.from), end: toPosition(doc, d.to) },
    ...(d.source && { source: d.source }),
    ...(d.code !== undefined && d.code !== null && { code: String(d.code) })
  }
}

/** openFile's selection: from `startText` to the end of the `endText` after it, or of its line. */
export function findTextRange(text: string, startText: string, endText?: string, toEndOfLine = false): { from: number; to: number } | null {
  const from = text.indexOf(startText)
  if (from < 0) return null
  let to = from + startText.length
  if (endText) {
    const end = text.indexOf(endText, from)
    if (end >= 0) to = Math.max(to, end + endText.length)
  }
  if (toEndOfLine) {
    const lineEnd = text.indexOf('\n', to)
    to = lineEnd < 0 ? text.length : lineEnd
  }
  return { from, to }
}

/**
 * What to hand back for an accepted proposal. The editor shows `right` with plain
 * line feeds, so unless the user changed it, Claude Code's own text goes back as
 * it came; a changed one gets the proposal's line endings.
 */
export function acceptedContents(proposed: string, right: string): string {
  if (right === proposed.replace(/\r\n/g, '\n')) return proposed
  return dominantLineEnding(proposed) === '\r\n' ? right.replace(/\r?\n/g, '\r\n') : right
}
