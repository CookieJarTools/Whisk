import { beforeAll, describe, expect, it } from 'vitest'

beforeAll(() => {
  const storage = new Map<string, string>()
  ;(globalThis as any).localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k)
  }
})

describe('describeBreakpoint', () => {
  it('says what a breakpoint does in a sentence', async () => {
    const { describeBreakpoint } = await import('./breakpoints')
    expect(describeBreakpoint({})).toBe('Stops here every time')
    expect(describeBreakpoint({ condition: 'hp < 10' })).toBe('Stops when hp < 10')
    expect(describeBreakpoint({ hitCount: { mode: 'equal', count: 3 } })).toBe('Stops on the 3rd hit')
    expect(describeBreakpoint({ condition: 'hp < 10', hitCount: { mode: 'atLeast', count: 2 } })).toBe('Stops when hp < 10, from the 2nd hit on')
    expect(describeBreakpoint({ logMessage: 'hp is {hp}', hitCount: { mode: 'every', count: 1 } })).toBe('Logs “hp is {hp}” on every hit')
    expect(describeBreakpoint({ logMessage: 'hp is {hp}', suspend: true, hitCount: { mode: 'every', count: 12 } })).toBe('Logs “hp is {hp}” and stops on every 12th hit')
    expect(describeBreakpoint({ logMessage: 'x', disabled: true })).toBe('Disabled logpoint')
  })

  it('writes ordinals', async () => {
    const { ordinal } = await import('./breakpoints')
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111].map(ordinal)).toEqual(['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '101st', '111th'])
  })
})
