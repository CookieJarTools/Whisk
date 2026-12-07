/**
 * Just enough C# to match a script to its asset usages: the types a file declares, their full
 * names and bases, the fields a scene or prefab can set, and the methods a UnityEvent can call.
 */

export type Engine = 'unity' | 'voxear'

export interface ScriptField {
  name: string
  /** What assets call it: the name, or for `[field: SerializeField]` properties in Unity, the backing field's. */
  key: string
  /** 1-based line of the name. */
  line: number
}

export interface ScriptMethod {
  name: string
  line: number
}

export interface ScriptType {
  name: string
  fullName: string
  kind: 'class' | 'struct' | 'record' | 'interface' | 'enum'
  /** Simple names, without type arguments. */
  bases: string[]
  line: number
  fields: ScriptField[]
  methods: ScriptMethod[]
}

const DECLARATION =
  /^[ \t]*(?:\[[^\]\n]*\][ \t]*)*(?:(?:public|internal|private|protected|static|abstract|sealed|partial|unsafe|readonly|ref|new|file)\s+)*(class|struct|record(?:\s+class|\s+struct)?|interface|enum)\s+([A-Za-z_]\w*)/gm
const NAMESPACE = /^[ \t]*namespace\s+([A-Za-z_][\w.]*)/gm
const NOT_FIELDS = /\b(const|static|readonly|event|using|delegate|fixed|abstract|override|virtual)\b/
const NESTED_TYPE = /(^|\s)(class|struct|interface|enum|record|delegate)\s/
const IDENTIFIER = /[A-Za-z_]\w*/g

/** The offset just past a comment, string or char literal starting at `i`, or `i` when there's none. */
function skipTrivia(text: string, i: number): number {
  const c = text[i]
  const next = text[i + 1]
  if (c === '/' && next === '/') {
    const end = text.indexOf('\n', i)
    return end < 0 ? text.length : end
  }
  if (c === '/' && next === '*') {
    const end = text.indexOf('*/', i + 2)
    return end < 0 ? text.length : end + 2
  }
  if (c === '"' || ((c === '@' || c === '$') && (next === '"' || text[i + 2] === '"'))) {
    let start = i
    while (text[start] !== '"') start++
    if (text.startsWith('"""', start)) {
      const end = text.indexOf('"""', start + 3)
      return end < 0 ? text.length : end + 3
    }
    const verbatim = text.slice(i, start).includes('@')
    let j = start + 1
    while (j < text.length) {
      if (verbatim && text[j] === '"' && text[j + 1] === '"') j += 2
      else if (!verbatim && text[j] === '\\') j += 2
      else if (text[j] === '"' || (!verbatim && text[j] === '\n')) return j + 1
      else j++
    }
    return text.length
  }
  if (c === "'") {
    if (next === '\\') {
      const end = text.indexOf("'", i + 2)
      return end > 0 && end - i < 12 ? end + 1 : i + 1
    }
    return text[i + 2] === "'" ? i + 3 : i + 1
  }
  return i
}

/** The `}` that closes the `{` at `open`. */
function closingBrace(text: string, open: number): number {
  let depth = 0
  for (let i = open; i < text.length; ) {
    const skipped = skipTrivia(text, i)
    if (skipped !== i) {
      i = skipped
      continue
    }
    if (text[i] === '{') depth++
    else if (text[i] === '}' && --depth === 0) return i
    i++
  }
  return text.length
}

/** The first `{` from `from` on, outside comments and strings, before any `;`. */
function openingBrace(text: string, from: number): number {
  for (let i = from; i < text.length; ) {
    const skipped = skipTrivia(text, i)
    if (skipped !== i) {
      i = skipped
      continue
    }
    if (text[i] === '{') return i
    if (text[i] === ';') return -1
    i++
  }
  return -1
}

interface Member {
  start: number
  /** The member's code with comments and strings blanked out, offsets unchanged. */
  code: string
}

/** The members of a type's body, `{` at `open` to `}` at `close`: split at `;`, and at the brace closing a method's or property's body. */
function membersOf(text: string, open: number, close: number): Member[] {
  const members: Member[] = []
  let code = ''
  let start = -1
  let depth = 0
  // An initializer's braces (`= new() { … };`) don't end the member; only its `;` does.
  let assigned = false
  const end = () => {
    if (start >= 0 && code.trim()) members.push({ start, code })
    code = ''
    start = -1
    assigned = false
  }
  for (let i = open + 1; i < close; ) {
    const c = text[i]
    if (start < 0 && /\s/.test(c)) {
      i++
      continue
    }
    // Preprocessor lines: #if, #region and the like.
    if (c === '#' && depth === 0 && /^[ \t]*$/.test(text.slice(text.lastIndexOf('\n', i - 1) + 1, i))) {
      const eol = text.indexOf('\n', i)
      i = eol < 0 ? close : eol
      continue
    }
    const skipped = skipTrivia(text, i)
    if (skipped !== i) {
      if (start >= 0) code += text.slice(i, skipped).replace(/[^\n]/g, ' ')
      i = skipped
      continue
    }
    if (start < 0) start = i
    code += c
    i++
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']') depth--
    else if (c === '=' && depth === 0) assigned = true
    else if (c === '}') {
      depth--
      // A property's initializer comes after its accessors: `{ get; set; } = 5;`.
      if (depth === 0 && !assigned && !/^\s*=/.test(text.slice(i, i + 3))) end()
    } else if (c === ';' && depth === 0) end()
  }
  end()
  return members
}

/** Splits `[A] [B(1)] public int x` into its attribute texts and the rest, with the rest's offset. */
function attributesOf(code: string): { attributes: string[]; rest: string; at: number } {
  const attributes: string[] = []
  let at = 0
  for (;;) {
    while (at < code.length && /\s/.test(code[at])) at++
    if (code[at] !== '[') break
    let depth = 0
    let i = at
    for (; i < code.length; i++) {
      if (code[i] === '[') depth++
      else if (code[i] === ']' && --depth === 0) break
    }
    attributes.push(code.slice(at + 1, i))
    at = i + 1
  }
  return { attributes, rest: code.slice(at), at }
}

/** Offset of the first `ch` outside brackets, or -1. */
function topLevel(code: string, ch: string, angles = false): number {
  let depth = 0
  for (let i = 0; i < code.length; i++) {
    const c = code[i]
    if (c === ch && depth === 0) return i
    if (c === '(' || c === '[' || c === '{' || (angles && c === '<')) depth++
    else if (c === ')' || c === ']' || c === '}' || (angles && c === '>')) depth--
  }
  return -1
}

const hasAttribute = (attributes: string[], name: RegExp) => attributes.some((a) => !/^\s*field\s*:/.test(a) && name.test(a))

/** `Base<T>, IFoo where T : class` as `['Base', 'IFoo']`. */
export function baseNames(list: string): string[] {
  const out: string[] = []
  let depth = 0
  let current = ''
  for (const ch of list.split(/\bwhere\b/)[0].replace(/\([^)]*\)/g, '') + ',') {
    if (ch === '<') depth++
    else if (ch === '>') depth--
    else if (ch === ',' && depth === 0) {
      const name = current.trim().split('.').pop()?.trim() ?? ''
      if (/^\w+$/.test(name)) out.push(name)
      current = ''
    } else if (depth === 0) current += ch
  }
  return out
}

function lineStarts(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1)
  return starts
}

function lineOf(starts: number[], offset: number): number {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

/** Every type the file declares, with the fields assets can set and its methods. */
export function scriptTypes(text: string, engine: Engine): ScriptType[] {
  const starts = lineStarts(text)
  const namespaces = [...text.matchAll(NAMESPACE)].map((m) => ({ at: m.index, name: m[1] }))
  const types: ScriptType[] = []
  for (const m of text.matchAll(DECLARATION)) {
    const declared = m.index + m[0].length
    const kind = m[1].split(/\s+/)[0] as ScriptType['kind']
    const open = openingBrace(text, declared)
    const header = text.slice(declared, open < 0 ? text.indexOf(';', declared) : open)
    const colon = topLevel(header.replace(/<[^<>]*>/g, (g) => ' '.repeat(g.length)), ':')
    const namespace = namespaces.filter((n) => n.at < m.index).pop()?.name
    const type: ScriptType = {
      name: m[2],
      fullName: namespace ? `${namespace}.${m[2]}` : m[2],
      kind,
      bases: colon < 0 ? [] : baseNames(header.slice(colon + 1)),
      line: lineOf(starts, m.index + m[0].length - m[2].length),
      fields: [],
      methods: []
    }
    types.push(type)
    if (open < 0 || kind === 'enum' || kind === 'interface') continue
    for (const member of membersOf(text, open, closingBrace(text, open))) readMember(member, type, engine, starts)
  }
  return types
}

function readMember(member: Member, type: ScriptType, engine: Engine, starts: number[]) {
  const { attributes, rest, at } = attributesOf(member.code)
  const brace = topLevel(rest, '{')
  const equals = topLevel(rest, '=')
  const headEnd = [brace, equals, topLevel(rest, ';')].filter((i) => i >= 0).reduce((a, b) => Math.min(a, b), rest.length)
  const head = rest.slice(0, headEnd)
  if (NESTED_TYPE.test(head)) return
  const lineAt = (offset: number) => lineOf(starts, member.start + at + offset)
  const paren = topLevel(head, '(')
  if (paren >= 0) {
    const before = head.slice(0, paren).replace(/<[^<>]*>\s*$/, '')
    const name = before.match(IDENTIFIER)?.pop()
    if (name && name !== type.name && name !== 'operator') type.methods.push({ name, line: lineAt(before.lastIndexOf(name)) })
    return
  }
  // Properties: `{ get; set; }` or `=> value`.
  if (headEnd === brace || (headEnd === equals && rest[equals + 1] === '>')) {
    // Unity serializes `[field: SerializeField]` auto-properties as their backing field.
    if (engine !== 'unity' || !attributes.some((a) => /^\s*field\s*:\s*SerializeField\b/.test(a))) return
    const name = head.match(IDENTIFIER)?.pop()
    if (name) type.fields.push({ name, key: `<${name}>k__BackingField`, line: lineAt(head.lastIndexOf(name)) })
    return
  }
  if (NOT_FIELDS.test(head) || hasAttribute(attributes, /\bNonSerialized\b/)) return
  if (!/\bpublic\b/.test(head) && !hasAttribute(attributes, /\bSerialize(Field|Reference)\b/)) return
  // `public int a = 1, b;` declares two. A generic type's own commas are inside <>, and an initializer's inside brackets.
  const semicolon = topLevel(rest, ';')
  const parts: string[] = []
  for (const part of rest.slice(0, semicolon < 0 ? rest.length : semicolon).split(',')) {
    const last = parts.length - 1
    if (last >= 0 && topLevel(parts[last] + ',', ',', topLevel(parts[last], '=') < 0) < 0) parts[last] += ',' + part
    else parts.push(part)
  }
  let offset = 0
  for (const part of parts) {
    const equals = topLevel(part, '=')
    const declarator = equals < 0 ? part : part.slice(0, equals)
    const name = declarator.match(IDENTIFIER)?.pop()
    if (name) type.fields.push({ name, key: name, line: lineAt(offset + declarator.lastIndexOf(name)) })
    offset += part.length + 1
  }
}

/** Whether a field name written in an asset is this field: exactly in Unity; Voxear ignores case and underscores. */
export function sameField(engine: Engine, field: ScriptField, written: string): boolean {
  if (engine === 'unity') return written === field.key
  const plain = (s: string) => s.replace(/_/g, '').toLowerCase()
  return plain(written) === plain(field.key)
}
