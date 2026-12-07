import { EditorState, RangeSet, StateEffect, StateField, type Extension, type Text, type TransactionSpec } from '@codemirror/state'
import { EditorView, GutterMarker, ViewPlugin, gutter, type ViewUpdate } from '@codemirror/view'
import { pickedCompletion, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete'
import { indentUnit } from '@codemirror/language'
import { ipc } from '../lib/ipc'
import { useStore, type MenuItem } from '../store/store'
import { useUnity } from '../unity/unity'
import { UNITY } from '../unity/messages'
import { useVoxear } from '../voxear/voxear'
import { VOXEAR } from '../voxear/events'
import { scopeField } from './scopes'
import { allViews, getView } from './views'
import {
  baseTypes,
  declaredMethods,
  eventStub,
  eventsOf,
  findBase,
  missingEvents,
  signature,
  type DeclaredMethod,
  type Engine,
  type EventMethod,
  type ResolvedBase,
  type TypeRef
} from './eventMethods'

/**
 * Event methods in the editor: completion offers the ones a script's class doesn't
 * declare yet, Alt+Enter generates one, the gutter marks those the engine calls, and
 * diagnostics that call them unused are dropped (lint/diagnostics.ts).
 */

export interface ScriptClass {
  name: string
  engine: Engine
  events: EventMethod[]
  declared: DeclaredMethod[]
  headerLine: number
  /** Its braces. */
  open: number
  close: number
}

interface Called {
  from: number
  to: number
  engine: Engine
  event: EventMethod
}

interface Scripts {
  classes: ScriptClass[]
  /** Event methods the classes declare. */
  called: Called[]
  markers: RangeSet<GutterMarker>
  /** Bases that are neither the engine's nor looked up yet, such as the project's own `Enemy : Character`. */
  unknown: { engine: Engine; name: string }[]
}

const NONE: Scripts = { classes: [], called: [], markers: RangeSet.empty, unknown: [] }

const refreshScripts = StateEffect.define<null>()

export const calledBy = (engine: Engine, event: EventMethod) => `Called by ${engine.name} ${event.description}`

/** Unity, Voxear or both, by the file's usings, or else by the kind of project that's open. */
function enginesFor(doc: Text): Engine[] {
  const head = doc.sliceString(0, 8000)
  const unity = /\busing\s+Unity(Engine|Editor)\b/.test(head)
  const voxear = /\busing\s+Voxear\b/.test(head)
  if (unity || voxear) return [...(unity ? [UNITY] : []), ...(voxear ? [VOXEAR] : [])]
  return [...(useUnity.getState().state.kind !== 'none' ? [UNITY] : []), ...(useVoxear.getState().project ? [VOXEAR] : [])]
}

// ---- Bases the project declares, found by reading the project ----

interface Lookup {
  found: TypeRef | null
  at: number
}

/** A looked-up base is trusted for this long, then looked up again in case it changed. */
const LOOKUP_TTL_MS = 300_000
const LOOKUP_DELAY_MS = 600
const lookups = new Map<string, Lookup>()
const pending = new Set<string>()

const lookupKey = (engine: Engine, name: string) => `${useStore.getState().root}\n${engine.id}\n${name}`
const looksLikeInterface = (name: string) => /^I[A-Z]/.test(name)

function isFresh(engine: Engine, name: string): boolean {
  const entry = lookups.get(lookupKey(engine, name))
  return !!entry && Date.now() - entry.at < LOOKUP_TTL_MS
}

interface Found {
  engine: Engine
  resolved: ResolvedBase
}

/** The engine base a class names directly, or one of the engine's classes that comes from one. */
function resolveDirect(engines: Engine[], bases: TypeRef[]): Found | null {
  for (const engine of engines) {
    for (const ref of bases) {
      const resolved = findBase(engine, ref)
      if (resolved) return { engine, resolved }
    }
  }
  return null
}

/** The engine base a class comes to through the project's own classes, as far as they've been looked up. */
function resolveLookedUp(engines: Engine[], bases: TypeRef[]): Found | null {
  for (const engine of engines) {
    for (const ref of bases) {
      const found = lookups.get(lookupKey(engine, ref.name))?.found
      const resolved = found ? findBase(engine, found) : null
      if (resolved) return { engine, resolved }
    }
  }
  return null
}

/** The declaration starting on `line` (1-based) up to its opening brace. */
function declarationAt(text: string, line: number): string {
  const lines = text.split('\n').slice(line - 1, line + 5)
  const end = lines.findIndex((l) => l.includes('{') || l.includes(';'))
  return lines.slice(0, end < 0 ? lines.length : end + 1).join(' ').split('{')[0]
}

async function source(path: string): Promise<string> {
  return getView(path)?.state.doc.toString() ?? ipc.readText(path)
}

/** Follows a project class's bases through the project's sources until one is the engine's. */
async function baseInProject(engine: Engine, name: string, root: string, seen: Set<string>): Promise<TypeRef | null> {
  if (seen.has(name) || seen.size > 8) return null
  seen.add(name)
  const places = await ipc.findTypeDefinitions(root, [name], ['cs']).catch(() => [])
  for (const place of places) {
    const text = await source(place.path).catch(() => '')
    for (const ref of baseTypes(declarationAt(text, place.line))) {
      const resolved = findBase(engine, ref)
      if (resolved) return { name: resolved.base.name, args: resolved.args }
      if (looksLikeInterface(ref.name)) continue
      const further = await baseInProject(engine, ref.name, root, seen)
      if (further) return further
    }
  }
  return null
}

async function lookUp(engine: Engine, name: string) {
  const root = useStore.getState().root
  const key = lookupKey(engine, name)
  if (!root || pending.has(key) || isFresh(engine, name)) return
  pending.add(key)
  try {
    const before = lookups.get(key)
    const found = await baseInProject(engine, name, root, new Set())
    lookups.set(key, { found, at: Date.now() })
    if (!before || JSON.stringify(before.found) !== JSON.stringify(found)) refreshAll()
  } finally {
    pending.delete(key)
  }
}

function refreshAll() {
  for (const view of allViews()) view.dispatch({ effects: refreshScripts.of(null) })
}

// The engines that apply change as a project's kind becomes known.
useUnity.subscribe((s, prev) => {
  if (s.state.kind !== prev.state.kind) refreshAll()
})
useVoxear.subscribe((s, prev) => {
  if (!!s.project !== !!prev.project) refreshAll()
})

// ---- Script classes in a file ----

class EventMarker extends GutterMarker {
  constructor(
    readonly engine: Engine,
    readonly event: EventMethod
  ) {
    super()
  }

  eq(other: GutterMarker) {
    return other instanceof EventMarker && other.engine === this.engine && other.event.name === this.event.name && other.event.description === this.event.description
  }

  toDOM() {
    const mark = document.createElement('span')
    mark.className = 'cm-event-mark'
    mark.textContent = this.engine.name[0]
    mark.title = calledBy(this.engine, this.event)
    return mark
  }
}

function findScripts(state: EditorState): Scripts {
  const scope = state.field(scopeField, false)
  const classes = scope?.symbols.filter((s) => s.kind === 'class') ?? []
  const engines = classes.length ? enginesFor(state.doc) : []
  if (!engines.length) return NONE
  let text: string | null = null
  const scripts: Scripts = { classes: [], called: [], markers: RangeSet.empty, unknown: [] }
  for (const symbol of classes) {
    const bases = baseTypes(symbol.header)
    const direct = resolveDirect(engines, bases)
    if (!direct) {
      const names = bases.map((b) => b.name).filter((name) => !looksLikeInterface(name))
      for (const engine of engines) for (const name of names) if (!isFresh(engine, name)) scripts.unknown.push({ engine, name })
    }
    const found = direct ?? resolveLookedUp(engines, bases)
    if (!found) continue
    text ??= state.doc.toString()
    const script: ScriptClass = {
      name: symbol.name,
      engine: found.engine,
      events: eventsOf(found.engine, found.resolved),
      declared: declaredMethods(text, symbol.block.from + 1, symbol.block.to),
      headerLine: symbol.headerLine,
      open: symbol.block.from,
      close: symbol.block.to
    }
    scripts.classes.push(script)
    for (const method of script.declared) {
      const event = script.events.find((e) => e.name === method.name)
      if (event) scripts.called.push({ from: method.from, to: method.to, engine: script.engine, event })
    }
  }
  const marks = scripts.called.map((c) => new EventMarker(c.engine, c.event).range(state.doc.lineAt(c.from).from))
  scripts.markers = RangeSet.of(marks, true)
  return scripts
}

const scriptsField = StateField.define<Scripts>({
  create: findScripts,
  update: (value, tr) => (tr.docChanged || tr.effects.some((e) => e.is(refreshScripts)) ? findScripts(tr.state) : value)
})

/** Looks up the project's own base classes a moment after typing stops, so a half-typed name isn't searched for. */
const baseFinder = ViewPlugin.fromClass(
  class {
    private timer = 0
    constructor(readonly view: EditorView) {
      this.schedule()
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.transactions.some((tr) => tr.effects.some((e) => e.is(refreshScripts)))) this.schedule()
    }
    schedule() {
      clearTimeout(this.timer)
      this.timer = window.setTimeout(() => {
        for (const { engine, name } of this.view.state.field(scriptsField).unknown) void lookUp(engine, name)
      }, LOOKUP_DELAY_MS)
    }
    destroy() {
      clearTimeout(this.timer)
    }
  }
)

/** True when `pos` is inside the declaration (not the body) of a method the engine calls. */
export function calledByEngineAt(state: EditorState, pos: number): boolean {
  return !!state.field(scriptsField, false)?.called.some((c) => c.from <= pos && pos <= c.to)
}

/** The script class whose body holds `pos` between its members, not inside one. */
function scriptAtMemberLevel(state: EditorState, pos: number): ScriptClass | null {
  const scope = state.field(scopeField, false)
  const innermost = scope?.blocks.filter((b) => b.from < pos && pos <= b.to).pop()
  return (innermost && state.field(scriptsField, false)?.classes.find((c) => c.open === innermost.from)) ?? null
}

function leadingSpace(text: string): string {
  return /^\s*/.exec(text)![0]
}

/** How the class's members are indented, from the first one, or else one level in from the class. */
function memberIndent(state: EditorState, script: ScriptClass): string {
  const first = state.doc.lineAt(script.open).number + 1
  const last = state.doc.lineAt(script.close).number - 1
  for (let n = first; n <= last; n++) {
    const line = state.doc.line(n)
    if (line.text.trim()) return leadingSpace(line.text)
  }
  return leadingSpace(state.doc.line(script.headerLine).text) + state.facet(indentUnit)
}

const braceOnOwnLine = (state: EditorState, script: ScriptClass) => state.doc.lineAt(script.open).text.trim() === '{'

// ---- Completion ----

/** Modifiers and `void` typed so far on a member line, then the start of a name. */
const MEMBER_START = /^(\s*)((?:(?:public|private|protected|internal|static|override|virtual|sealed|async|new|void|IEnumerator)\s+)*)(\w*)$/

function eventCompletions(context: CompletionContext): CompletionResult | null {
  const { state, pos } = context
  const line = state.doc.lineAt(pos)
  const typed = MEMBER_START.exec(line.text.slice(0, pos - line.from))
  if (!typed || (!typed[3] && !context.explicit)) return null
  const script = scriptAtMemberLevel(state, pos)
  if (!script) return null
  const indent = typed[1] || memberIndent(state, script)
  const start = line.from + typed[1].length
  // The stub's first line goes after the indentation already typed, or brings its own.
  const kept = typed[1] ? indent.length : 0
  const style = { indent, unit: state.facet(indentUnit), allman: braceOnOwnLine(state, script) }
  const options = missingEvents(script.events, script.declared).map(
    (event): Completion => ({
      label: event.name,
      detail: `${script.engine.name} event`,
      type: 'method',
      boost: 1,
      info: () => eventInfo(script.engine, event),
      apply: (view, completion, _from, to) => {
        const stub = eventStub(event, style)
        const { before, after } = spacingAround(view.state, script, view.state.doc.lineAt(start).number)
        view.dispatch({
          changes: { from: line.from, to, insert: before + typed[1] + stub.text.slice(kept) + after },
          selection: { anchor: start + before.length + stub.cursor - kept },
          annotations: pickedCompletion.of(completion),
          userEvent: 'input.complete',
          scrollIntoView: true
        })
      }
    })
  )
  return options.length ? { from: pos - typed[3].length, options, validFor: /^\w*$/ } : null
}

/**
 * Blank lines that keep a method typed on `lineNo` apart from the members around it, as Rider's are: one after a
 * member that ends on the line above (not a comment or attribute, which belong to the new method), one before a
 * member below.
 */
function spacingAround(state: EditorState, script: ScriptClass, lineNo: number) {
  const doc = state.doc
  const inBody = (n: number) => n > doc.lineAt(script.open).number && n < doc.lineAt(script.close).number
  const above = inBody(lineNo - 1) ? doc.line(lineNo - 1).text.trim() : ''
  const below = inBody(lineNo + 1) ? doc.line(lineNo + 1).text.trim() : ''
  return { before: /[;}]$/.test(above) ? '\n' : '', after: below ? '\n' : '' }
}

function eventInfo(engine: Engine, event: EventMethod): Node {
  const box = document.createElement('div')
  const code = document.createElement('code')
  code.textContent = signature(event)
  const text = document.createElement('div')
  text.textContent = calledBy(engine, event)
  box.append(code, text)
  return box
}

// ---- Alt+Enter ----

/**
 * The change that adds the method on the blank line the cursor is on, or else at the end of the
 * class, a blank line from its neighbours.
 */
export function eventInsertion(state: EditorState, script: ScriptClass, event: EventMethod): TransactionSpec {
  const doc = state.doc
  const stub = eventStub(event, { indent: memberIndent(state, script), unit: state.facet(indentUnit), allman: braceOnOwnLine(state, script) })
  const closing = doc.lineAt(script.close)
  const here = doc.lineAt(state.selection.main.head)
  const onBlankLine = !here.text.trim() && scriptAtMemberLevel(state, here.from) === script
  const [from, to] = onBlankLine ? [here.from, here.to] : [closing.from, closing.from]
  const lineNo = doc.lineAt(from).number
  const isMember = (n: number) => n > doc.lineAt(script.open).number && n < closing.number && !!doc.line(n).text.trim()
  const before = isMember(lineNo - 1) ? '\n' : ''
  const after = onBlankLine ? (isMember(lineNo + 1) ? '\n' : '') : '\n'
  return { changes: { from, to, insert: before + stub.text + after }, selection: { anchor: from + before.length + stub.cursor } }
}

/** The script class Alt+Enter is pressed in: on its header line, or between its members. */
export function scriptAtCursor(state: EditorState): ScriptClass | null {
  const head = state.selection.main.head
  const line = state.doc.lineAt(head).number
  return state.field(scriptsField, false)?.classes.find((c) => c.headerLine === line) ?? scriptAtMemberLevel(state, head)
}

/** Finds the class again when the method is picked, in case the file changed while the menu was open. */
function generate(view: EditorView, name: string) {
  const script = scriptAtCursor(view.state)
  const event = script?.events.find((e) => e.name === name)
  if (!script || !event) return
  view.dispatch({ ...eventInsertion(view.state, script, event), scrollIntoView: true, userEvent: 'input' })
  view.focus()
}

/** The parameter types alone, to keep the list narrow: `OnCollisionEnter(Collision)`. */
const shortSignature = (event: EventMethod) =>
  `${event.name}(${(event.params ?? []).map((p) => p.trim().split(/\s+/).slice(0, -1).join(' ')).join(', ')})`

/** "Generate event method…" on a script class's header line, or between its members. */
export function eventMethodFixes(view: EditorView, x: number, y: number): MenuItem[] {
  const script = scriptAtCursor(view.state)
  const missing = script ? missingEvents(script.events, script.declared) : []
  if (!script || !missing.length) return []
  const menu: MenuItem[] = [
    { type: 'header', label: `Called by ${script.engine.name}` },
    ...missing.map((event) => ({ label: shortSignature(event), hint: event.description, onSelect: () => generate(view, event.name) }))
  ]
  return [{ label: 'Generate event method…', hint: script.engine.name, onSelect: () => useStore.getState().openMenu(x, y, menu) }]
}

/** For C# files: what the engines call, offered, generated and marked. */
export const eventMethods: Extension = [
  scriptsField,
  baseFinder,
  gutter({ class: 'cm-event-gutter', markers: (view) => view.state.field(scriptsField).markers }),
  EditorState.languageData.of(() => [{ autocomplete: eventCompletions }])
]
