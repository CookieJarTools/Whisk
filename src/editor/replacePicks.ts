import type { ChangeSpec, Text } from '@codemirror/state'
import type { FileReplacements, ReplaceMatch } from '../lib/ipc'
import type { Conflict } from './diskState'

/**
 * The bookkeeping behind a Replace in Files preview: which matches are picked
 * (all of them to start with; unticking a match or a file leaves it out), how
 * many that comes to, and the picked replacements as editor changes or as a
 * whole file's text after.
 */

/** The matches left out, as `path` + NUL + index keys. */
export type LeftOut = ReadonlySet<string>

const keyOf = (path: string, index: number) => `${path}\0${index}`

export const isPicked = (left: LeftOut, path: string, index: number) => !left.has(keyOf(path, index))

export function pickedIndices(left: LeftOut, file: FileReplacements): number[] {
  return file.matches.flatMap((_, i) => (isPicked(left, file.path, i) ? [i] : []))
}

export type FilePick = 'all' | 'some' | 'none'

export function filePick(left: LeftOut, file: FileReplacements): FilePick {
  const picked = pickedIndices(left, file).length
  return picked === 0 ? 'none' : picked === file.matches.length ? 'all' : 'some'
}

export function pickMatch(left: LeftOut, path: string, index: number, on: boolean): LeftOut {
  const next = new Set(left)
  if (on) next.delete(keyOf(path, index))
  else next.add(keyOf(path, index))
  return next
}

/** Picks or leaves out every match in a file. */
export function pickFile(left: LeftOut, file: FileReplacements, on: boolean): LeftOut {
  const next = new Set(left)
  file.matches.forEach((_, i) => (on ? next.delete(keyOf(file.path, i)) : next.add(keyOf(file.path, i))))
  return next
}

/** How many matches would be replaced in how many files, not counting files that can't be changed now. */
export function pickedCount(left: LeftOut, files: FileReplacements[], blocked: (file: FileReplacements) => boolean = () => false) {
  let matches = 0
  let changed = 0
  for (const file of files) {
    const picked = blocked(file) ? 0 : pickedIndices(left, file).length
    matches += picked
    if (picked) changed++
  }
  return { matches, files: changed }
}

/** The picked replacements as changes to an editor's text, or null if it doesn't hold the matched text there. */
export function editorChanges(doc: Text, matches: ReplaceMatch[], picked: number[]): ChangeSpec[] | null {
  const changes: ChangeSpec[] = []
  for (const i of picked) {
    const m = matches[i]
    if (m.line > doc.lines) return null
    const from = doc.line(m.line).from + m.col
    const to = from + m.len
    if (to > doc.line(m.line).to || doc.sliceString(from, to) !== m.found) return null
    changes.push({ from, to, insert: m.replacement })
  }
  return changes
}

/** A file's text with the picked replacements made, line endings and all, for showing it before and after. */
export function textAfter(text: string, matches: ReplaceMatch[], picked: number[]): string {
  const lines = text.split('\n')
  // Last first, so the columns of the ones before stay put.
  const order = [...picked].sort((a, b) => matches[b].line - matches[a].line || matches[b].col - matches[a].col)
  for (const i of order) {
    const m = matches[i]
    const line = lines[m.line - 1]
    lines[m.line - 1] = line.slice(0, m.col) + m.replacement + line.slice(m.col + m.len)
  }
  return lines.join('\n')
}

/**
 * Why a file open in an editor is left out, or null when its replacements can go in: it's in conflict with the disk,
 * or the editor no longer holds the text its matches were found in (`unchanged`).
 */
export function editorLeftOut(conflict: Conflict | null, unchanged: boolean): string | null {
  if (conflict === 'changed') return 'changed on disk while it had unsaved changes here'
  if (conflict === 'deleted') return 'was deleted on disk'
  return unchanged ? null : 'changed since the preview'
}

export const counted = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export interface LeftOutFile {
  path: string
  reason: string
}

const LEFT_OUT_SHOWN = 5

/** The toast after replacing: how many replacements went into how many files, and which files were left out and why. */
export function replaceSummary(replaced: number, files: number, leftOut: LeftOutFile[], name: (path: string) => string): string {
  const done = replaced ? `Replaced ${counted(replaced, 'match', 'matches')} in ${counted(files, 'file')}.` : 'Nothing was replaced.'
  if (!leftOut.length) return done
  const listed = leftOut.slice(0, LEFT_OUT_SHOWN).map((f) => `${name(f.path)} ${f.reason}`)
  const more = leftOut.length > LEFT_OUT_SHOWN ? `, and ${counted(leftOut.length - LEFT_OUT_SHOWN, 'more file')}` : ''
  return `${done} Left out: ${listed.join('; ')}${more}.`
}
