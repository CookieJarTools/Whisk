import type { Breakpoint, HitCount } from './breakpoints'

/**
 * Breakpoint features the adapter lacks, done by Whisk instead. Whisk sends a
 * plain breakpoint, and when the program stops there it checks the condition,
 * counts the hit and prints the log message itself, then goes on at once if the
 * breakpoint shouldn't stop. netcoredbg has neither logpoints nor hit counts, so
 * C# gets both this way; debugpy does everything itself, and lldb-dap all but
 * two kinds of hit count.
 */

export type LogPart = { text: string } | { expression: string }

/** Splits a log message into text and {expressions}. Braces nest; \{ and \} are literal; a { that never closes is text. */
export function parseLogMessage(message: string): LogPart[] {
  const parts: LogPart[] = []
  let text = ''
  for (let i = 0; i < message.length; i++) {
    const c = message[i]
    if (c === '\\' && (message[i + 1] === '{' || message[i + 1] === '}')) {
      text += message[++i]
      continue
    }
    if (c !== '{') {
      text += c
      continue
    }
    let depth = 1
    let end = i + 1
    for (; end < message.length && depth > 0; end++) {
      if (message[end] === '{') depth++
      else if (message[end] === '}') depth--
    }
    if (depth > 0) {
      text += message.slice(i)
      break
    }
    const expression = message.slice(i + 1, end - 1).trim()
    if (expression) {
      if (text) parts.push({ text })
      parts.push({ expression })
      text = ''
    } else {
      text += message.slice(i, end)
    }
    i = end - 1
  }
  if (text) parts.push({ text })
  return parts
}

export type Evaluate = (expression: string) => Promise<string>

/** A value as it reads in a sentence: a string without its quotes. */
const inline = (value: string) => value.replace(/^"([\s\S]*)"$/, '$1')

/** The message with each {expression} evaluated; one that fails shows why in its place. */
export async function formatLogMessage(message: string, evaluate: Evaluate): Promise<string> {
  const parts = parseLogMessage(message)
  const values = await Promise.all(
    parts.map((p) => ('text' in p ? p.text : evaluate(p.expression).then(inline, (e) => `<${e instanceof Error ? e.message : String(e)}>`)))
  )
  return values.join('')
}

export function hitMatches({ mode, count }: HitCount, hits: number): boolean {
  if (mode === 'equal') return hits === count
  if (mode === 'atLeast') return hits >= count
  return hits % count === 0
}

/** How a condition's value reads as true or false, for adapters that can't check conditions themselves. */
export const truthy = (value: string) => !/^(false|0|0\.0*|null|none|nil|undefined|)$/i.test(value.trim())

/** What the adapter can do itself. */
export interface AdapterSupport {
  conditions: boolean
  logPoints: boolean
  /** The adapter's own `hitCondition` for a hit count, or null when it has no way to say it. */
  hitCondition(hit: HitCount): string | null
}

/** The parts of a breakpoint Whisk checks itself when the program stops there. */
export interface Emulated {
  condition?: string
  hitCount?: HitCount
  logMessage?: string
  /** Whether to stop once the checks pass (after logging, for a log message). */
  suspend: boolean
}

export interface SourceBreakpoint {
  line: number
  condition?: string
  hitCondition?: string
  logMessage?: string
}

/**
 * Splits a breakpoint into what's sent to the adapter and what Whisk does itself. The steps run in order (condition,
 * then hit count, then message), and once one is Whisk's the rest are too: a hit only counts when the condition held,
 * and a message is only logged on a hit that counts, which only Whisk knows once it's counting.
 */
export function planBreakpoint(bp: Breakpoint, support: AdapterSupport): { request: SourceBreakpoint; emulate: Emulated | null } {
  const request: SourceBreakpoint = { line: bp.line }
  const message = bp.logMessage?.trim()
  const emulate: Emulated = { suspend: !message || !!bp.suspend }
  let native = true
  const condition = bp.condition?.trim()
  if (condition) {
    native = support.conditions
    if (native) request.condition = condition
    else emulate.condition = condition
  }
  if (bp.hitCount && bp.hitCount.count >= 1) {
    const written = native ? support.hitCondition(bp.hitCount) : null
    if (written) request.hitCondition = written
    else emulate.hitCount = bp.hitCount
    native = !!written
  }
  if (message) {
    native = native && support.logPoints && !bp.suspend
    if (native) request.logMessage = message
    else emulate.logMessage = message
  }
  const any = emulate.condition !== undefined || emulate.hitCount !== undefined || emulate.logMessage !== undefined
  return { request, emulate: any ? emulate : null }
}

/** A breakpoint as sent to the adapter. */
export interface Sent {
  /** Where it is in Whisk. */
  line: number
  /** Where the adapter put it, which can be a later line that has code. */
  adapterLine?: number
  id?: number
  emulate: Emulated | null
  /** Hits counted this session, for a hit count Whisk keeps. */
  hits: number
}

const sameHit = (a?: HitCount, b?: HitCount) => a?.mode === b?.mode && a?.count === b?.count

/** The breakpoints the adapter has, by file, to know which one the program stopped at. */
export class SentBreakpoints {
  private files = new Map<string, { path: string; points: Sent[] }>()

  constructor(private readonly keyOf: (path: string) => string) {}

  /** A file's breakpoints, as just sent. Ones still on the same line with the same hit count keep their count. */
  record(path: string, points: Sent[]) {
    const before = this.files.get(this.keyOf(path))?.points ?? []
    for (const p of points) {
      const old = before.find((b) => b.line === p.line && sameHit(b.emulate?.hitCount, p.emulate?.hitCount))
      if (old) p.hits = old.hits
    }
    if (points.length) this.files.set(this.keyOf(path), { path, points })
    else this.files.delete(this.keyOf(path))
  }

  byId(id: number): { path: string; sent: Sent } | undefined {
    for (const { path, points } of this.files.values()) {
      const sent = points.find((p) => p.id === id)
      if (sent) return { path, sent }
    }
    return undefined
  }

  /** The breakpoint at a line the program stopped on. */
  at(path: string, line: number): Sent | undefined {
    const points = this.files.get(this.keyOf(path))?.points ?? []
    return points.find((p) => (p.adapterLine ?? p.line) === line) ?? points.find((p) => p.line === line)
  }

  /** Whether Whisk has anything to do itself when the program stops. */
  get emulating(): boolean {
    return [...this.files.values()].some((f) => f.points.some((p) => p.emulate))
  }

  clear() {
    this.files.clear()
  }
}

export interface HitOutcome {
  stop: boolean
  /** A message to print in the Debug console. */
  log?: string
  /** Why the condition couldn't be checked; the program stops so it can be fixed. */
  error?: string
}

/** What Whisk does when the program stops at a breakpoint: whether it should stay stopped, and what to print. */
export async function onHit(sent: Sent, evaluate: Evaluate): Promise<HitOutcome> {
  const e = sent.emulate
  if (!e) return { stop: true }
  if (e.condition !== undefined) {
    try {
      if (!truthy(await evaluate(e.condition))) return { stop: false }
    } catch (err) {
      return { stop: true, error: `Couldn’t check the condition “${e.condition}”: ${err instanceof Error ? err.message : String(err)}` }
    }
  }
  if (e.hitCount && !hitMatches(e.hitCount, ++sent.hits)) return { stop: false }
  if (e.logMessage === undefined) return { stop: true }
  return { stop: e.suspend, log: await formatLogMessage(e.logMessage, evaluate) }
}
