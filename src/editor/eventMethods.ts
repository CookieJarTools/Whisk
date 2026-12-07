/**
 * Event methods: the ones a game engine calls on a script by itself, as Unity calls
 * Update on a MonoBehaviour. Each engine lists its own as data (src/unity/messages.ts,
 * src/voxear/events.ts). This works out which classes in a file are scripts, which of
 * their engine's methods they declare, and the text of a new one, for completion,
 * Alt+Enter and the "Called by" mark in the gutter. It reads text only, so it works
 * before the language server has loaded the project.
 */

export interface EventMethod {
  name: string
  /** As written in C#, e.g. `Collision collision`. A generic base's type parameters (`T`) are filled in. */
  params?: string[]
  /** `void` when left out. */
  returns?: string
  /** Reads on from "Called by Unity": `once a frame.` */
  description: string
  /** Called on the class rather than on an instance, as Unity's OnPostprocessAllAssets is. */
  isStatic?: boolean
  /**
   * Virtual in the engine, so a script overrides it with this access. All of Voxear's are; Unity
   * finds most of its own by name instead, and those are written as private methods.
   */
  override?: 'public' | 'protected'
}

export interface ScriptBase {
  /** The class scripts derive from, without its namespace. */
  name: string
  /** A generic base's type parameters, which its events use: `['T']` for `BehaviourInspector<T>`. */
  typeParameters?: string[]
  /** Its own base, whose events it has too, in terms of its type parameters: `Drawer<T>`. */
  extends?: string
  events: EventMethod[]
}

export interface Engine {
  id: 'unity' | 'voxear'
  name: string
  bases: ScriptBase[]
  /** The engine's own classes that scripts derive from in place of a base, each with the base it comes from. */
  derived?: Record<string, string>
}

export interface TypeRef {
  name: string
  args: string[]
}

export interface ResolvedBase {
  base: ScriptBase
  args: string[]
}

/** Splits on `sep` where it isn't inside brackets of any kind. */
export function splitTopLevel(text: string, sep = ','): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if ('<([{'.includes(ch)) depth++
    else if ('>)]}'.includes(ch)) depth--
    else if (ch === sep && depth === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts.map((p) => p.trim()).filter(Boolean)
}

/** `global::UnityEngine.MonoBehaviour` → MonoBehaviour; `Drawer<int>` → Drawer with `int`. */
export function parseTypeRef(text: string): TypeRef {
  const bare = text.replace(/^global::/, '').replace(/\([^]*\)\s*$/, '').trim()
  const open = bare.indexOf('<')
  const head = open < 0 ? bare : bare.slice(0, open)
  const args = open < 0 ? [] : splitTopLevel(bare.slice(open + 1, bare.lastIndexOf('>')))
  return { name: head.split('.').pop()!.replace(/\?$/, '').trim(), args }
}

/** The types a class header names after its colon, e.g. `class Tower : Behaviour, IInstance`. */
export function baseTypes(header: string): TypeRef[] {
  const m = /\b(?:class|record)\s+[A-Za-z_]\w*\s*(?:<[^{:]*?>)?\s*(?:\([^)]*\))?\s*:([^{;]*)/.exec(header)
  if (!m) return []
  let list = m[1]
  const where = /\bwhere\b/.exec(list)
  if (where) list = list.slice(0, where.index)
  return splitTopLevel(list).map(parseTypeRef)
}

function baseNamed(engine: Engine, name: string, arity?: number): ScriptBase | undefined {
  const named = engine.bases.filter((b) => b.name === name)
  return named.find((b) => (b.typeParameters?.length ?? 0) === arity) ?? named[0]
}

/** The engine base a type is, or comes from as one of the engine's own classes. */
export function findBase(engine: Engine, ref: TypeRef): ResolvedBase | null {
  const direct = baseNamed(engine, ref.name, ref.args.length)
  if (direct) return { base: direct, args: ref.args }
  const via = engine.derived?.[ref.name]
  const base = via ? baseNamed(engine, via) : undefined
  return base ? { base, args: [] } : null
}

function fill(text: string, types: Record<string, string>): string {
  return text.replace(/\b[A-Za-z_]\w*\b/g, (word) => types[word] ?? word)
}

/** Every event a base has, its own first, then those of the bases it comes from, with type parameters filled in. */
export function eventsOf(engine: Engine, resolved: ResolvedBase): EventMethod[] {
  const seen = new Set<string>()
  const out: EventMethod[] = []
  let current: ResolvedBase | null = resolved
  for (let hops = 0; current && hops < 10; hops++) {
    const types: Record<string, string> = {}
    current.base.typeParameters?.forEach((t, i) => {
      if (current!.args[i]) types[t] = current!.args[i]
    })
    for (const event of current.base.events) {
      if (seen.has(event.name)) continue
      seen.add(event.name)
      out.push({ ...event, params: event.params?.map((p) => fill(p, types)), returns: event.returns && fill(event.returns, types) })
    }
    current = current.base.extends ? findBase(engine, parseTypeRef(fill(current.base.extends, types))) : null
  }
  return out
}

export interface DeclaredMethod {
  name: string
  /** Start of the declaration's modifiers. */
  from: number
  nameFrom: number
  nameTo: number
  /** Just past its parameter list. */
  to: number
}

/**
 * `text` with comments, strings, attributes and everything inside nested braces blanked
 * out, so only the declarations at the top level of a class body are left to read.
 */
function topLevelOnly(text: string): string {
  const out = text.split('')
  let depth = 0
  // The last character kept, to tell an attribute's `[` (which starts a member) from an array's.
  let last = ''
  for (let i = 0; i < text.length; ) {
    const end = skipped(text, i, depth === 0 && (last === '' || ';{}]'.includes(last)))
    if (end > i) {
      for (let j = i; j < end; j++) if (out[j] !== '\n') out[j] = ' '
      i = end
      continue
    }
    const ch = text[i]
    if (ch === '{') {
      if (depth++ > 0) out[i] = ' '
      else last = ch
    } else if (ch === '}') {
      if (--depth > 0) out[i] = ' '
      else [depth, last] = [0, ch]
    } else if (depth > 0) {
      if (ch !== '\n') out[i] = ' '
    } else if (!/\s/.test(ch)) last = ch
    i++
  }
  return out.join('')
}

/** The end of a comment, string or attribute starting at `i`, or `i` when none does. */
function skipped(text: string, i: number, attributeAllowed: boolean): number {
  const ch = text[i]
  const end = (found: number, length: number) => (found < 0 ? text.length : found + length)
  if (ch === '/' && text[i + 1] === '/') return end(text.indexOf('\n', i), 0)
  if (ch === '/' && text[i + 1] === '*') return end(text.indexOf('*/', i + 2), 2)
  if (text.startsWith('"""', i)) return end(text.indexOf('"""', i + 3), 3)
  if (ch === '"' || ch === "'") return stringEnd(text, i)
  if (ch === '[' && attributeAllowed) return closing(text, i, '[', ']')
  return i
}

function stringEnd(text: string, start: number): number {
  const quote = text[start]
  const verbatim = quote === '"' && /(@\$?|\$@)$/.test(text.slice(Math.max(0, start - 2), start))
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\' && !verbatim) i++
    else if (text[i] === quote && verbatim && text[i + 1] === quote) i++
    else if (text[i] === quote) return i + 1
    else if (text[i] === '\n' && !verbatim) return i
  }
  return text.length
}

function closing(text: string, start: number, open: string, close: string): number {
  let depth = 0
  for (let i = start; i < text.length; i++) {
    if (text[i] === open) depth++
    else if (text[i] === close && --depth === 0) return i + 1
  }
  return text.length
}

const NOT_A_RETURN_TYPE = new Set(['new', 'return', 'await', 'throw', 'operator', 'else', 'case', 'is', 'as', 'in', 'nameof', 'typeof'])

/** The methods declared directly in a class body, which runs from `from` to `to` (inside its braces). */
export function declaredMethods(text: string, from: number, to: number): DeclaredMethod[] {
  const body = topLevelOnly(text.slice(from, to))
  const found: DeclaredMethod[] = []
  for (let open = body.indexOf('('); open >= 0; open = body.indexOf('(', open + 1)) {
    let end = open
    while (end > 0 && /\s/.test(body[end - 1])) end--
    if (body[end - 1] === '>') end = body.lastIndexOf('<', end)
    while (end > 0 && /\s/.test(body[end - 1])) end--
    let start = end
    while (start > 0 && /\w/.test(body[start - 1])) start--
    const name = body.slice(start, end)
    if (!/^[A-Za-z_]\w*$/.test(name)) continue
    const memberStart = Math.max(body.lastIndexOf(';', start), body.lastIndexOf('}', start), body.lastIndexOf('{', start), body.lastIndexOf(']', start)) + 1
    const before = body.slice(memberStart, start)
    const previous = /(\S+)\s*$/.exec(before)?.[1]
    if (!previous || /[=(:]/.test(before) || NOT_A_RETURN_TYPE.has(previous) || !/[\w>\]?]$/.test(previous)) continue
    const close = closing(body, open, '(', ')')
    const lead = before.length - before.trimStart().length
    found.push({ name, from: from + memberStart + lead, nameFrom: from + start, nameTo: from + end, to: from + close })
  }
  return found
}

/** Events the class doesn't declare yet, in the engine's order. */
export function missingEvents(events: EventMethod[], declared: DeclaredMethod[]): EventMethod[] {
  const names = new Set(declared.map((d) => d.name))
  return events.filter((e) => !names.has(e.name))
}

/** `private void Update()`, `protected override void OnUiBuilt(UiDocument ui)`. */
export function signature(event: EventMethod): string {
  const access = event.override ? `${event.override} override` : event.isStatic ? 'private static' : 'private'
  return `${access} ${event.returns ?? 'void'} ${event.name}(${(event.params ?? []).join(', ')})`
}

/** The argument to pass on for a parameter: `in BlockHit hit` → `in hit`. */
function argumentFor(param: string): string {
  const name = param.split('=')[0].trim().split(/\s+/).pop()!
  const modifier = /^(in|ref|out)\s/.exec(param.trim())?.[1]
  return modifier ? `${modifier} ${name}` : name
}

export interface StubStyle {
  /** Indentation of the declaration. */
  indent: string
  /** One level of indentation. */
  unit: string
  /** Opening brace on a line of its own. */
  allman: boolean
}

/**
 * A new event method, every line indented with `style.indent`, and where the cursor goes
 * in it: on the empty line of a void method, or before its `return`.
 */
export function eventStub(event: EventMethod, style: StubStyle): { text: string; cursor: number } {
  const { indent, unit } = style
  const head = indent + signature(event)
  const open = style.allman ? `\n${indent}{` : ' {'
  const returns = event.returns && event.returns !== 'void'
  const inner = !returns ? '' : event.override ? `return base.${event.name}(${(event.params ?? []).map(argumentFor).join(', ')});` : 'return default;'
  const before = `${head}${open}\n${indent}${unit}`
  return { text: `${before}${inner}\n${indent}}`, cursor: before.length }
}

/** Diagnostics that call an event method unused, or say it could be static, which are wrong when the engine calls it. */
export const UNUSED_CODES = new Set([
  'IDE0051', // Unused private member
  'IDE0052', // Unread private member
  'IDE0060', // Unused parameter
  'CA1822', // Could be static
  'RCS1213', // Unused member (Roslynator)
  'RCS1163' // Unused parameter (Roslynator)
])
