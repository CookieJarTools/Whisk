import { describe, expect, it } from 'vitest'
import { Chunk } from '@codemirror/merge'
import { Text } from '@codemirror/state'
import {
  absolutePath,
  age,
  committedLines,
  parseBlame,
  parseLog,
  parseNameStatus,
  parseStashes,
  parseStatus,
  repoRelative,
  shortDate,
  unquotePath
} from './git'

const H = 'f7a5e68b1da339f36ec3ad2449aa288ca0336dd1'
const Z = '0'.repeat(40)

describe('parseStatus', () => {
  it('reads branch, modified, renamed, staged and untracked files', () => {
    const raw = [
      `# branch.oid ${H}`,
      '# branch.head main',
      '# branch.upstream origin/main',
      '# branch.ab +2 -1',
      `1 .M N... 100644 100644 100644 ${H} ${H} a.txt`,
      `2 R. N... 100644 100644 100644 ${H} ${H} R100 new.txt`,
      'old.txt',
      `1 M. N... 100644 100644 100644 ${H} ${H} with space.txt`,
      `u UU N... 100644 100644 100644 100644 ${H} ${H} ${H} clash.cs`,
      '? untracked.txt',
      ''
    ].join('\0')
    const status = parseStatus(raw)
    expect(status).toMatchObject({ branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1 })
    expect(status.files).toEqual([
      { path: 'a.txt', status: 'modified', staged: false, unstaged: true },
      { path: 'new.txt', from: 'old.txt', status: 'renamed', staged: true, unstaged: false },
      { path: 'with space.txt', status: 'modified', staged: true, unstaged: false },
      { path: 'clash.cs', status: 'conflict', staged: false, unstaged: true },
      { path: 'untracked.txt', status: 'untracked', staged: false, unstaged: true }
    ])
  })

  it('treats a detached HEAD as no branch', () => {
    expect(parseStatus('# branch.head (detached)\0').branch).toBeNull()
  })
})

describe('parseBlame', () => {
  it('gives every line its commit, reusing details for repeated commits', () => {
    const raw = [
      `${H} 1 1 1`,
      'author Test Person',
      'author-time 1700000000',
      'summary First commit',
      'filename a.txt',
      '\tone',
      `${Z} 2 2 1`,
      'author Not Committed Yet',
      'author-time 1700000100',
      'summary Version of a.txt from a.txt',
      'filename a.txt',
      '\tTWO',
      `${H} 3 3 1`,
      '\tthree',
      ''
    ].join('\n')
    const lines = parseBlame(raw)
    expect(lines.map((l) => l.author)).toEqual(['Test Person', 'You', 'Test Person'])
    expect(lines[0]).toBe(lines[2])
    expect(lines[0]).toMatchObject({ time: 1700000000, summary: 'First commit' })
    expect(lines[1].summary).toBe('Not committed yet')
  })
})

/** One commit as `git log --format=LOG_FORMAT` prints it, followed by `extra`. */
const record = (hash: string, parents: string, refs: string, subject: string, extra = '') =>
  `\x1e${hash}\x1f${parents}\x1fAda Lovelace\x1fada@example.com\x1f1700000000\x1f${refs}\x1f${subject}\x1f${extra}\n`

describe('parseLog', () => {
  const P = 'a'.repeat(40)
  const Q = 'b'.repeat(40)

  it('reads parents, branch and tag labels and subjects', () => {
    const raw =
      record(H, `${P} ${Q}`, 'HEAD -> refs/heads/main, refs/remotes/origin/main, refs/remotes/origin/HEAD, tag: refs/tags/v1.0', "Merge branch 'x'") +
      record(P, '', 'refs/heads/feature/a,b', 'Add: a, b') +
      record(Q, P, 'HEAD', 'Detached')
    const commits = parseLog(raw)
    expect(commits[0]).toEqual({
      hash: H,
      parents: [P, Q],
      author: 'Ada Lovelace',
      email: 'ada@example.com',
      time: 1700000000,
      refs: [
        { name: 'main', kind: 'branch', current: true },
        { name: 'origin/main', kind: 'remote' },
        { name: 'v1.0', kind: 'tag' }
      ],
      subject: "Merge branch 'x'"
    })
    expect(commits[1]).toMatchObject({ parents: [], refs: [{ name: 'feature/a,b', kind: 'branch' }], subject: 'Add: a, b' })
    expect(commits[2].refs).toEqual([{ name: 'HEAD', kind: 'head' }])
  })

  it('reads the followed file’s path in a file’s history, across a rename', () => {
    const raw =
      record(H, P, '', 'Shout three', '\nM\tb with space.txt') +
      record(P, Q, '', 'Rename a to b', '\nR100\ta.txt\tb with space.txt') +
      record(Q, '', '', 'First commit', '\nA\t"caf\\303\\251.txt"')
    expect(parseLog(raw).map((c) => [c.path, c.from])).toEqual([
      ['b with space.txt', undefined],
      ['b with space.txt', 'a.txt'],
      ['café.txt', undefined]
    ])
  })

  it('reads each commit’s change in a selection’s history', () => {
    const patch = [
      'diff --git a/b with space.txt b/b with space.txt',
      'index 9e11177..fa6ff3e 100644',
      '--- a/b with space.txt\t',
      '+++ b/b with space.txt\t',
      '@@ -2,2 +2,2 @@',
      ' TWO',
      '-three',
      '+THREE'
    ].join('\n')
    const created = ['diff --git a/a.txt b/a.txt', 'new file mode 100644', '--- /dev/null', '+++ b/a.txt', '@@ -0,0 +2,2 @@', '+two', '+three'].join('\n')
    const renamed = ['diff --git a/a.txt b/b.txt', '--- a/a.txt', '+++ b/b.txt', '@@ -1 +1 @@', '-x', '+y'].join('\n')
    const commits = parseLog(record(H, P, '', 'Shout three', `\n${patch}\n`) + record(P, Q, '', 'Rename', `\n${renamed}`) + record(Q, '', '', 'First', `\n${created}`))
    expect(commits[0]).toMatchObject({ path: 'b with space.txt', patch })
    expect(commits[0].from).toBeUndefined()
    expect(commits[1]).toMatchObject({ path: 'b.txt', from: 'a.txt' })
    expect(commits[2]).toMatchObject({ path: 'a.txt', patch: created })
  })
})

describe('parseNameStatus', () => {
  it('reads changed, added, deleted and renamed files', () => {
    const raw = ['M', 'src/a.ts', 'A', 'new file.txt', 'D', 'gone.txt', 'R087', 'old.txt', 'dir/new.txt', 'C100', 'x.txt', 'y.txt', ''].join('\0')
    expect(parseNameStatus(raw)).toEqual([
      { path: 'src/a.ts', status: 'modified' },
      { path: 'new file.txt', status: 'added' },
      { path: 'gone.txt', status: 'deleted' },
      { path: 'dir/new.txt', from: 'old.txt', status: 'renamed' },
      { path: 'y.txt', from: 'x.txt', status: 'added' }
    ])
  })
})

describe('parseStashes', () => {
  it('reads each stash’s branch and message, with or without one given', () => {
    const raw =
      `${H}\x1f${Z} ${H}\x1f1796606833\x1fWIP on main: 0e26f3c Shout three\x1e\n` +
      `${Z}\x1f${Z} ${H} ${H}\x1f1796606800\x1fOn feature/x: Fix: the thing\x1e\n`
    expect(parseStashes(raw)).toEqual([
      { index: 0, hash: H, parents: [Z, H], time: 1796606833, branch: 'main', message: '0e26f3c Shout three', wip: true },
      { index: 1, hash: Z, parents: [Z, H, H], time: 1796606800, branch: 'feature/x', message: 'Fix: the thing', wip: false }
    ])
    expect(parseStashes('')).toEqual([])
  })
})

describe('committedLines', () => {
  const base = Text.of(['one', 'two', 'three', 'four', 'five', 'six', ''])
  // Line 2 changed, a line added after "three", "five" deleted.
  const doc = Text.of(['one', 'TWO', 'three', 'new', 'four', 'six', ''])
  const chunks = Chunk.build(base, doc)

  it('maps edited lines back to the lines they were in the last commit', () => {
    expect(committedLines(chunks, base, doc, 1, 1)).toEqual([1, 1])
    expect(committedLines(chunks, base, doc, 2, 3)).toEqual([2, 3])
    expect(committedLines(chunks, base, doc, 5, 6)).toEqual([4, 6])
    expect(committedLines(chunks, base, doc, 3, 5)).toEqual([3, 4])
  })

  it('has nothing to ask about when every line is new', () => {
    expect(committedLines(chunks, base, doc, 4, 4)).toBeNull()
  })

  it('maps one to one when nothing changed', () => {
    expect(committedLines([], base, base, 2, 5)).toEqual([2, 5])
  })
})

describe('unquotePath and shortDate', () => {
  it('undoes git’s quoting and leaves plain paths alone', () => {
    expect(unquotePath('plain name.txt')).toBe('plain name.txt')
    expect(unquotePath('"tab\\there \\"q\\" \\\\"')).toBe('tab\there "q" \\')
    expect(unquotePath('"\\346\\227\\245.txt"')).toBe('日.txt')
  })

  it('says today and yesterday, and dates anything older', () => {
    const now = new Date(2026, 11, 7, 15, 0).getTime() / 1000
    expect(shortDate(new Date(2026, 11, 7, 9, 5).getTime() / 1000, now)).toBe('Today 09:05')
    expect(shortDate(new Date(2026, 11, 6, 23, 59).getTime() / 1000, now)).toBe('Yesterday 23:59')
    expect(shortDate(new Date(2025, 2, 12, 8, 0).getTime() / 1000, now)).toBe('12 Mar 2025')
  })
})

describe('paths and ages', () => {
  it('maps between disk and repository paths', () => {
    expect(repoRelative('F:\\Dev\\Game', 'F:\\Dev\\Game\\Assets\\A.cs')).toBe('Assets/A.cs')
    expect(repoRelative('F:/Dev/Game', 'f:\\dev\\game\\x.cs')).toBe('x.cs')
    expect(repoRelative('F:\\Dev\\Game', 'F:\\Dev\\Other\\x.cs')).toBeNull()
    expect(absolutePath('F:\\Dev\\Game', 'Assets/A.cs')).toBe('F:\\Dev\\Game\\Assets\\A.cs')
  })

  it('describes ages in the largest whole unit', () => {
    const now = 1_000_000_000
    expect(age(now - 30, now)).toBe('just now')
    expect(age(now - 3 * 86400, now)).toBe('3 days ago')
    expect(age(now - 400 * 86400, now)).toBe('1 year ago')
  })
})
