import type { EditorView } from '@codemirror/view'
import type { AssetEventUsage, AssetUsage } from '../lib/ipc'
import { baseName } from '../lib/paths'
import { useStore } from '../store/store'
import { showUsagesPopup, type Usage } from '../components/UsagesPopup'
import { eventText, usageText, valueText, type FieldValue } from './labels'

/** Asset usages as rows of the usages popup, which open the asset at the object. */

/** Bigger scenes are slow to open and no use in an editor. */
const MAX_OPEN_BYTES = 20_000_000

function row(path: string, line: number, bytes: number, text: string): Usage {
  const tooBig = () =>
    useStore.getState().toast(`${baseName(path)} is ${Math.round(bytes / 1_000_000)} MB, too big to open in Whisk. ${text} is on line ${line}.`)
  return { path, line, col: 0, len: 0, text, open: bytes > MAX_OPEN_BYTES ? tooBig : undefined }
}

export const usageRows = (usages: AssetUsage[]) => usages.map((u) => row(u.path, u.line, u.bytes, usageText(u)))
export const valueRows = (values: FieldValue[]) => values.map((v) => row(v.usage.path, v.field.line, v.usage.bytes, valueText(v)))
export const eventRows = (events: AssetEventUsage[]) => events.map((e) => row(e.path, e.line, e.bytes, eventText(e)))

/** Shows rows under a point in the editor, such as a lens or a hint. */
export function showRows(view: EditorView, at: { x: number; y: number }, title: string, items: Usage[], note?: string) {
  showUsagesPopup({ ...at, title, items, approximate: false, note, returnFocus: () => view.focus() })
}

/** Under the start of a 1-based line. */
export function belowLine(view: EditorView, line: number): { x: number; y: number } {
  const pos = view.state.doc.line(Math.min(Math.max(line, 1), view.state.doc.lines)).from
  const coords = view.coordsAtPos(pos)
  return coords ? { x: coords.left, y: coords.bottom + 4 } : { x: 200, y: 200 }
}
