import { create } from 'zustand'
import { Chunk } from '@codemirror/merge'
import type { EditorView } from '@codemirror/view'
import { useStore, type MenuItem } from '../store/store'
import { usePanel } from '../store/panel'
import { ipc } from '../lib/ipc'
import { baseName } from '../lib/paths'
import { changesField } from './gutter'
import {
  absolutePath,
  age,
  committedLines,
  LOG_FORMAT,
  parseLog,
  parseNameStatus,
  parseStashes,
  repoRelative,
  runGit,
  STASH_FORMAT,
  tryGit,
  type ChangedFile,
  type Commit,
  type Stash
} from './git'
import { applyStash, checkoutCommit, cherryPick, createBranchAt, dropStash, headText, revertCommit, stashChanges, useGit } from './store'

/**
 * Rider's Git tool window, minus the window: the log, a file's or a
 * selection's history, and the stash list, with what you can do to a commit
 * or a stash. Anything that changes files asks first.
 */

/** A file's (or folder's) history, or the history of some of a file's lines, open as a tab in the Git panel. */
export type HistoryTab =
  | { id: string; kind: 'file'; path: string; dir: boolean }
  | { id: string; kind: 'lines'; path: string; from: number; to: number }

/** What a list of commits shows: the whole log, or a history. */
export type LogSource = { kind: 'log'; filter: string; branch: string | null } | HistoryTab

/** A small form: one text box, maybe a checkbox. */
export interface GitDialog {
  title: string
  label: string
  value: string
  placeholder?: string
  /** The text box can't be left empty. */
  required?: boolean
  check?: { label: string; on: boolean }
  confirm: string
  run(text: string, checked: boolean): void
}

interface HistoryState {
  tabs: HistoryTab[]
  /** 'log', 'stashes' or a history tab's id. */
  active: string
  /** The log's filters: text in commit messages, and a ref to show the history of (all branches when null). */
  filter: string
  branch: string | null
  stashes: Stash[]
  dialog: GitDialog | null
}

export const useHistory = create<HistoryState>(() => ({ tabs: [], active: 'log', filter: '', branch: null, stashes: [], dialog: null }))

const toast = (message: string, kind?: 'info' | 'success' | 'error') => useStore.getState().toast(message, kind)
export const short = (hash: string) => hash.slice(0, 7)

export const PAGE = 200
const MAX_TABS = 8

const LOG = ['-c', 'core.quotePath=false', '-c', 'log.showSignature=false', 'log', '--no-color', '--decorate=full', `--format=${LOG_FORMAT}`]

export function tabTitle(tab: HistoryTab): string {
  const name = tab.path ? baseName(tab.path) : 'Project'
  return tab.kind === 'lines' ? `${name}:${tab.from}–${tab.to}` : name
}

/** Commits `skip` onwards, `count` of them, newest first. */
export async function loadCommits(repo: string, source: LogSource, skip: number, count = PAGE): Promise<Commit[]> {
  const args = [...LOG, `--skip=${skip}`, `--max-count=${count}`]
  if (source.kind === 'log') {
    // The graph needs every child before its parents, which git's quicker default order doesn't
    // promise when clocks disagree or commits share a second. Filtered lists have no graph.
    if (source.filter) args.push('--regexp-ignore-case', '--fixed-strings', `--grep=${source.filter}`)
    else args.push('--date-order')
    args.push(...(source.branch ? [source.branch] : ['--branches', '--remotes', '--tags', 'HEAD']), '--')
  } else if (source.kind === 'file') {
    // Following renames works for one file only.
    args.push(...(source.dir ? [] : ['--follow', '--name-status']), '--', source.path || '.')
  } else {
    args.push('--src-prefix=a/', '--dst-prefix=b/', '--no-ext-diff', `-L${source.from},${source.to}:${source.path}`)
  }
  const commits = parseLog(await runGit(repo, args))
  // A hash typed into the filter finds that commit too.
  if (source.kind === 'log' && skip === 0 && /^[0-9a-f]{4,40}$/i.test(source.filter)) {
    const found = parseLog((await tryGit(repo, [...LOG, '-1', `${source.filter}^{commit}`, '--'])) ?? '')[0]
    if (found && !commits.some((c) => c.hash === found.hash)) commits.unshift(found)
  }
  return commits
}

const DIFF_TREE = ['-c', 'core.quotePath=false', 'diff-tree', '--no-color', '-r', '-z', '-M', '--name-status', '--no-commit-id']

/** The files a commit changed, against its first parent. */
export async function loadChanges(repo: string, commit: { hash: string; parents: string[] }): Promise<ChangedFile[]> {
  const range = commit.parents.length ? [commit.parents[0], commit.hash] : ['--root', commit.hash]
  return parseNameStatus(await runGit(repo, [...DIFF_TREE, ...range]))
}

export async function commitMessage(repo: string, hash: string): Promise<string> {
  return (await runGit(repo, ['-c', 'log.showSignature=false', 'show', '-s', '--no-color', '--format=%B', hash])).trim()
}

/** A stash's files: changes to tracked files, then any new files it kept (in its third parent). */
export async function loadStashChanges(repo: string, stash: Stash): Promise<ChangedFile[]> {
  const tracked = parseNameStatus(await runGit(repo, [...DIFF_TREE, stash.parents[0], stash.hash]))
  if (stash.parents.length < 3) return tracked
  const fresh = await runGit(repo, ['ls-tree', '-r', '-z', '--name-only', stash.parents[2]])
  return [...tracked, ...fresh.split('\0').filter(Boolean).map((path): ChangedFile => ({ path, status: 'untracked' }))]
}

export async function refreshStashes() {
  const repo = useGit.getState().repo
  if (!repo) return useHistory.setState({ stashes: [] })
  const raw = await tryGit(repo, ['stash', 'list', '--no-color', `--format=${STASH_FORMAT}`])
  if (useGit.getState().repo === repo) useHistory.setState({ stashes: parseStashes(raw ?? '') })
}

/** Local and remote branches, for the log's branch filter. */
export async function listRefs(repo: string): Promise<string[]> {
  const out = (await tryGit(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'])) ?? ''
  return out.split('\n').filter((r) => r && !r.endsWith('/HEAD'))
}

/** A file's text at a commit; empty when it isn't there. */
async function textAt(repo: string, rev: string, path: string): Promise<string> {
  const text = (await tryGit(repo, ['show', `${rev}:${path}`])) ?? ''
  return text.includes('\0') ? '(A binary file)' : text
}

interface Side {
  rev: string | null
  title: string
}

async function openChange(key: string, title: string, file: ChangedFile, before: Side, after: Side) {
  const repo = useGit.getState().repo
  if (!repo) return
  const [left, right] = await Promise.all([
    before.rev ? textAt(repo, before.rev, file.from ?? file.path) : '',
    after.rev ? textAt(repo, after.rev, file.path) : ''
  ])
  useStore.getState().openDiff(key, title, { leftTitle: before.title, left, rightTitle: after.title, right, path: absolutePath(repo, file.path) })
}

/** Opens what a commit did to one file, side by side with how it was before. */
export function openCommitChange(commit: { hash: string; parents: string[] }, file: ChangedFile, key = `commit:${commit.hash}:${file.path}`) {
  const parent = commit.parents[0] ?? null
  return openChange(
    key,
    `${baseName(file.path)} @ ${short(commit.hash)}`,
    file,
    { rev: parent, title: parent ? `${file.from ?? file.path} · ${short(parent)}` : 'Before the first commit' },
    { rev: commit.hash, title: `${file.path} · ${short(commit.hash)}` }
  )
}

/** Opens a stashed change to one file, against the commit it was stashed on. */
export function openStashChange(stash: Stash, file: ChangedFile) {
  const fresh = file.status === 'untracked'
  return openChange(
    `stash:${stash.hash}:${file.path}`,
    `${baseName(file.path)} (stashed)`,
    file,
    { rev: fresh ? null : stash.parents[0], title: fresh ? 'New file' : `${file.from ?? file.path} · ${short(stash.parents[0])}` },
    { rev: fresh ? stash.parents[2] : stash.hash, title: `${file.path} · stashed` }
  )
}

/** In a history tab, picking a commit shows its change to the file, reusing one diff tab per history. */
export function openHistoryChange(tab: HistoryTab, commit: Commit) {
  if (tab.kind === 'file' && tab.dir) return
  const file: ChangedFile = { path: commit.path ?? tab.path, from: commit.from, status: 'modified' }
  return openCommitChange(commit, file, `history:${tab.id}`)
}

export function showGit(tab = 'log') {
  if (!useGit.getState().repo) return toast('This folder isn’t in a git repository.')
  useHistory.setState({ active: tab })
  usePanel.getState().show('git')
}

/** Alt+9, as in Rider. */
export function toggleGit() {
  const panel = usePanel.getState()
  if (panel.open && panel.view === 'git') panel.close()
  else showGit(useHistory.getState().active)
}

function openTab(tab: HistoryTab) {
  useHistory.setState((s) => ({ tabs: [...s.tabs.filter((t) => t.id !== tab.id), tab].slice(-MAX_TABS) }))
  showGit(tab.id)
}

export function closeHistoryTab(id: string) {
  useHistory.setState((s) => ({ tabs: s.tabs.filter((t) => t.id !== id), active: s.active === id ? 'log' : s.active }))
}

/** The repository and a path's place in it, or null (with a word why) when it's outside. */
function inRepo(path: string): { repo: string; rel: string } | null {
  const repo = useGit.getState().repo
  const rel = repo ? repoRelative(repo, path) : null
  if (!repo || rel === null) {
    toast('This file isn’t in a git repository.')
    return null
  }
  return { repo, rel }
}

export function showFileHistory(path: string, dir = false) {
  const where = inRepo(path)
  if (where) openTab({ id: `file:${where.rel}`, kind: 'file', path: where.rel, dir })
}

/** `git log -L` on the selected lines, or the cursor's line, as they were in the last commit. */
export async function showSelectionHistory(view: EditorView, path: string) {
  const where = inRepo(path)
  if (!where) return
  const { doc, selection } = view.state
  let { base, chunks } = view.state.field(changesField, false) ?? { base: null, chunks: [] }
  if (!base) {
    // The change markers may not have loaded the last commit's text yet.
    const head = await headText(path)
    if (head === null) return toast('This file hasn’t been committed yet.')
    base = view.state.toText(head)
    chunks = Chunk.build(base, doc)
  }
  const { from, to } = selection.main
  const first = doc.lineAt(from).number
  // A selection of whole lines ends at the start of the next one.
  const last = Math.max(first, doc.lineAt(to).number - (to > from && doc.lineAt(to).from === to ? 1 : 0))
  const lines = committedLines(chunks, base, doc, first, last)
  if (!lines) return toast(first === last ? 'This line is new since the last commit.' : 'These lines are new since the last commit.')
  openTab({ id: `lines:${where.rel}:${lines[0]}-${lines[1]}`, kind: 'lines', path: where.rel, from: lines[0], to: lines[1] })
}

/** The editor's right-click menu: history for the file and for the selection. */
export function editorHistoryItems(view: EditorView, path: string): MenuItem[] {
  const repo = useGit.getState().repo
  if (!repo || !repoRelative(repo, path)) return []
  return [
    { type: 'divider' },
    { type: 'header', label: 'Git' },
    { label: 'Show history', onSelect: () => showFileHistory(path) },
    {
      label: view.state.selection.main.empty ? 'Show history for this line' : 'Show history for selection',
      onSelect: () => void showSelectionHistory(view, path)
    }
  ]
}

/** The explorer's right-click menu. */
export function explorerHistoryItems(path: string, dir: boolean): MenuItem[] {
  const repo = useGit.getState().repo
  if (!repo || repoRelative(repo, path) === null) return []
  return [{ label: 'Show history', onSelect: () => showFileHistory(path, dir) }]
}

export function openStashDialog() {
  const { repo, status } = useGit.getState()
  if (!repo) return
  const unsaved = Object.values(useStore.getState().dirty).some(Boolean)
  if (!status?.files.length && !unsaved) return toast('There are no changes to stash.')
  const onlyNew = !!status?.files.length && status.files.every((f) => f.status === 'untracked')
  useHistory.setState({
    dialog: {
      title: 'Stash changes',
      label: 'Message',
      value: '',
      placeholder: status?.branch ? `WIP on ${status.branch}` : 'Optional',
      check: { label: 'Include new files', on: onlyNew },
      confirm: 'Stash',
      run: (message, untracked) => void stashChanges(message.trim(), untracked)
    }
  })
}

export const showStashes = () => showGit('stashes')

const quoted = (text: string) => `“${text.length > 60 ? text.slice(0, 58) + '…' : text}”`
const describe = (c: Commit) => `${short(c.hash)} ${quoted(c.subject)}`
const currentBranch = () => useGit.getState().status?.branch ?? null

export function copyHash(hash: string) {
  void ipc.copyText(hash).then(() => toast(`Copied ${short(hash)}.`))
}

export function askCheckout(c: Commit) {
  const ok = window.confirm(
    `Check out ${describe(c)}?\n\nYou won’t be on a branch: you can look around and build, but commits you make won’t belong to any branch unless you create one. Switch back to a branch from the branch menu in the status bar.`
  )
  if (ok) void checkoutCommit(c.hash)
}

export function askCreateBranch(c: Commit) {
  useHistory.setState({
    dialog: {
      title: `Create a branch at ${short(c.hash)}`,
      label: 'Name',
      value: '',
      required: true,
      check: { label: 'Switch to it', on: true },
      confirm: 'Create branch',
      run: (name, switchTo) => void createBranchAt(name.trim(), c.hash, switchTo)
    }
  })
}

export async function askCherryPick(c: Commit) {
  const repo = useGit.getState().repo
  if (!repo) return
  const branch = currentBranch()
  if ((await tryGit(repo, ['merge-base', '--is-ancestor', c.hash, 'HEAD'])) !== null) {
    return toast(`${short(c.hash)} is already on ${branch ?? 'the current commit'}.`)
  }
  if (window.confirm(`Cherry-pick ${describe(c)} onto ${branch ?? 'the current commit'}?\n\nThis makes a new commit with the same changes.`)) void cherryPick(c)
}

export function askRevert(c: Commit) {
  const branch = currentBranch()
  if (window.confirm(`Revert ${describe(c)}?\n\nThis makes a new commit${branch ? ` on ${branch}` : ''} that undoes its changes.`)) void revertCommit(c)
}

/** What you can do to a commit in the log or a history. */
export function commitMenuItems(c: Commit, extra: MenuItem[] = []): MenuItem[] {
  const busy = !!useGit.getState().busy
  const branch = currentBranch()
  const when = (run: () => void) => (busy ? undefined : run)
  return [
    { type: 'header', label: c.subject.length > 60 ? c.subject.slice(0, 58) + '…' : c.subject },
    { type: 'header', label: `${c.author} · ${age(c.time)} · ${short(c.hash)}` },
    { type: 'divider' },
    ...extra,
    { label: 'Copy commit hash', onSelect: () => copyHash(c.hash) },
    { type: 'divider' },
    { label: 'Check out this commit…', onSelect: when(() => askCheckout(c)) },
    { label: 'Create branch here…', onSelect: when(() => askCreateBranch(c)) },
    { type: 'divider' },
    { label: branch ? `Cherry-pick onto ${branch}…` : 'Cherry-pick…', onSelect: when(() => void askCherryPick(c)) },
    { label: 'Revert commit…', onSelect: when(() => askRevert(c)) }
  ]
}

const stashName = (s: Stash) => quoted(s.wip ? `WIP on ${s.branch}: ${s.message}` : s.message)

export function askApplyStash(s: Stash, pop: boolean) {
  const ok = window.confirm(
    pop
      ? `Apply the stash ${stashName(s)} to your files and drop it from the list?`
      : `Apply the stash ${stashName(s)} to your files? It stays in the list.`
  )
  if (ok) void applyStash(s, pop)
}

export function askDropStash(s: Stash) {
  if (window.confirm(`Drop the stash ${stashName(s)}? Its changes will be lost. This can’t be undone.`)) void dropStash(s)
}

export function stashMenuItems(s: Stash): MenuItem[] {
  const busy = !!useGit.getState().busy
  return [
    { label: 'Apply…', onSelect: busy ? undefined : () => askApplyStash(s, false) },
    { label: 'Pop…', hint: 'Apply and drop', onSelect: busy ? undefined : () => askApplyStash(s, true) },
    { type: 'divider' },
    { label: 'Drop…', onSelect: busy ? undefined : () => askDropStash(s) }
  ]
}
