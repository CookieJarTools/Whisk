import { invoke } from '@tauri-apps/api/core'
import type { Chunk } from '@codemirror/merge'
import type { Text } from '@codemirror/state'

/**
 * Talking to git: one Rust command runs `git` and this module reads its
 * output. Paths git prints are relative to the repository, with forward slashes.
 */

export interface GitOutput {
  code: number
  stdout: string
  stderr: string
}

export class GitError extends Error {}

export async function runGit(cwd: string, args: string[], stdin?: string): Promise<string> {
  const out = await invoke<GitOutput>('git', { cwd, args, stdin: stdin ?? null })
  if (out.code !== 0) throw new GitError((out.stderr || out.stdout).trim() || `git ${args[0]} failed`)
  return out.stdout
}

/** Like runGit, but null instead of an error (for "is this even a repo?" questions). */
export async function tryGit(cwd: string, args: string[], stdin?: string): Promise<string | null> {
  try {
    return await runGit(cwd, args, stdin)
  } catch {
    return null
  }
}

export type FileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflict'

export interface GitFile {
  /** Relative to the repository root, forward slashes. */
  path: string
  /** For renames: where it came from. */
  from?: string
  status: FileStatus
  /** Has changes in the index (will be committed). */
  staged: boolean
  /** Has changes in the working tree not yet staged. */
  unstaged: boolean
}

export interface GitStatus {
  /** The commit HEAD points at; null in a repository with no commits yet. */
  oid: string | null
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
  files: GitFile[]
}

function statusFrom(xy: string): FileStatus {
  if (xy.includes('A')) return 'added'
  if (xy.includes('D')) return 'deleted'
  if (xy.includes('R') || xy.includes('C')) return 'renamed'
  return 'modified'
}

/** Reads `git status --porcelain=v2 --branch -z`. */
export function parseStatus(raw: string): GitStatus {
  const status: GitStatus = { oid: null, branch: null, upstream: null, ahead: 0, behind: 0, files: [] }
  const fields = raw.split('\0')
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]
    if (!entry) continue
    if (entry.startsWith('# branch.oid ')) {
      const oid = entry.slice(13)
      status.oid = oid === '(initial)' ? null : oid
    } else if (entry.startsWith('# branch.head ')) {
      const head = entry.slice(14)
      status.branch = head === '(detached)' ? null : head
    } else if (entry.startsWith('# branch.upstream ')) {
      status.upstream = entry.slice(18)
    } else if (entry.startsWith('# branch.ab ')) {
      const [ahead, behind] = entry.slice(12).split(' ')
      status.ahead = Math.abs(Number(ahead))
      status.behind = Math.abs(Number(behind))
    } else if (entry.startsWith('1 ') || entry.startsWith('2 ')) {
      const parts = entry.split(' ')
      const xy = parts[1]
      const renamed = entry[0] === '2'
      // Type 1 has 8 fields before the path, type 2 one more (the rename score).
      const path = parts.slice(renamed ? 9 : 8).join(' ')
      const file: GitFile = { path, status: statusFrom(xy), staged: xy[0] !== '.', unstaged: xy[1] !== '.' }
      if (renamed) file.from = fields[++i]
      status.files.push(file)
    } else if (entry.startsWith('u ')) {
      const path = entry.split(' ').slice(10).join(' ')
      status.files.push({ path, status: 'conflict', staged: false, unstaged: true })
    } else if (entry.startsWith('? ')) {
      status.files.push({ path: entry.slice(2), status: 'untracked', staged: false, unstaged: true })
    }
  }
  return status
}

export interface BlameLine {
  hash: string
  author: string
  /** Seconds since 1970. */
  time: number
  summary: string
}

const UNCOMMITTED = /^0{40}$/

/** Reads `git blame --porcelain`: one entry per line of the file. */
export function parseBlame(raw: string): BlameLine[] {
  const commits = new Map<string, BlameLine>()
  const lines: BlameLine[] = []
  let current: BlameLine | null = null
  for (const line of raw.split('\n')) {
    const header = /^([0-9a-f]{40}) \d+ (\d+)/.exec(line)
    if (header) {
      const hash = header[1]
      current = commits.get(hash) ?? { hash, author: '', time: 0, summary: '' }
      commits.set(hash, current)
      if (UNCOMMITTED.test(hash)) {
        current.author = 'You'
        current.summary = 'Not committed yet'
      }
    } else if (current && line.startsWith('\t')) {
      lines.push(current)
    } else if (current && !UNCOMMITTED.test(current.hash)) {
      if (line.startsWith('author ')) current.author = line.slice(7)
      else if (line.startsWith('author-time ')) current.time = Number(line.slice(12))
      else if (line.startsWith('summary ')) current.summary = line.slice(8)
    }
  }
  return lines
}

export function isUncommitted(line: BlameLine): boolean {
  return UNCOMMITTED.test(line.hash)
}

/** "3 days ago", "2 years ago": the short age Rider shows beside blame. */
export function age(seconds: number, now = Date.now() / 1000): string {
  const units: [number, string][] = [
    [365 * 86400, 'year'],
    [30 * 86400, 'month'],
    [7 * 86400, 'week'],
    [86400, 'day'],
    [3600, 'hour'],
    [60, 'minute']
  ]
  const diff = Math.max(0, now - seconds)
  for (const [size, name] of units) {
    const n = Math.floor(diff / size)
    if (n >= 1) return `${n} ${name}${n === 1 ? '' : 's'} ago`
  }
  return 'just now'
}

export interface Ref {
  /** As people say it: `main`, `origin/main`, `v1.0`. */
  name: string
  kind: 'branch' | 'remote' | 'tag' | 'head'
  /** The branch HEAD is on. */
  current?: boolean
}

export interface Commit {
  hash: string
  parents: string[]
  author: string
  email: string
  /** Seconds since 1970. */
  time: number
  refs: Ref[]
  subject: string
  /** In a file's history: the file's path in this commit, and its path before when this commit renamed it. */
  path?: string
  from?: string
  /** In a selection's history: this commit's change to those lines, as a unified diff. */
  patch?: string
}

/** What `parseLog` reads: each commit starts a record, and any `--name-status` or `-L` output follows it. */
export const LOG_FORMAT = '%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1f'

/** Reads `%D` from `git log --decorate=full`: "HEAD -> refs/heads/main, refs/remotes/origin/main, tag: refs/tags/v1". */
export function parseRefs(decorations: string): Ref[] {
  const refs: Ref[] = []
  // Ref names can hold commas but not spaces.
  for (const item of decorations.split(', ').map((r) => r.trim())) {
    if (item === 'HEAD') refs.push({ name: 'HEAD', kind: 'head' })
    else if (item.startsWith('HEAD -> refs/heads/')) refs.push({ name: item.slice(19), kind: 'branch', current: true })
    else if (item.startsWith('refs/heads/')) refs.push({ name: item.slice(11), kind: 'branch' })
    else if (item.startsWith('tag: refs/tags/')) refs.push({ name: item.slice(15), kind: 'tag' })
    // A remote's HEAD only repeats which of its branches is the default.
    else if (item.startsWith('refs/remotes/') && !item.endsWith('/HEAD')) refs.push({ name: item.slice(13), kind: 'remote' })
  }
  return refs
}

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }

/** Undoes git's quoting of unusual paths: `"tab\there"`, or `"caf\303\251"` (octal UTF-8 bytes). */
export function unquotePath(path: string): string {
  if (path.length < 2 || !path.startsWith('"') || !path.endsWith('"')) return path
  const bytes: number[] = []
  const body = path.slice(1, -1)
  const encoder = new TextEncoder()
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '\\') {
      bytes.push(...encoder.encode(body[i]))
      continue
    }
    const next = body[++i]
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(body.slice(i, i + 3), 8))
      i += 2
    } else bytes.push(ESCAPES[next] ?? next.charCodeAt(0))
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}

/** The path on a `--- a/x` or `+++ b/x` line, or null for /dev/null. Git ends names with spaces in a tab. */
function patchPath(line: string): string | null {
  const name = unquotePath(line.slice(4).replace(/\t$/, ''))
  return name === '/dev/null' ? null : name.slice(2)
}

/** Reads `git log --format=LOG_FORMAT`, with what `--name-status` or `-L` printed after each commit. */
export function parseLog(raw: string): Commit[] {
  const commits: Commit[] = []
  for (const record of raw.split('\x1e').slice(1)) {
    const fields: string[] = []
    let at = 0
    while (fields.length < 7) {
      const end = record.indexOf('\x1f', at)
      if (end < 0) break
      fields.push(record.slice(at, end))
      at = end + 1
    }
    if (fields.length < 7) continue
    const [hash, parents, author, email, time, refs, subject] = fields
    const commit: Commit = { hash, parents: parents.split(' ').filter(Boolean), author, email, time: Number(time), refs: parseRefs(refs), subject }
    const rest = record.slice(at).replace(/^\n+/, '').trimEnd()
    if (rest.startsWith('diff --git')) {
      commit.patch = rest
      const lines = rest.split('\n')
      const before = lines.find((l) => l.startsWith('--- '))
      const after = lines.find((l) => l.startsWith('+++ '))
      const from = before ? patchPath(before) : null
      commit.path = (after ? patchPath(after) : null) ?? from ?? undefined
      if (from && from !== commit.path) commit.from = from
    } else if (rest) {
      // `--name-status` for the file being followed: "M\tpath", or "R100\told\tnew".
      const parts = rest.split('\n')[0].split('\t').map(unquotePath)
      commit.path = parts[parts.length - 1]
      if (parts.length > 2) commit.from = parts[1]
    }
    commits.push(commit)
  }
  return commits
}

export interface ChangedFile {
  path: string
  /** For renames and copies: where it came from. */
  from?: string
  status: FileStatus
}

/** Reads `git diff-tree -r -z --name-status`: what a commit changed. */
export function parseNameStatus(raw: string): ChangedFile[] {
  const files: ChangedFile[] = []
  const fields = raw.split('\0')
  for (let i = 0; i < fields.length; i++) {
    const code = fields[i]
    if (!code) continue
    if (code[0] === 'R' || code[0] === 'C') {
      files.push({ path: fields[i + 2], from: fields[i + 1], status: code[0] === 'R' ? 'renamed' : 'added' })
      i += 2
    } else {
      const status: FileStatus = code === 'A' ? 'added' : code === 'D' ? 'deleted' : code === 'U' ? 'conflict' : 'modified'
      files.push({ path: fields[++i], status })
    }
  }
  return files
}

export interface Stash {
  /** Its place in the list, as in `stash@{0}`. It moves as stashes come and go. */
  index: number
  hash: string
  /** The commit it was made on, then the index, then (when it kept new files) a commit holding those. */
  parents: string[]
  time: number
  /** The branch it was made on. */
  branch: string
  message: string
  /** Stashed without a message, so the message is the commit it was made on. */
  wip: boolean
}

/** What `parseStashes` reads. */
export const STASH_FORMAT = '%H%x1f%P%x1f%at%x1f%gs%x1e'

/** Reads `git stash list --format=STASH_FORMAT`. */
export function parseStashes(raw: string): Stash[] {
  return raw
    .split('\x1e')
    .map((r) => r.trim())
    .filter(Boolean)
    .map((record, index) => {
      const [hash, parents = '', time, subject = ''] = record.split('\x1f')
      // "WIP on main: 1a2b3c4 Subject" or "On main: the message"; branch names can't contain ':'.
      const m = /^(WIP on|On) ([^:]*): ([\s\S]*)$/.exec(subject)
      return {
        index,
        hash,
        parents: parents.split(' ').filter(Boolean),
        time: Number(time),
        branch: m?.[2] ?? '',
        message: m?.[3] ?? subject,
        wip: m?.[1] === 'WIP on'
      }
    })
}

/** "Today 14:32", "Yesterday 09:05" or "12 Mar 2025", as Rider's log shows dates. */
export function shortDate(seconds: number, now = Date.now() / 1000): string {
  const date = new Date(seconds * 1000)
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((midnight(new Date(now * 1000)) - midnight(date)) / 86_400_000)
  const time = date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  if (days === 0) return `Today ${time}`
  if (days === 1) return `Yesterday ${time}`
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
}

/**
 * Which lines of the last commit's version of a file (`base`) lines `first` to
 * `last` of the edited text (`doc`) stand for, going by the change markers'
 * chunks, so `git log -L` can be asked about them. Null when they're all new.
 */
export function committedLines(chunks: readonly Chunk[], base: Text, doc: Text, first: number, last: number): [number, number] | null {
  const lineAt = (pos: number) => base.lineAt(Math.max(0, Math.min(pos, base.length))).number
  const map = (line: number, end: boolean): number => {
    const pos = doc.line(line).from
    let shift = 0
    for (const c of chunks) {
      if (pos < c.fromB) break
      if (pos < c.toB) {
        if (c.fromA < c.toA) return lineAt(end ? c.toA - 1 : c.fromA)
        // Inserted lines: between the committed line before them and the one after.
        const before = c.fromA > 0 ? lineAt(c.fromA - 1) : 0
        return end ? before : before + 1
      }
      shift = c.toA - c.toB
    }
    return lineAt(pos + shift)
  }
  const from = map(first, false)
  const to = Math.min(map(last, true), base.lines)
  return from <= to ? [from, to] : null
}

/** Where a repository-relative path lives on disk. */
export function absolutePath(repo: string, rel: string): string {
  const sep = repo.includes('\\') ? '\\' : '/'
  return repo.replace(/[\\/]+$/, '') + sep + rel.split('/').join(sep)
}

/** A file's path relative to the repository, as git wants it, or null when outside it. */
export function repoRelative(repo: string, path: string): string | null {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')
  const r = norm(repo)
  const p = norm(path)
  if (p.toLowerCase() === r.toLowerCase()) return ''
  return p.toLowerCase().startsWith(r.toLowerCase() + '/') ? p.slice(r.length + 1) : null
}
