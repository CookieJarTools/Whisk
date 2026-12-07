import { RangeSet, StateEffect, StateField, type EditorState, type Extension } from '@codemirror/state'
import { Decoration, EditorView, gutter, GutterMarker, type DecorationSet } from '@codemirror/view'
import { create } from 'zustand'
import { useStore } from '../store/store'
import { allViews } from '../editor/views'
import { lensPath } from '../editor/codeLens'

/**
 * Breakpoints: a red dot in the gutter, toggled by clicking there or with the
 * keymap. They're kept per project and follow the code as you edit above them.
 * Alt-click or right-click one to give it a condition, a hit count or a log
 * message; one that logs without stopping is a logpoint, a diamond. While
 * paused, the current line is highlighted.
 */

export type HitMode = 'equal' | 'atLeast' | 'every'

/** Stop only on the Nth hit, from the Nth hit on, or on every Nth hit. */
export interface HitCount {
  mode: HitMode
  count: number
}

export interface Breakpoint {
  /** 1-based. */
  line: number
  condition?: string
  /** Counts only the hits where the condition holds. */
  hitCount?: HitCount
  /** Printed to the Debug console, with {expressions} filled in, instead of stopping. */
  logMessage?: string
  /** Stops after logging the message too. */
  suspend?: boolean
  /** Kept in the gutter but not sent to the debugger. */
  disabled?: boolean
}

interface BreakpointState {
  /** By file path (lower case, forward slashes). */
  byFile: Record<string, { path: string; points: Breakpoint[] }>
  /** Lines the debugger confirmed it can stop at, by file key. */
  verified: Record<string, number[]>
}

export const fileKey = (path: string) => path.replace(/\\/g, '/').toLowerCase()
const storageKey = (root: string) => `whisk.breakpoints.${fileKey(root)}`

export const useBreakpoints = create<BreakpointState>(() => ({ byFile: {}, verified: {} }))

function save() {
  const root = useStore.getState().root
  if (!root) return
  try {
    localStorage.setItem(storageKey(root), JSON.stringify(useBreakpoints.getState().byFile))
  } catch {
    // Not remembered between sessions; they still work now.
  }
}

function load(root: string | null) {
  let byFile: BreakpointState['byFile'] = {}
  try {
    byFile = root ? (JSON.parse(localStorage.getItem(storageKey(root)) ?? '{}') as BreakpointState['byFile']) : {}
  } catch {
    byFile = {}
  }
  useBreakpoints.setState({ byFile, verified: {} })
}

export function breakpointsIn(path: string): Breakpoint[] {
  return useBreakpoints.getState().byFile[fileKey(path)]?.points ?? []
}

export function setFileBreakpoints(path: string, points: Breakpoint[]) {
  const key = fileKey(path)
  const sorted = [...points].sort((a, b) => a.line - b.line)
  useBreakpoints.setState((s) => {
    const byFile = { ...s.byFile }
    if (sorted.length) byFile[key] = { path, points: sorted }
    else delete byFile[key]
    return { byFile }
  })
  save()
}

export function toggleBreakpoint(path: string, line: number) {
  const points = breakpointsIn(path)
  setFileBreakpoints(path, points.some((p) => p.line === line) ? points.filter((p) => p.line !== line) : [...points, { line }])
}

/** Replaces the breakpoint on a line, or removes it when `bp` is null. */
export function saveBreakpoint(path: string, line: number, bp: Omit<Breakpoint, 'line'> | null) {
  const points = breakpointsIn(path).filter((p) => p.line !== line)
  setFileBreakpoints(path, bp ? [...points, { ...bp, line }] : points)
}

export function clearAllBreakpoints() {
  useBreakpoints.setState({ byFile: {}, verified: {} })
  save()
}

/** A logpoint: prints its message and goes on. */
export const isLogpoint = (bp: Breakpoint) => !!bp.logMessage?.trim() && !bp.suspend

export function ordinal(n: number): string {
  const teen = n % 100 >= 11 && n % 100 <= 13
  const suffix = teen ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'
  return `${n}${suffix}`
}

function hitPhrase({ mode, count }: HitCount): string {
  if (mode === 'equal') return `on the ${ordinal(count)} hit`
  if (mode === 'atLeast') return `from the ${ordinal(count)} hit on`
  return count === 1 ? 'on every hit' : `on every ${ordinal(count)} hit`
}

/** What a breakpoint does, in a sentence: "Logs “hp is {hp}” when hp < 10, on every 2nd hit". */
export function describeBreakpoint(bp: Omit<Breakpoint, 'line'>): string {
  const log = bp.logMessage?.trim()
  if (bp.disabled) return log && !bp.suspend ? 'Disabled logpoint' : 'Disabled breakpoint'
  const condition = bp.condition?.trim()
  const action = log ? `Logs “${log}”${bp.suspend ? ' and stops' : ''}` : 'Stops'
  const when = condition ? ` when ${condition}` : ''
  const hit = bp.hitCount ? `${when ? ',' : ''} ${hitPhrase(bp.hitCount)}` : ''
  return when || hit || log ? `${action}${when}${hit}` : 'Stops here every time'
}

const sameHit = (a?: HitCount, b?: HitCount) => a?.mode === b?.mode && a?.count === b?.count

/** Whether two breakpoints do the same thing, wherever they are. */
export const sameSettings = (a: Breakpoint, b: Breakpoint) =>
  a.condition === b.condition && sameHit(a.hitCount, b.hitCount) && a.logMessage === b.logMessage && !!a.suspend === !!b.suspend && !!a.disabled === !!b.disabled

// ---- Editing one (the popup is components/BreakpointEditor.tsx) ----

export interface BreakpointEditing {
  path: string
  line: number
  /** Where the popup goes, in window coordinates: under the line, at the gutter. */
  x: number
  y: number
  /** The field to start in. */
  focus: 'condition' | 'log'
  /** The editor to give focus back to. */
  view: EditorView
}

export const useBreakpointEditor = create<{ editing: BreakpointEditing | null }>(() => ({ editing: null }))

/** Opens the breakpoint popup on a line, for the breakpoint there or a new one. */
export function editBreakpoint(view: EditorView, line: number, focus: BreakpointEditing['focus'] = 'condition') {
  const at = view.coordsAtPos(view.state.doc.line(line).from)
  const gutterBox = view.dom.querySelector('.cm-breakpoint-gutter')?.getBoundingClientRect()
  const box = view.dom.getBoundingClientRect()
  useBreakpointEditor.setState({
    editing: { path: view.state.facet(lensPath), line, x: gutterBox?.left ?? box.left, y: at ? at.bottom + 2 : box.top + 40, focus, view }
  })
}

/** Opens the breakpoint popup on the cursor's line (the keymap's action). */
export function editAtCursor(view: EditorView): boolean {
  editBreakpoint(view, view.state.doc.lineAt(view.state.selection.main.head).number)
  return true
}

// ---- In the editor ----

class BreakpointMarker extends GutterMarker {
  constructor(readonly bp: Breakpoint, readonly verified: boolean) {
    super()
  }
  eq(other: GutterMarker) {
    return other instanceof BreakpointMarker && sameSettings(other.bp, this.bp) && other.verified === this.verified
  }
  toDOM() {
    const bp = this.bp
    const dot = document.createElement('span')
    dot.className = `cm-bp${isLogpoint(bp) ? ' log' : ''}${bp.condition || bp.hitCount ? ' conditional' : ''}${bp.disabled ? ' disabled' : this.verified ? '' : ' unverified'}`
    dot.title = `${describeBreakpoint(bp)}\nAlt-click or right-click to edit`
    return dot
  }
}

class ExecMarker extends GutterMarker {
  toDOM() {
    const arrow = document.createElement('span')
    arrow.className = 'cm-exec-arrow'
    return arrow
  }
}

const setMarkers = StateEffect.define<{ points: Breakpoint[]; verified: number[] | null }>()
export const setExecLine = StateEffect.define<number | null>()

/** Breakpoint markers at line starts, moved along by edits. */
const markersField = StateField.define<RangeSet<BreakpointMarker>>({
  create: () => RangeSet.empty as RangeSet<BreakpointMarker>,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setMarkers)) {
        const doc = tr.state.doc
        const ranges = e.value.points
          .filter((p) => p.line >= 1 && p.line <= doc.lines)
          .map((p) => new BreakpointMarker(p, !e.value.verified || e.value.verified.includes(p.line)).range(doc.line(p.line).from))
        return RangeSet.of(ranges, true)
      }
    }
    return tr.docChanged ? value.map(tr.changes) : value
  }
})

const execField = StateField.define<number | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setExecLine)) return e.value
    return value !== null && tr.docChanged ? tr.changes.mapPos(value) : value
  }
})

const execLine = Decoration.line({ class: 'cm-exec-line' })

const execDecorations = EditorView.decorations.compute([execField], (state): DecorationSet => {
  const pos = state.field(execField)
  return pos === null || pos > state.doc.length ? Decoration.none : Decoration.set([execLine.range(state.doc.lineAt(pos).from)])
})

/** Breakpoint lines as the editor has them now (after any edits). */
function linesIn(state: EditorState): Breakpoint[] {
  const out: Breakpoint[] = []
  const iter = state.field(markersField).iter()
  for (; iter.value; iter.next()) out.push({ ...iter.value.bp, line: state.doc.lineAt(iter.from).number })
  return out
}

const same = (a: Breakpoint[], b: Breakpoint[]) => a.length === b.length && a.every((p, i) => p.line === b[i].line && sameSettings(p, b[i]))

const breakpointGutter = gutter({
  class: 'cm-breakpoint-gutter',
  markers: (view) => view.state.field(markersField),
  lineMarker(view, line) {
    const exec = view.state.field(execField)
    return exec !== null && exec >= line.from && exec <= line.to ? new ExecMarker() : null
  },
  lineMarkerChange: (update) => update.startState.field(execField) !== update.state.field(execField),
  initialSpacer: () => new ExecMarker(),
  domEventHandlers: {
    mousedown(view, line, event) {
      const path = view.state.facet(lensPath)
      const number = view.state.doc.lineAt(line.from).number
      const e = event as MouseEvent
      const has = breakpointsIn(path).some((p) => p.line === number)
      if ((e.button === 2 && has) || (e.button === 0 && e.altKey)) {
        editBreakpoint(view, number)
        return true
      }
      if (e.button === 2) {
        const any = Object.keys(useBreakpoints.getState().byFile).length > 0
        useStore.getState().openMenu(e.clientX, e.clientY, [
          { label: 'Add breakpoint', onSelect: () => toggleBreakpoint(path, number) },
          { label: 'Add conditional breakpoint…', onSelect: () => editBreakpoint(view, number) },
          { label: 'Add logpoint…', onSelect: () => editBreakpoint(view, number, 'log') },
          ...(any ? [{ type: 'divider' as const }, { label: 'Remove all breakpoints', onSelect: clearAllBreakpoints }] : [])
        ])
        return true
      }
      if (e.button !== 0) return false
      toggleBreakpoint(path, number)
      return true
    }
  }
})

/** Writes back where edits moved the breakpoints. */
const syncBack = EditorView.updateListener.of((update) => {
  if (!update.docChanged) return
  const path = update.state.facet(lensPath)
  const now = linesIn(update.state)
  if (!same(now, breakpointsIn(path))) setFileBreakpoints(path, now)
})

export const breakpointExtension: Extension = [markersField, execField, execDecorations, breakpointGutter, syncBack]

/** Shows the stored breakpoints in an editor (on open, and whenever they change). */
export function showBreakpoints(view: EditorView) {
  const path = view.state.facet(lensPath)
  const points = breakpointsIn(path)
  const verified = useBreakpoints.getState().verified[fileKey(path)] ?? null
  const current = view.state.field(markersField, false)
  if (!current) return
  view.dispatch({ effects: setMarkers.of({ points, verified }) })
}

/** Toggles a breakpoint on the cursor's line (the keymap's action). */
export function toggleAtCursor(view: EditorView): boolean {
  const path = view.state.facet(lensPath)
  toggleBreakpoint(path, view.state.doc.lineAt(view.state.selection.main.head).number)
  return true
}

let installed = false

export function installBreakpoints() {
  if (installed) return
  installed = true
  let root = useStore.getState().root
  load(root)
  useStore.subscribe((s) => {
    if (s.root === root) return
    root = s.root
    load(root)
  })
  useBreakpoints.subscribe((s, prev) => {
    if (s.byFile === prev.byFile && s.verified === prev.verified) return
    for (const view of allViews()) {
      const key = fileKey(view.state.facet(lensPath))
      if (s.byFile[key] !== prev.byFile[key] || s.verified[key] !== prev.verified[key]) showBreakpoints(view)
    }
  })
}
