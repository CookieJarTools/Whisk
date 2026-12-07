import { describe, expect, it } from 'vitest'
import { ChangeSet, Text } from '@codemirror/state'
import type { FileReplacements, ReplaceMatch } from '../lib/ipc'
import {
  editorChanges,
  editorLeftOut,
  filePick,
  isPicked,
  pickedCount,
  pickedIndices,
  pickFile,
  pickMatch,
  replaceSummary,
  textAfter,
  type LeftOut
} from './replacePicks'

/** A match of `found` at a 1-based line and UTF-16 column, as Rust reports it. */
const match = (line: number, col: number, found: string, replacement: string): ReplaceMatch => ({
  line,
  col,
  len: found.length,
  before: '',
  found,
  after: '',
  replacement
})

const file = (path: string, count: number, hash: string | null = 'h'): FileReplacements => ({
  path,
  hash,
  matches: Array.from({ length: count }, (_, i) => match(i + 1, 0, 'speed', 'pace'))
})

describe('picking what to replace', () => {
  const a = file('C:\\Sample\\A.cs', 3)
  const b = file('C:\\Sample\\B.cs', 2)
  const none: LeftOut = new Set()

  it('starts with everything picked', () => {
    expect(pickedIndices(none, a)).toEqual([0, 1, 2])
    expect(filePick(none, a)).toBe('all')
    expect(pickedCount(none, [a, b])).toEqual({ matches: 5, files: 2 })
  })

  it('leaves out single matches, and shows a file with some left out as partly picked', () => {
    const left = pickMatch(none, a.path, 1, false)
    expect(isPicked(left, a.path, 1)).toBe(false)
    expect(isPicked(left, b.path, 1)).toBe(true)
    expect(pickedIndices(left, a)).toEqual([0, 2])
    expect(filePick(left, a)).toBe('some')
    expect(pickedCount(left, [a, b])).toEqual({ matches: 4, files: 2 })
    expect(pickMatch(left, a.path, 1, true).size).toBe(0)
    expect(none.size).toBe(0)
  })

  it('picks or leaves out a whole file, which then no longer counts', () => {
    const left = pickFile(pickMatch(none, a.path, 1, false), a, false)
    expect(filePick(left, a)).toBe('none')
    expect(pickedCount(left, [a, b])).toEqual({ matches: 2, files: 1 })
    expect(filePick(pickFile(left, a, true), a)).toBe('all')
  })

  it('doesn’t count a file that can’t be changed now', () => {
    expect(pickedCount(none, [a, b], (f) => f === b)).toEqual({ matches: 3, files: 1 })
  })
})

describe('making the replacements', () => {
  const lines = ['using System;', '// é 🎉 speed and speed', 'var speed = 4;']
  // The emoji is two UTF-16 units, as both Rust's columns and the editor count it.
  const matches = [match(2, 8, 'speed', 'pace'), match(2, 18, 'speed', 'pace'), match(3, 4, 'speed', 'velocity')]

  it('turns picked matches into editor changes at their UTF-16 places', () => {
    const doc = Text.of(lines)
    const changes = editorChanges(doc, matches, [0, 2])!
    expect(ChangeSet.of(changes, doc.length).apply(doc).toString()).toBe('using System;\n// é 🎉 pace and speed\nvar velocity = 4;')
  })

  it('refuses to change an editor that no longer holds the matched text there', () => {
    expect(editorChanges(Text.of(['using System;', '// é 🎉 speeds and speed']), matches, [0])).not.toBeNull()
    expect(editorChanges(Text.of(['using System;', '// 🎉 speed and speed']), matches, [0])).toBeNull()
    expect(editorChanges(Text.of(['using System;']), matches, [0])).toBeNull()
  })

  it('works out a whole file after replacing, keeping its line endings', () => {
    const text = lines.join('\r\n') + '\r\n'
    expect(textAfter(text, matches, [1, 0])).toBe('using System;\r\n// é 🎉 pace and pace\r\nvar speed = 4;\r\n')
    expect(textAfter(text, matches, [])).toBe(text)
  })
})

describe('files left out', () => {
  it('says why an open file can’t take its replacements', () => {
    expect(editorLeftOut(null, true)).toBeNull()
    expect(editorLeftOut('changed', true)).toBe('changed on disk while it had unsaved changes here')
    expect(editorLeftOut('deleted', true)).toBe('was deleted on disk')
    expect(editorLeftOut(null, false)).toBe('changed since the preview')
  })

  it('sums up what was replaced and lists what was left out', () => {
    const name = (path: string) => path.split('/').pop()!
    expect(replaceSummary(1, 1, [], name)).toBe('Replaced 1 match in 1 file.')
    expect(replaceSummary(12, 3, [{ path: 'src/A.cs', reason: 'changed on disk since the preview' }], name)).toBe(
      'Replaced 12 matches in 3 files. Left out: A.cs changed on disk since the preview.'
    )
    const many = Array.from({ length: 7 }, (_, i) => ({ path: `src/F${i}.cs`, reason: 'was deleted on disk' }))
    expect(replaceSummary(0, 0, many, name)).toBe(
      'Nothing was replaced. Left out: F0.cs was deleted on disk; F1.cs was deleted on disk; F2.cs was deleted on disk; ' +
        'F3.cs was deleted on disk; F4.cs was deleted on disk, and 2 more files.'
    )
  })
})
