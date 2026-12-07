import { create } from 'zustand'
import { isolateHistory } from '@codemirror/commands'
import type { Text } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { ipc, type EditorText, type FileReplacements, type ReplaceChoice, type ReplaceDone, type SearchOptions } from '../lib/ipc'
import { baseName } from '../lib/paths'
import { useStore } from '../store/store'
import { usePanel, type PanelView } from '../store/panel'
import { refreshGit } from '../git/store'
import { getView, isDirty } from './views'
import { conflictOf, diskInfo, diskKey, type Conflict } from './diskState'
import {
  editorChanges,
  editorLeftOut,
  pickedIndices,
  pickFile,
  pickMatch,
  replaceSummary,
  textAfter,
  type LeftOut,
  type LeftOutFile
} from './replacePicks'

/**
 * Replace in Files. Rust finds the matches and works out each replacement, in
 * the editor's text for files open here (which may hold unsaved changes) and on
 * disk for the rest. The preview in the bottom panel lists them all; the picked
 * ones then go into open files through their editor, one undoable step per
 * file, saved the usual way, and into the others from Rust, which leaves out a
 * file that changed since the preview rather than replace at stale places.
 */

export interface ReplaceSession {
  options: SearchOptions
  replacement: string
  files: FileReplacements[]
  truncated: boolean
  /** The editor text each open file's matches were found in, by `diskKey`. */
  docs: Map<string, Text>
  leftOut: LeftOut
  applying: boolean
}

export const useReplace = create<{ session: ReplaceSession | null }>(() => ({ session: null }))

export interface FoundReplacements {
  files: FileReplacements[]
  truncated: boolean
  docs: Map<string, Text>
}

/** What a replace would do now: for Find in Files as you type, and for the preview. */
export async function findReplacements(options: SearchOptions, replacement: string): Promise<FoundReplacements> {
  const docs = new Map<string, Text>()
  const editors: EditorText[] = []
  for (const tab of useStore.getState().tabs) {
    const view = tab.diff ? null : getView(tab.path)
    if (!view || docs.has(diskKey(tab.path))) continue
    docs.set(diskKey(tab.path), view.state.doc)
    editors.push({ path: tab.path, text: view.state.doc.toString() })
  }
  const found = await ipc.replacePreview(options, replacement, editors)
  return { ...found, docs }
}

/** The bottom panel as it was before the preview took it over, to put back afterwards. */
let panelBefore: { open: boolean; view: PanelView } = { open: false, view: 'terminal' }

export function openReplacePreview(found: FoundReplacements, options: SearchOptions, replacement: string) {
  const { open, view } = usePanel.getState()
  if (view !== 'replace') panelBefore = { open, view }
  useReplace.setState({ session: { ...found, options, replacement, leftOut: new Set(), applying: false } })
  usePanel.getState().show('replace')
}

export function closeReplacePreview() {
  useReplace.setState({ session: null })
  const panel = usePanel.getState()
  if (panel.view === 'replace') usePanel.setState({ open: panel.open && panelBefore.open, view: panelBefore.view })
}

function updateSession(change: (session: ReplaceSession) => Partial<ReplaceSession>) {
  const session = useReplace.getState().session
  if (session) useReplace.setState({ session: { ...session, ...change(session) } })
}

export const setMatchPicked = (path: string, index: number, on: boolean) =>
  updateSession((s) => ({ leftOut: pickMatch(s.leftOut, path, index, on) }))

export const setFilePicked = (file: FileReplacements, on: boolean) => updateSession((s) => ({ leftOut: pickFile(s.leftOut, file, on) }))

/** The conflict with the disk an open file is in, which keeps its matches out, for the preview to show. */
export const blockedBy = (file: FileReplacements, conflicts: Record<string, Conflict>): Conflict | null => conflicts[diskKey(file.path)] ?? null

/** Opens a file's whole text side by side: as it is, and with the picked replacements made. */
export async function showReplaceDiff(file: FileReplacements) {
  const session = useReplace.getState().session
  if (!session) return
  const name = baseName(file.path)
  let before = file.hash === null ? (session.docs.get(diskKey(file.path))?.toString() ?? null) : null
  if (file.hash !== null) {
    const onDisk = await ipc.readFile(file.path).catch(() => null)
    if (onDisk && onDisk.version.hash !== file.hash) {
      return useStore.getState().toast(`${name} changed on disk since the preview. Preview again to see what would change.`)
    }
    before = onDisk?.text ?? null
  }
  if (before === null) return useStore.getState().toast(`Whisk couldn’t read ${name}.`, 'error')
  useStore.getState().openDiff(`replace:${file.path}`, `${name} (replace)`, {
    leftTitle: `${name} · now`,
    left: before,
    rightTitle: `${name} · after replacing`,
    right: textAfter(before, file.matches, pickedIndices(session.leftOut, file)),
    path: file.path
  })
}

/**
 * Whether an open file's editor still holds the text its matches were found in: the same text, or for a file that
 * was opened after the preview (from it, say), just the version on disk that was searched.
 */
function holdsPreviewedText(session: ReplaceSession, file: FileReplacements, view: EditorView): boolean {
  if (file.hash !== null) return !isDirty(file.path, view.state.doc) && diskInfo(file.path)?.version.hash === file.hash
  const previewed = session.docs.get(diskKey(file.path))
  return !!previewed && view.state.doc.eq(previewed)
}

/** Makes the picked replacements, then says how many went into how many files and which files were left out. */
export async function applyReplace() {
  const session = useReplace.getState().session
  if (!session || session.applying) return
  updateSession(() => ({ applying: true }))
  const leftOut: LeftOutFile[] = []
  const onDisk: ReplaceChoice[] = []
  let replaced = 0
  let changed = 0
  for (const file of session.files) {
    const picked = pickedIndices(session.leftOut, file)
    if (!picked.length) continue
    const view = getView(file.path)
    if (!view) {
      if (file.hash !== null) onDisk.push({ path: file.path, hash: file.hash, picked })
      else leftOut.push({ path: file.path, reason: 'was closed since the preview' })
      continue
    }
    const changes = editorChanges(view.state.doc, file.matches, picked)
    const reason = editorLeftOut(conflictOf(file.path), holdsPreviewedText(session, file, view) && !!changes)
    if (reason) {
      leftOut.push({ path: file.path, reason })
      continue
    }
    view.dispatch({ changes: changes!, userEvent: 'input.replace.all', annotations: isolateHistory.of('full') })
    replaced += picked.length
    changed++
  }

  const written: ReplaceDone[] = onDisk.length
    ? await ipc
        .replaceInFiles(session.options, session.replacement, onDisk)
        .catch((e) => onDisk.map(({ path }) => ({ path, replaced: 0, leftOut: `couldn’t be changed: ${e}` })))
    : []
  for (const done of written) {
    if (done.leftOut) leftOut.push({ path: done.path, reason: done.leftOut })
    else if (done.replaced) {
      replaced += done.replaced
      changed++
    }
  }
  if (written.some((d) => d.replaced)) void refreshGit()

  closeReplacePreview()
  useStore.getState().toast(replaceSummary(replaced, changed, leftOut, baseName), leftOut.length ? 'error' : 'success')
}
