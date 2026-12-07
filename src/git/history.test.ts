import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
// Node's types aren't installed for the app; these tests run in Node.
// @ts-expect-error no types for node:fs
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
// @ts-expect-error no types for node:os
import { tmpdir } from 'node:os'
// @ts-expect-error no types for node:path
import { join } from 'node:path'

/**
 * The Git view's commands, run by real git against a throwaway repository in
 * a temporary folder: the log, histories, stashes and the commit actions.
 */

const env = { ...(globalThis as any).process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' }

// Whisk's `git` command, as the Rust side runs it.
vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, a: any) => {
    // @ts-expect-error no types for node:child_process
    const { spawnSync } = await import('node:child_process')
    // @ts-expect-error no types for node:fs
    const fs = await import('node:fs')
    if (cmd === 'git') {
      const out = spawnSync('git', a.args, { cwd: a.cwd, input: a.stdin ?? undefined, encoding: 'utf8', env })
      return { code: out.status ?? -1, stdout: out.stdout, stderr: out.stderr }
    }
    if (cmd === 'path_state') return fs.existsSync(a.path) ? 'used' : 'missing'
    return null
  }
}))

const { runGit } = await import('./git')
const { layoutGraph, newGraph } = await import('./graph')
const history = await import('./history')
const store = await import('./store')
const { useStore } = await import('../store/store')

let dir = ''
let home = ''
let clock = 1_700_000_000
const git = (...args: string[]) => {
  // A minute between commits, so they come out in a known order.
  clock += 60
  env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = `${clock} +0000`
  return runGit(dir, args)
}
const write = (name: string, text: string) => writeFileSync(join(dir, name), text)
const read = (name: string) => readFileSync(join(dir, name), 'utf8')
const commit = async (message: string) => {
  await git('add', '-A')
  await git('commit', '-q', '-m', message)
  return (await git('rev-parse', 'HEAD')).trim()
}
const lastToast = () => useStore.getState().toasts.at(-1)?.message ?? ''
/** Nine lines, with the given ones in capitals: changes far enough apart not to collide. */
const lines = (...shouted: number[]) =>
  ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'].map((w, i) => (shouted.includes(i + 1) ? w.toUpperCase() : w)).join('\n') + '\n'

const hashes: Record<string, string> = {}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'whisk-git-'))
  // Nobody's own git settings (signing, hooks, line endings) get in the way.
  home = mkdtempSync(join(tmpdir(), 'whisk-git-config-'))
  writeFileSync(join(home, 'config'), '')
  env.GIT_CONFIG_GLOBAL = join(home, 'config')
  await git('init', '-q', '-b', 'main')
  await git('config', 'user.name', 'Ada Lovelace')
  await git('config', 'user.email', 'ada@example.com')
  write('a.txt', lines())
  hashes.first = await commit('First commit')
  write('a.txt', lines(2))
  hashes.two = await commit('Shout two')
  await git('switch', '-q', '-c', 'feature')
  write('f.txt', 'feature\n')
  hashes.feature = await commit('Add feature file')
  await git('switch', '-q', 'main')
  write('a.txt', lines(2, 8))
  hashes.eight = await commit('Shout eight')
  await git('merge', '-q', '--no-edit', 'feature')
  hashes.merge = (await git('rev-parse', 'HEAD')).trim()
  await git('tag', 'v1.0')
  await git('mv', 'a.txt', 'b with space.txt')
  hashes.rename = await commit('Rename a to b')
  write('b with space.txt', lines(2, 5, 8))
  hashes.five = await commit('Shout five')
  store.useGit.setState({ repo: dir })
})

afterAll(() => {
  for (const d of [dir, home]) if (d) rmSync(d, { recursive: true, force: true })
})

const log = (filter = '', branch: string | null = null) => ({ kind: 'log' as const, filter, branch })

describe('the log', () => {
  it('lists every branch’s commits with labels, children before parents, and lays out the merge', async () => {
    const commits = await history.loadCommits(dir, log(), 0)
    expect(commits.map((c) => c.subject)).toEqual([
      'Shout five',
      'Rename a to b',
      "Merge branch 'feature'",
      'Shout eight',
      'Add feature file',
      'Shout two',
      'First commit'
    ])
    expect(commits[0].refs).toEqual([{ name: 'main', kind: 'branch', current: true }])
    expect(commits[2]).toMatchObject({ parents: [hashes.eight, hashes.feature], refs: [{ name: 'v1.0', kind: 'tag' }] })
    expect(commits[4].refs).toEqual([{ name: 'feature', kind: 'branch' }])
    const rows = layoutGraph(newGraph(), commits)
    expect(rows[4].lane).toBe(1)
    expect(Math.max(...rows.map((r) => r.width))).toBe(2)
  })

  it('pages with skip, and filters by message, hash or branch', async () => {
    const page = await history.loadCommits(dir, log(), 2, 3)
    expect(page.map((c) => c.subject)).toEqual(["Merge branch 'feature'", 'Shout eight', 'Add feature file'])
    expect((await history.loadCommits(dir, log('SHOUT'), 0)).map((c) => c.subject)).toEqual(['Shout five', 'Shout eight', 'Shout two'])
    expect((await history.loadCommits(dir, log(hashes.rename.slice(0, 8)), 0)).map((c) => c.subject)).toEqual(['Rename a to b'])
    expect((await history.loadCommits(dir, log('', 'refs/heads/feature'), 0)).map((c) => c.subject)).toEqual([
      'Add feature file',
      'Shout two',
      'First commit'
    ])
  })

  it('lists what a commit changed, against its first parent', async () => {
    expect(await history.loadChanges(dir, { hash: hashes.rename, parents: [hashes.merge] })).toEqual([
      { path: 'b with space.txt', from: 'a.txt', status: 'renamed' }
    ])
    expect(await history.loadChanges(dir, { hash: hashes.first, parents: [] })).toEqual([{ path: 'a.txt', status: 'added' }])
    expect(await history.loadChanges(dir, { hash: hashes.merge, parents: [hashes.eight, hashes.feature] })).toEqual([{ path: 'f.txt', status: 'added' }])
    expect(await history.commitMessage(dir, hashes.two)).toBe('Shout two')
  })
})

describe('histories', () => {
  it('follows a file across its rename', async () => {
    const commits = await history.loadCommits(dir, { id: 'f', kind: 'file', path: 'b with space.txt', dir: false }, 0)
    expect(commits.map((c) => [c.subject, c.path, c.from])).toEqual([
      ['Shout five', 'b with space.txt', undefined],
      ['Rename a to b', 'b with space.txt', 'a.txt'],
      ['Shout eight', 'a.txt', undefined],
      ['Shout two', 'a.txt', undefined],
      ['First commit', 'a.txt', undefined]
    ])
    expect((await history.loadCommits(dir, { id: 'd', kind: 'file', path: '', dir: true }, 0, 2)).map((c) => c.subject)).toEqual([
      'Shout five',
      'Rename a to b'
    ])
  })

  it('finds the commits that changed some lines, with each change, across the rename', async () => {
    const commits = await history.loadCommits(dir, { id: 'l', kind: 'lines', path: 'b with space.txt', from: 2, to: 5 }, 0)
    expect(commits.map((c) => [c.subject, c.path])).toEqual([
      ['Shout five', 'b with space.txt'],
      ['Shout two', 'a.txt'],
      ['First commit', 'a.txt']
    ])
    expect(commits[0].patch).toContain('-five\n+FIVE')
    expect(commits[1].patch).toContain('-two\n+TWO')
  })
})

describe('stashes', () => {
  it('stashes changes with new files, lists them, shows their files, and pops them', async () => {
    write('b with space.txt', 'changed\n')
    write('new.txt', 'new\n')
    await store.stashChanges('Half done', true)
    expect(existsSync(join(dir, 'new.txt'))).toBe(false)
    expect(read('b with space.txt')).toBe(lines(2, 5, 8))

    await history.refreshStashes()
    const [stash] = history.useHistory.getState().stashes
    expect(stash).toMatchObject({ index: 0, branch: 'main', message: 'Half done', wip: false })
    expect(stash.parents).toHaveLength(3)
    expect(await history.loadStashChanges(dir, stash)).toEqual([
      { path: 'b with space.txt', status: 'modified' },
      { path: 'new.txt', status: 'untracked' }
    ])

    await store.applyStash(stash, true)
    expect(read('new.txt')).toBe('new\n')
    expect(read('b with space.txt')).toBe('changed\n')
    await history.refreshStashes()
    expect(history.useHistory.getState().stashes).toEqual([])
  })

  it('applies a stash and keeps it, then drops it by its hash', async () => {
    await store.stashChanges('', false)
    // Without new files, the new file stays put.
    expect(read('new.txt')).toBe('new\n')
    await history.refreshStashes()
    const [stash] = history.useHistory.getState().stashes
    expect(stash).toMatchObject({ wip: true, branch: 'main', message: `${hashes.five.slice(0, 7)} Shout five` })
    await store.applyStash(stash, false)
    expect(read('b with space.txt')).toBe('changed\n')
    await store.dropStash(stash)
    await history.refreshStashes()
    expect(history.useHistory.getState().stashes).toEqual([])
    await store.dropStash(stash)
    expect(lastToast()).toBe('That stash isn’t there any more.')
    await git('checkout', '--', '.')
    await git('clean', '-fq')
  })

  it('says when a stash applies with conflicts, and keeps it', async () => {
    write('b with space.txt', 'stashed\n')
    await store.stashChanges('Clash', false)
    write('b with space.txt', 'committed\n')
    await commit('Clash with the stash')
    await history.refreshStashes()
    const [stash] = history.useHistory.getState().stashes
    await store.applyStash(stash, true)
    expect(lastToast()).toBe('The stash applied with conflicts, so it’s been kept. Resolve them, then commit.')
    await history.refreshStashes()
    expect(history.useHistory.getState().stashes).toHaveLength(1)
    await git('reset', '-q', '--hard', 'HEAD~1')
    await store.dropStash(stash)
  })
})

describe('commit actions', () => {
  it('creates a branch at a commit, switching to it or not', async () => {
    await store.createBranchAt('at-two', hashes.two, false)
    expect((await git('rev-parse', 'at-two')).trim()).toBe(hashes.two)
    expect((await git('branch', '--show-current')).trim()).toBe('main')
    await store.createBranchAt('side', hashes.merge, true)
    expect((await git('branch', '--show-current')).trim()).toBe('side')
    expect(read('a.txt')).toBe(lines(2, 8))
  })

  it('cherry-picks a commit, and backs out when its changes are already here', async () => {
    const [five] = await history.loadCommits(dir, log('Shout five'), 0)
    await store.cherryPick(five)
    expect(read('a.txt')).toBe(lines(2, 5, 8))
    expect(lastToast()).toBe(`Cherry-picked ${five.hash.slice(0, 7)}.`)
    await store.cherryPick(five)
    expect(lastToast()).toMatch(/^Nothing to cherry-pick/)
    expect(existsSync(join(dir, '.git', 'CHERRY_PICK_HEAD'))).toBe(false)
  })

  it('reverts a commit in a new commit, and says so when it stops on conflicts', async () => {
    const [eight] = await history.loadCommits(dir, log('Shout eight'), 0)
    await store.revertCommit(eight)
    expect(read('a.txt')).toBe(lines(2, 5))
    expect((await git('log', '-1', '--format=%s')).trim()).toBe('Revert "Shout eight"')

    const [two] = await history.loadCommits(dir, log('Shout two'), 0)
    write('a.txt', lines(5).replace('two', 'zwei'))
    await commit('Change two again')
    await store.revertCommit(two)
    expect(lastToast()).toMatch(/stopped on conflicts/)
    await git('revert', '--abort')
  })

  it('reverts a merge against the branch it was merged into', async () => {
    await git('switch', '-q', 'main')
    const [merge] = await history.loadCommits(dir, log('Merge'), 0)
    await store.revertCommit(merge)
    expect(existsSync(join(dir, 'f.txt'))).toBe(false)
  })

  it('checks out a commit without a branch', async () => {
    await store.checkoutCommit(hashes.first)
    expect((await git('rev-parse', 'HEAD')).trim()).toBe(hashes.first)
    expect((await git('branch', '--show-current')).trim()).toBe('')
    expect(store.useGit.getState().status?.branch).toBeNull()
  })
})
