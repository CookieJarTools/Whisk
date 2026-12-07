import type { EditorState } from '@codemirror/state'
import { create } from 'zustand'
import { useStore } from '../store/store'

/**
 * Watches: expressions evaluated in the selected frame whenever the program
 * stops or another frame is picked. Kept per project, like breakpoints; the
 * values are the debug session's (see session.ts).
 */

export const useWatches = create<{ expressions: string[] }>(() => ({ expressions: [] }))

const storageKey = (root: string) => `whisk.watches.${root.replace(/\\/g, '/').toLowerCase()}`

function save(expressions: string[]) {
  useWatches.setState({ expressions })
  const root = useStore.getState().root
  if (!root) return
  try {
    localStorage.setItem(storageKey(root), JSON.stringify(expressions))
  } catch {
    // Not remembered between sessions; they still work now.
  }
}

function load(root: string | null) {
  let expressions: string[] = []
  try {
    const stored: unknown = root ? JSON.parse(localStorage.getItem(storageKey(root)) ?? '[]') : []
    if (Array.isArray(stored)) expressions = stored.filter((e): e is string => typeof e === 'string' && e.trim() !== '')
  } catch {
    expressions = []
  }
  useWatches.setState({ expressions })
}

/** Newlines and runs of spaces are folded, as an expression from a selection can span lines. */
const tidy = (expression: string) => expression.trim().replace(/\s+/g, ' ')

export function addWatch(expression: string) {
  const e = tidy(expression)
  const { expressions } = useWatches.getState()
  if (e && !expressions.includes(e)) save([...expressions, e])
}

/** Changes a watch's expression; an empty one removes it. */
export function editWatch(index: number, expression: string) {
  const e = tidy(expression)
  const { expressions } = useWatches.getState()
  if (!e) return removeWatch(index)
  if (expressions[index] === e) return
  save(expressions.map((x, i) => (i === index ? e : x)).filter((x, i, all) => all.indexOf(x) === i))
}

export function removeWatch(index: number) {
  save(useWatches.getState().expressions.filter((_, i) => i !== index))
}

export function clearWatches() {
  save([])
}

/** The expression at a position: a name and any member access to its left (player.health), as debuggers expect. */
export function expressionAt(state: EditorState, pos: number): { from: number; to: number; text: string } | null {
  const word = state.wordAt(pos)
  if (!word) return null
  let from = word.from
  while (from > 0 && /[\w.]/.test(state.sliceDoc(from - 1, from))) from--
  const text = state.sliceDoc(from, word.to).replace(/^\.+/, '')
  return text ? { from, to: word.to, text } : null
}

let installed = false

export function installWatches() {
  if (installed) return
  installed = true
  let root = useStore.getState().root
  load(root)
  useStore.subscribe((s) => {
    if (s.root === root) return
    root = s.root
    load(root)
  })
}
