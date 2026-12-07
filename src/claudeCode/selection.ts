import type { EditorView } from '@codemirror/view'
import { useStore } from '../store/store'
import { getView } from '../editor/views'
import { selectionParams, type SelectionParams } from './protocol'

/**
 * Where the selection is, for Claude Code: it shows "⧉ 3 lines selected" and
 * sends the selected text (or, with nothing selected, which file you're in)
 * along with the next prompt.
 */

/** Sent once the selection has stayed put this long. */
const SETTLE_MS = 150

let latest: SelectionParams | null = null
let lastSent = ''
let timer = 0
let send: ((params: SelectionParams) => void) | null = null

export const latestSelection = () => latest

export function selectionOf(view: EditorView, path: string): SelectionParams {
  const { from, to } = view.state.selection.main
  return selectionParams(view.state.doc, path, from, to)
}

function check() {
  const path = useStore.getState().active
  const view = getView(path)
  if (!view || !path) return
  latest = selectionOf(view, path)
  const key = JSON.stringify(latest)
  if (key === lastSent || !send) return
  lastSent = key
  send(latest)
}

function schedule(delay: number) {
  clearTimeout(timer)
  timer = window.setTimeout(check, delay)
}

/** Calls `onChange` with the selection each time it settles somewhere new. */
export function trackSelection(onChange: (params: SelectionParams) => void) {
  send = onChange
  useStore.subscribe((s, prev) => {
    // The cursor info changes with every selection change in the active editor.
    if (s.cursor !== prev.cursor || s.active !== prev.active) schedule(SETTLE_MS)
  })
}

/** Sends the selection again even if it hasn't moved, for a server that just started. */
export function resendSelection() {
  lastSent = ''
  schedule(0)
}
