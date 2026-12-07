import { describe, expect, it } from 'vitest'
import { formatLogMessage, hitMatches, onHit, parseLogMessage, planBreakpoint, SentBreakpoints, type AdapterSupport, type Sent } from './emulation'

const keyOf = (path: string) => path.replace(/\\/g, '/').toLowerCase()

/** netcoredbg: conditions, but no logpoints and no hit counts. */
const NETCOREDBG: AdapterSupport = { conditions: true, logPoints: false, hitCondition: () => null }
/** debugpy: everything. */
const DEBUGPY: AdapterSupport = {
  conditions: true,
  logPoints: true,
  hitCondition: ({ mode, count }) => ({ equal: `${count}`, atLeast: `>=${count}`, every: `%${count}` })[mode]
}
/** lldb-dap: logpoints, and a hit count only as "from the Nth hit". */
const LLDB: AdapterSupport = { conditions: true, logPoints: true, hitCondition: ({ mode, count }) => (mode === 'atLeast' ? `${count}` : null) }

describe('parseLogMessage', () => {
  it('splits text from expressions', () => {
    expect(parseLogMessage('Health is {health} of {max}')).toEqual([{ text: 'Health is ' }, { expression: 'health' }, { text: ' of ' }, { expression: 'max' }])
    expect(parseLogMessage('{a}{b}')).toEqual([{ expression: 'a' }, { expression: 'b' }])
    expect(parseLogMessage('plain')).toEqual([{ text: 'plain' }])
  })

  it('keeps braces inside an expression and trims it', () => {
    expect(parseLogMessage('n = { new[] { 1, 2 }.Length }')).toEqual([{ text: 'n = ' }, { expression: 'new[] { 1, 2 }.Length' }])
  })

  it('treats escaped, empty and unclosed braces as text', () => {
    expect(parseLogMessage('\\{literal\\} {x}')).toEqual([{ text: '{literal} ' }, { expression: 'x' }])
    expect(parseLogMessage('empty {} and { }')).toEqual([{ text: 'empty {} and { }' }])
    expect(parseLogMessage('open {x and more')).toEqual([{ text: 'open {x and more' }])
    expect(parseLogMessage('close } alone')).toEqual([{ text: 'close } alone' }])
  })
})

describe('formatLogMessage', () => {
  it('fills in values, strings without quotes, and shows why one failed', async () => {
    const values: Record<string, string> = { name: '"Bob"', hp: '42' }
    const evaluate = async (e: string) => {
      if (e in values) return values[e]
      throw new Error(`The name '${e}' does not exist`)
    }
    expect(await formatLogMessage('{name} has {hp} hp', evaluate)).toBe('Bob has 42 hp')
    expect(await formatLogMessage('{nope}!', evaluate)).toBe("<The name 'nope' does not exist>!")
  })
})

describe('hitMatches', () => {
  it('stops on the Nth hit, from it on, or on every Nth', () => {
    const hits = (mode: 'equal' | 'atLeast' | 'every', count: number) => [1, 2, 3, 4, 5, 6, 7].filter((n) => hitMatches({ mode, count }, n))
    expect(hits('equal', 3)).toEqual([3])
    expect(hits('atLeast', 3)).toEqual([3, 4, 5, 6, 7])
    expect(hits('every', 3)).toEqual([3, 6])
    expect(hits('every', 1)).toEqual([1, 2, 3, 4, 5, 6, 7])
  })
})

describe('planBreakpoint', () => {
  it('sends everything to an adapter that can do it all', () => {
    const plan = planBreakpoint({ line: 4, condition: 'x > 1', hitCount: { mode: 'every', count: 2 }, logMessage: 'x is {x}' }, DEBUGPY)
    expect(plan).toEqual({ request: { line: 4, condition: 'x > 1', hitCondition: '%2', logMessage: 'x is {x}' }, emulate: null })
  })

  it('keeps hit counts and log messages for adapters without them, but still sends the condition', () => {
    const plan = planBreakpoint({ line: 4, condition: 'x > 1', hitCount: { mode: 'equal', count: 3 }, logMessage: 'x is {x}' }, NETCOREDBG)
    expect(plan.request).toEqual({ line: 4, condition: 'x > 1' })
    expect(plan.emulate).toEqual({ hitCount: { mode: 'equal', count: 3 }, logMessage: 'x is {x}', suspend: false })
  })

  it('counts in Whisk once a later step needs a stop the adapter would skip', () => {
    // lldb-dap can say "from the 3rd hit", but not "on the 3rd hit", so the message has to be Whisk's too.
    expect(planBreakpoint({ line: 1, hitCount: { mode: 'atLeast', count: 3 }, logMessage: 'hi' }, LLDB).emulate).toBeNull()
    const exact = planBreakpoint({ line: 1, hitCount: { mode: 'equal', count: 3 }, logMessage: 'hi' }, LLDB)
    expect(exact.request).toEqual({ line: 1 })
    expect(exact.emulate).toEqual({ hitCount: { mode: 'equal', count: 3 }, logMessage: 'hi', suspend: false })
    // A condition Whisk checks means Whisk counts the hits after it.
    const noConditions = { ...DEBUGPY, conditions: false }
    expect(planBreakpoint({ line: 1, condition: 'ok', hitCount: { mode: 'every', count: 2 } }, noConditions)).toEqual({
      request: { line: 1 },
      emulate: { condition: 'ok', hitCount: { mode: 'every', count: 2 }, suspend: true }
    })
  })

  it('logs in Whisk for a logpoint that also stops, and sends plain breakpoints as they are', () => {
    expect(planBreakpoint({ line: 2, logMessage: 'here', suspend: true }, DEBUGPY)).toEqual({ request: { line: 2 }, emulate: { logMessage: 'here', suspend: true } })
    expect(planBreakpoint({ line: 2, condition: '  ', logMessage: ' ' }, NETCOREDBG)).toEqual({ request: { line: 2 }, emulate: null })
  })
})

describe('emulated breakpoints', () => {
  const sentAt = (emulate: Sent['emulate'], line = 10): Sent => ({ line, adapterLine: line, id: 1, emulate, hits: 0 })
  const never = async (): Promise<string> => {
    throw new Error('not evaluated')
  }

  it('counts hits and stops only on the ones asked for', async () => {
    const point = sentAt({ hitCount: { mode: 'equal', count: 3 }, suspend: true })
    const stops = []
    for (let i = 0; i < 5; i++) stops.push((await onHit(point, never)).stop)
    expect(stops).toEqual([false, false, true, false, false])
    expect(point.hits).toBe(5)
  })

  it('logs and goes on for a logpoint, every 2nd hit', async () => {
    const point = sentAt({ hitCount: { mode: 'every', count: 2 }, logMessage: 'i = {i}', suspend: false })
    let i = 0
    const evaluate = async () => String(i)
    const outcomes = []
    for (i = 0; i < 4; i++) outcomes.push(await onHit(point, evaluate))
    expect(outcomes).toEqual([{ stop: false }, { stop: false, log: 'i = 1' }, { stop: false }, { stop: false, log: 'i = 3' }])
  })

  it('checks a condition, counting only the hits where it held, and stops when it can’t be checked', async () => {
    const point = sentAt({ condition: 'x > 2', hitCount: { mode: 'equal', count: 2 }, suspend: true })
    const results = ['false', 'True', 'false', '1']
    const stops = []
    for (const r of results) stops.push((await onHit(point, async () => r)).stop)
    expect(stops).toEqual([false, false, false, true])
    expect(point.hits).toBe(2)
    const broken = await onHit(sentAt({ condition: 'nope', suspend: true }), never)
    expect(broken.stop).toBe(true)
    expect(broken.error).toContain('nope')
  })

  it('finds the breakpoint by id or by where the adapter put it, and keeps counts across resends', () => {
    const sent = new SentBreakpoints(keyOf)
    const counted = sentAt({ hitCount: { mode: 'equal', count: 5 }, suspend: true }, 12)
    counted.hits = 3
    sent.record('C:\\Game\\Player.cs', [{ ...counted, adapterLine: 13, id: 7 }])
    expect(sent.at('c:/game/player.cs', 13)?.id).toBe(7)
    expect(sent.at('C:\\Game\\Player.cs', 12)?.id).toBe(7)
    expect(sent.byId(7)?.path).toBe('C:\\Game\\Player.cs')
    expect(sent.emulating).toBe(true)

    // Sent again (another breakpoint added in the file): same line and hit count, so the count carries on.
    sent.record('C:\\Game\\Player.cs', [{ ...sentAt(counted.emulate, 12), id: 8 }, sentAt(null, 20)])
    expect(sent.at('C:\\Game\\Player.cs', 12)?.hits).toBe(3)
    // A different hit count starts again.
    sent.record('C:\\Game\\Player.cs', [sentAt({ hitCount: { mode: 'equal', count: 6 }, suspend: true }, 12)])
    expect(sent.at('C:\\Game\\Player.cs', 12)?.hits).toBe(0)

    sent.record('C:\\Game\\Player.cs', [])
    expect(sent.emulating).toBe(false)
  })
})
