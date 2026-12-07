import type { EditorView } from '@codemirror/view'
import { LSPPlugin, renameSymbol } from '@codemirror/lsp-client'
import { ipc, type OpenedFile, type SaveRefused } from '../lib/ipc'
import { baseName } from '../lib/paths'
import { useStore } from '../store/store'
import { markSaved, getView, isDirty } from './views'
import { conflictOf, diskInfo, rememberDisk, setConflict, whileBusy, type Conflict } from './diskState'
import { lineEnding } from './lineEnding'
import { useSettings } from '../store/settings'
import { formatView } from '../lsp/edits'

const saveListeners = new Set<(path: string) => void>()

/** Called after any file is saved from an editor. */
export function onFileSaved(listener: (path: string) => void) {
  saveListeners.add(listener)
}

const isRefused = (e: unknown): e is SaveRefused => !!e && typeof e === 'object' && 'kind' in e && 'message' in e

export const conflictText = (path: string, conflict: Conflict) =>
  conflict === 'changed'
    ? `${baseName(path)} changed on disk while it had unsaved changes here. Whisk won’t save over it until you choose what to keep, in the bar above the editor.`
    : `${baseName(path)} was deleted on disk. Whisk won’t save it again unless you choose to, in the bar above the editor.`

/**
 * Saves an open file. `format` reformats it first when format on save is on (Ctrl+S, not auto save). A file that
 * changed or went on disk since Whisk read it isn't saved over, unless `force` (the user chose to keep theirs).
 */
export async function saveFile(path: string, { format = false, force = false } = {}) {
  const view = getView(path)
  if (!view) return
  const conflict = conflictOf(path)
  if (conflict && !force) return useStore.getState().toast(conflictText(path, conflict))
  if (format && useSettings.getState().formatOnSave) await formatView(view)
  const doc = view.state.doc
  const info = diskInfo(path)
  const bom = info?.bom ?? false
  await whileBusy(path, async () => {
    try {
      const version = await ipc.writeFile(path, doc.sliceString(0, doc.length, view.state.facet(lineEnding)), bom, force ? null : (info?.version.hash ?? null))
      rememberDisk(path, { bom, version })
      setConflict(path, null)
      markSaved(path, doc)
      // Typing while it saved leaves it unsaved.
      useStore.getState().setDirty(path, isDirty(path, view.state.doc))
      saveListeners.forEach((listener) => listener(path))
    } catch (e) {
      if (isRefused(e) && e.kind !== 'failed') {
        setConflict(path, e.kind)
        useStore.getState().toast(conflictText(path, e.kind))
      } else useStore.getState().toast(isRefused(e) ? e.message : String(e), 'error')
    }
  })
}

/**
 * Shows a file's text from disk in its editor, as saved. Only the part that differs is replaced, so the cursor and
 * scroll position stay put, and undo can bring back what was there.
 */
export function showDiskText(path: string, file: OpenedFile) {
  const view = getView(path)
  if (!view) return
  const next = view.state.toText(file.text).toString()
  const current = view.state.doc.toString()
  if (next !== current) {
    let start = 0
    while (start < current.length && start < next.length && current[start] === next[start]) start++
    let end = 0
    while (end < current.length - start && end < next.length - start && current[current.length - 1 - end] === next[next.length - 1 - end]) end++
    view.dispatch({ changes: { from: start, to: current.length - end, insert: next.slice(start, next.length - end) }, userEvent: 'reload' })
  }
  markSaved(path, view.state.doc)
  useStore.getState().setDirty(path, false)
  rememberDisk(path, file)
  setConflict(path, null)
}

/**
 * Shows what's on disk in an open file's editor, after something changed the file (a git rollback, pull or branch
 * switch, another program), or when the user chooses the disk's version over unsaved changes.
 */
export async function reloadFromDisk(path: string) {
  if (!getView(path)) return
  await whileBusy(path, async () => {
    const file = await ipc.readFile(path).catch(() => null)
    if (file) showDiskText(path, file)
  })
}

export function hasLanguageServer(view: EditorView): boolean {
  return !!LSPPlugin.get(view)
}

export const rename = (view: EditorView) => hasLanguageServer(view) && renameSymbol(view)
