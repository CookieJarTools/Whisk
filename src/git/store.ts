import { create } from 'zustand'
import { useStore } from '../store/store'
import { getView } from '../editor/views'
import { reloadFromDisk, onFileSaved } from '../editor/actions'
import { saveAllDirty } from '../editor/autoSave'
import { ipc } from '../lib/ipc'
import { absolutePath, GitError, parseStatus, repoRelative, runGit, tryGit, type Commit, type GitFile, type GitStatus, type Stash } from './git'

/**
 * The project's git repository: its status, kept fresh as files save and
 * Whisk regains focus, and the operations the Commit panel and status bar use.
 */

interface GitState {
  /** Repository root on disk, or null when the project isn't in one. */
  repo: string | null
  status: GitStatus | null
  /** What's running ("Pushing…"), for the panel and status bar. */
  busy: string | null
  /** Bumped when HEAD moves, so editors reload what they compare against. */
  headVersion: number
  /** Bumped after every operation, as any of them can move branches or stashes, so the log and stash list re-read. */
  refsVersion: number
}

export const useGit = create<GitState>(() => ({ repo: null, status: null, busy: null, headVersion: 0, refsVersion: 0 }))

const toast = (message: string, kind?: 'info' | 'success' | 'error') => useStore.getState().toast(message, kind)

let refreshing: Promise<void> | null = null
let again = false

/** Re-reads `git status`. Calls while one is running collapse into one more run. */
export function refreshGit(): Promise<void> {
  if (refreshing) {
    again = true
    return refreshing
  }
  refreshing = (async () => {
    do {
      again = false
      const repo = useGit.getState().repo
      if (!repo) break
      const raw = await tryGit(repo, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'])
      if (raw === null || useGit.getState().repo !== repo) break
      const status = parseStatus(raw)
      const prev = useGit.getState().status
      useGit.setState((s) => ({ status, headVersion: prev && prev.oid !== status.oid ? s.headVersion + 1 : s.headVersion }))
    } while (again)
  })().finally(() => {
    refreshing = null
  })
  return refreshing
}

/** Finds the repository the project lives in (if any) and reads its status. */
export async function openRepo(root: string | null) {
  useGit.setState({ repo: null, status: null, busy: null })
  if (!root) return
  const top = await tryGit(root, ['rev-parse', '--show-toplevel'])
  if (!top || useStore.getState().root !== root) return
  const repo = top.trim().split('/').join(root.includes('\\') ? '\\' : '/')
  useGit.setState((s) => ({ repo, headVersion: s.headVersion + 1 }))
  await refreshGit()
}

let installed = false

/** Keeps the status fresh: on save, when Whisk gets focus back, and when the folder changes. */
export function installGit() {
  if (installed) return
  installed = true
  onFileSaved(() => void refreshGit())
  window.addEventListener('focus', () => void refreshGit())
  let root = useStore.getState().root
  void openRepo(root)
  useStore.subscribe((s) => {
    if (s.root === root) return
    root = s.root
    void openRepo(root)
  })
}

/** The status of an open file, by its path on disk. */
export function fileStatus(path: string): GitFile | null {
  const { repo, status } = useGit.getState()
  if (!repo || !status) return null
  const rel = repoRelative(repo, path)
  return rel === null ? null : (status.files.find((f) => f.path === rel) ?? null)
}

/** A file's text in the last commit, or null when it's new (or outside the repository). */
export async function headText(path: string): Promise<string | null> {
  const repo = useGit.getState().repo
  const rel = repo ? repoRelative(repo, path) : null
  if (!repo || !rel) return null
  return tryGit(repo, ['show', `HEAD:${rel}`])
}

/** Runs an operation with a busy label, refreshing afterwards and reporting failures. */
async function operation<T>(label: string, run: (repo: string) => Promise<T>): Promise<T | null> {
  const repo = useGit.getState().repo
  if (!repo) return null
  useGit.setState({ busy: label })
  try {
    return await run(repo)
  } catch (e) {
    toast(e instanceof Error ? e.message : String(e), 'error')
    return null
  } finally {
    useGit.setState((s) => ({ busy: null, refsVersion: s.refsVersion + 1 }))
    await refreshGit()
  }
}

/**
 * Open, unchanged editors pick up what's now on disk (after a pull, checkout or
 * rollback), and close when git took their file away (a branch without it, a stash).
 */
async function reloadOpenFiles(only?: string[]) {
  const dirty = useStore.getState().dirty
  const wanted = only?.map((p) => p.toLowerCase())
  for (const tab of useStore.getState().tabs) {
    if (tab.diff || (wanted && !wanted.includes(tab.path.toLowerCase()))) continue
    if (dirty[tab.path] && !wanted) continue
    if (!getView(tab.path)) continue
    if (!dirty[tab.path] && (await ipc.pathState(tab.path).catch(() => 'used')) === 'missing') useStore.getState().closeTab(tab.path)
    else await reloadFromDisk(tab.path)
  }
}

/** Every path a commit of these files touches (a rename's old path too). */
function pathsOf(files: GitFile[]): string[] {
  return files.flatMap((f) => (f.from ? [f.path, f.from] : [f.path]))
}

export interface CommitOptions {
  amend?: boolean
  push?: boolean
}

/** Commits exactly these files, as Rider's commit checkboxes do, leaving anything else staged alone. */
export function commit(files: GitFile[], message: string, options: CommitOptions = {}) {
  return operation(options.push ? 'Committing and pushing…' : 'Committing…', async (repo) => {
    const paths = pathsOf(files)
    if (paths.length) await runGit(repo, ['add', '-A', '--', ...paths])
    const args = ['commit', '-m', message]
    if (options.amend) args.push('--amend')
    if (paths.length) args.push('--', ...paths)
    await runGit(repo, args)
    if (options.push) await pushCurrent(repo)
    toast(options.push ? 'Committed and pushed.' : `Committed ${files.length} file${files.length === 1 ? '' : 's'}.`, 'success')
    return true
  })
}

async function pushCurrent(repo: string) {
  const status = useGit.getState().status
  // A new branch has no upstream yet: publish it to origin.
  if (status?.branch && !status.upstream) await runGit(repo, ['push', '-u', 'origin', status.branch])
  else await runGit(repo, ['push'])
}

export const push = () => operation('Pushing…', async (repo) => {
  await pushCurrent(repo)
  toast('Pushed.', 'success')
})

export const fetch = () => operation('Fetching…', (repo) => runGit(repo, ['fetch', '--prune']))

export const pull = () =>
  operation('Pulling…', async (repo) => {
    const out = await runGit(repo, ['pull', '--ff-only'])
    await reloadOpenFiles()
    toast(/Already up to date/i.test(out) ? 'Already up to date.' : 'Pulled.', 'success')
  })

/** Throws away changes to these files, back to the last commit. New files are deleted. */
export function rollback(files: GitFile[]) {
  return operation('Rolling back…', async (repo) => {
    // A rename rolls back as: restore the old path, delete the new one.
    const tracked = files.flatMap((f) => (f.status === 'renamed' ? [f.from!] : f.status === 'untracked' || f.status === 'added' ? [] : [f.path]))
    const fresh = files.flatMap((f) => (f.status === 'untracked' || f.status === 'added' || f.status === 'renamed' ? [f.path] : []))
    if (tracked.length) await runGit(repo, ['restore', '--staged', '--worktree', '--source=HEAD', '--', ...tracked])
    if (fresh.length) {
      await tryGit(repo, ['rm', '--cached', '--quiet', '--', ...fresh])
      await runGit(repo, ['clean', '-f', '--', ...fresh])
      for (const rel of fresh) {
        const path = absolutePath(repo, rel).toLowerCase()
        const tab = useStore.getState().tabs.find((t) => t.path.toLowerCase() === path)
        if (tab) useStore.getState().closeTab(tab.path)
      }
    }
    await reloadOpenFiles(tracked.map((p) => absolutePath(repo, p)))
    useStore.getState().refreshTree()
  })
}

export async function listBranches(): Promise<{ name: string; current: boolean }[]> {
  const repo = useGit.getState().repo
  if (!repo) return []
  const out = await tryGit(repo, ['branch', '--format=%(HEAD)%(refname:short)'])
  return (out ?? '')
    .split('\n')
    .filter(Boolean)
    .map((l) => ({ name: l.slice(1), current: l[0] === '*' }))
}

export const checkout = (branch: string, create = false) =>
  operation(`Switching to ${branch}…`, async (repo) => {
    await runGit(repo, create ? ['switch', '-c', branch] : ['switch', branch])
    await reloadOpenFiles()
    useStore.getState().refreshTree()
    toast(`On ${branch}.`, 'success')
  })

const short = (hash: string) => hash.slice(0, 7)

/**
 * An operation that changes files. Unsaved edits are saved first, as Rider
 * does, so git sees what the editors show; editors reload afterwards, even
 * when git stopped part way.
 */
async function changingFiles<T>(label: string, run: (repo: string) => Promise<T>): Promise<T | null> {
  await saveAllDirty()
  return operation(label, async (repo) => {
    try {
      return await run(repo)
    } finally {
      await reloadOpenFiles()
      useStore.getState().refreshTree()
    }
  })
}

/** Whether git stopped with files left in conflict, rather than failing outright. */
async function hasConflicts(repo: string): Promise<boolean> {
  return !!(await tryGit(repo, ['diff', '--name-only', '--diff-filter=U']))?.trim()
}

export const checkoutCommit = (hash: string) =>
  changingFiles(`Checking out ${short(hash)}…`, async (repo) => {
    await runGit(repo, ['switch', '--detach', hash])
    toast(`Checked out ${short(hash)}. You’re not on a branch now.`, 'success')
  })

export const createBranchAt = (name: string, hash: string, switchTo: boolean) =>
  switchTo
    ? changingFiles(`Switching to ${name}…`, async (repo) => {
        await runGit(repo, ['switch', '-c', name, hash])
        toast(`On ${name}, at ${short(hash)}.`, 'success')
      })
    : operation(`Creating ${name}…`, async (repo) => {
        await runGit(repo, ['branch', name, hash])
        toast(`Created ${name} at ${short(hash)}.`, 'success')
      })

/** A merge is reverted or cherry-picked against its first parent, the branch it was merged into. */
const mainline = (commit: Commit) => (commit.parents.length > 1 ? ['-m', '1'] : [])

export const revertCommit = (commit: Commit) =>
  changingFiles(`Reverting ${short(commit.hash)}…`, async (repo) => {
    try {
      await runGit(repo, ['revert', '--no-edit', ...mainline(commit), commit.hash])
      toast(`Reverted ${short(commit.hash)} in a new commit.`, 'success')
    } catch (e) {
      if (!(await hasConflicts(repo))) throw e
      toast(`Reverting ${short(commit.hash)} stopped on conflicts. Resolve them and commit, or run git revert --abort.`, 'error')
    }
  })

export const cherryPick = (commit: Commit) =>
  changingFiles(`Cherry-picking ${short(commit.hash)}…`, async (repo) => {
    try {
      await runGit(repo, ['cherry-pick', ...mainline(commit), commit.hash])
      toast(`Cherry-picked ${short(commit.hash)}.`, 'success')
    } catch (e) {
      if (await hasConflicts(repo)) {
        toast(`Cherry-picking ${short(commit.hash)} stopped on conflicts. Resolve them and commit, or run git cherry-pick --abort.`, 'error')
      } else if (/now empty|nothing to commit/i.test(String(e))) {
        // Its changes are already here; git waits for a decision nobody needs to make.
        await tryGit(repo, ['cherry-pick', '--abort'])
        toast(`Nothing to cherry-pick: the changes in ${short(commit.hash)} are already here.`)
      } else throw e
    }
  })

export const stashChanges = (message: string, untracked: boolean) =>
  changingFiles('Stashing…', async (repo) => {
    const out = await runGit(repo, ['stash', 'push', ...(untracked ? ['--include-untracked'] : []), ...(message ? ['-m', message] : [])])
    const onlyNew = !untracked && useGit.getState().status?.files.some((f) => f.status === 'untracked')
    if (/No local changes/i.test(out)) toast(onlyNew ? 'Only new files have changed. Tick Include new files to stash them.' : 'There were no changes to stash.')
    else toast('Stashed your changes.', 'success')
  })

/** Where a stash is in the list now: others may have come or gone since it was shown. */
async function stashRef(repo: string, hash: string): Promise<string> {
  const index = (await runGit(repo, ['stash', 'list', '--format=%H'])).split('\n').indexOf(hash)
  if (index < 0) throw new GitError('That stash isn’t there any more.')
  return `stash@{${index}}`
}

/** Applies a stash's changes to the working files; `pop` drops it afterwards. */
export const applyStash = (stash: Stash, pop: boolean) =>
  changingFiles(pop ? 'Popping the stash…' : 'Applying the stash…', async (repo) => {
    const ref = await stashRef(repo, stash.hash)
    try {
      await runGit(repo, ['stash', pop ? 'pop' : 'apply', ref])
      toast(pop ? 'Applied the stash and dropped it.' : 'Applied the stash.', 'success')
    } catch (e) {
      if (!(await hasConflicts(repo))) throw e
      toast(`The stash applied with conflicts${pop ? ', so it’s been kept' : ''}. Resolve them, then commit.`, 'error')
    }
  })

export const dropStash = (stash: Stash) =>
  operation('Dropping the stash…', async (repo) => {
    await runGit(repo, ['stash', 'drop', await stashRef(repo, stash.hash)])
    toast('Dropped the stash.', 'success')
  })
