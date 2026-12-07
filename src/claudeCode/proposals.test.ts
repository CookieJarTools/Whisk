import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { ToolResult } from './protocol'

const disk = vi.hoisted(() => new Map<string, string>())
vi.mock('../lib/ipc', () => ({
  ipc: {
    readText: async (path: string) => {
      if (!disk.has(path)) throw new Error('not found')
      return disk.get(path)!
    }
  }
}))
vi.mock('../editor/actions', () => ({ reloadFromDisk: async () => {} }))

beforeAll(() => {
  const storage = new Map<string, string>()
  ;(globalThis as any).localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k)
  }
})

const texts = (result: ToolResult) => result.content.map((c) => c.text)
const same = (path: string) => path

async function setUp() {
  const { useStore } = await import('../store/store')
  const proposals = await import('./proposals')
  proposals.installProposals()
  useStore.setState({ root: '/game', tabs: [], paneActive: [null, null], focusedPane: 0, active: null })
  const diffTab = (name: string) => useStore.getState().tabs.find((t) => t.path === `diff:claude:${name}`)
  return { useStore, diffTab, ...proposals }
}

describe('Claude Code’s proposed edits', () => {
  it('shows the file on disk beside the proposal and answers with the accepted version', async () => {
    const { diffTab, openProposal } = await setUp()
    disk.set('/game/src/main.rs', 'fn main() {}\r\n')
    const args = { old_file_path: '/game/src/main.rs', new_file_path: '/game/src/main.rs', new_file_contents: 'fn main() { go() }\r\n', tab_name: 'A' }
    const answer = openProposal(args, 1, same)
    await vi.waitFor(() => expect(diffTab('A')).toBeDefined())
    const spec = diffTab('A')!.diff!
    expect(spec.left).toBe('fn main() {}\r\n')
    expect(spec.leftTitle).toBe('src/main.rs')
    expect(spec.right).toBe('fn main() { go() }\r\n')
    expect(spec.review!.prompt).toBe('Claude Code wants to change src/main.rs. You can edit its version on the right before accepting it.')

    spec.review!.accept('fn main() { go(); stop() }\n')
    expect(texts(await answer)).toEqual(['FILE_SAVED', 'fn main() { go(); stop() }\r\n'])
    expect(diffTab('A')).toBeUndefined()
  })

  it('rejects when the user rejects or closes the tab', async () => {
    const { useStore, diffTab, openProposal } = await setUp()
    const args = { old_file_path: '/game/new.rs', new_file_path: '/game/new.rs', new_file_contents: 'x', tab_name: 'B' }

    let answer = openProposal(args, 2, same)
    await vi.waitFor(() => expect(diffTab('B')).toBeDefined())
    expect(diffTab('B')!.diff!.leftTitle).toBe('new.rs (new file)')
    expect(diffTab('B')!.diff!.review!.prompt).toContain('wants to create new.rs')
    diffTab('B')!.diff!.review!.reject()
    expect(texts(await answer)).toEqual(['DIFF_REJECTED', 'B'])
    expect(diffTab('B')).toBeUndefined()

    answer = openProposal(args, 3, same)
    await vi.waitFor(() => expect(diffTab('B')).toBeDefined())
    useStore.getState().closeTab('diff:claude:B')
    expect(texts(await answer)).toEqual(['DIFF_REJECTED', 'B'])
  })

  it('closes proposals when Claude Code asks, answering any still waiting', async () => {
    const { diffTab, openProposal, closeProposal, closeAllProposals, dropProposal } = await setUp()
    const args = (tab_name: string) => ({ old_file_path: '/game/a.rs', new_file_path: '/game/a.rs', new_file_contents: 'y', tab_name })

    const first = openProposal(args('C'), 4, same)
    await vi.waitFor(() => expect(diffTab('C')).toBeDefined())
    expect(closeProposal('C')).toBe(true)
    expect(texts(await first)).toEqual(['DIFF_REJECTED', 'C'])
    expect(closeProposal('C')).toBe(false)

    const second = openProposal(args('D'), 5, same)
    void openProposal(args('E'), 6, same)
    await vi.waitFor(() => expect(diffTab('E')).toBeDefined())
    dropProposal(6)
    expect(diffTab('E')).toBeUndefined()
    expect(closeAllProposals()).toBe(1)
    expect(texts(await second)).toEqual(['DIFF_REJECTED', 'D'])
    expect(diffTab('D')).toBeUndefined()
  })
})
