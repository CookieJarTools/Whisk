import { beforeAll, describe, expect, it } from 'vitest'

// A stand-in for the browser's localStorage, installed before the stores load.
const storage = new Map<string, string>()
beforeAll(() => {
  ;(globalThis as any).localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k)
  }
})

describe('watches', () => {
  it('are kept per project, and come back when the project does', async () => {
    const { useStore } = await import('../store/store')
    const { addWatch, editWatch, installWatches, removeWatch, useWatches } = await import('./watches')
    useStore.setState({ root: 'F:\\Game' })
    installWatches()

    addWatch('player.health')
    addWatch('  enemies\n    .Count ')
    addWatch('player.health')
    expect(useWatches.getState().expressions).toEqual(['player.health', 'enemies .Count'])
    expect(JSON.parse(storage.get('whisk.watches.f:/game')!)).toEqual(['player.health', 'enemies .Count'])

    editWatch(1, 'enemies.Count')
    editWatch(0, '')
    expect(useWatches.getState().expressions).toEqual(['enemies.Count'])

    useStore.setState({ root: 'F:\\Other' })
    expect(useWatches.getState().expressions).toEqual([])
    addWatch('x')
    removeWatch(0)
    expect(useWatches.getState().expressions).toEqual([])

    useStore.setState({ root: 'F:\\Game' })
    expect(useWatches.getState().expressions).toEqual(['enemies.Count'])
  })

  it('ignores a stored list that isn’t one', async () => {
    const { useStore } = await import('../store/store')
    const { useWatches } = await import('./watches')
    storage.set('whisk.watches.f:/broken', '{"not":"a list"}')
    storage.set('whisk.watches.f:/mixed', JSON.stringify(['a', 3, '', 'b']))
    useStore.setState({ root: 'F:\\Broken' })
    expect(useWatches.getState().expressions).toEqual([])
    useStore.setState({ root: 'F:\\Mixed' })
    expect(useWatches.getState().expressions).toEqual(['a', 'b'])
  })
})

describe('exception filters', () => {
  const NETCOREDBG = [
    { filter: 'user-unhandled', label: 'user-unhandled' },
    { filter: 'all', label: 'all' }
  ]
  const DEBUGPY = [
    { filter: 'raised', label: 'Raised Exceptions', default: false },
    { filter: 'uncaught', label: 'Uncaught Exceptions', default: true },
    { filter: 'userUnhandled', label: 'User Uncaught Exceptions', default: false }
  ]

  it('start from the adapter’s defaults, or what nothing catches, then remember the choice per adapter type', async () => {
    const { chooseFilters, chosenFilters, offerFilters, useExceptionFilters } = await import('./exceptions')
    expect(chosenFilters('coreclr', NETCOREDBG)).toEqual(['user-unhandled'])
    expect(chosenFilters('python', DEBUGPY)).toEqual(['uncaught'])

    offerFilters('coreclr', NETCOREDBG)
    chooseFilters('coreclr', ['all', 'user-unhandled'])
    expect(chosenFilters('coreclr', NETCOREDBG)).toEqual(['all', 'user-unhandled'])
    expect(chosenFilters('python', DEBUGPY)).toEqual(['uncaught'])
    // Filters the adapter no longer offers aren't sent.
    expect(chosenFilters('coreclr', [{ filter: 'all', label: 'all' }])).toEqual(['all'])

    const stored = JSON.parse(storage.get('whisk.exceptionFilters')!)
    expect(stored.coreclr).toEqual({ offered: NETCOREDBG, chosen: ['all', 'user-unhandled'] })
    expect(useExceptionFilters.getState().byType.coreclr.offered).toEqual(NETCOREDBG)
  })
})
