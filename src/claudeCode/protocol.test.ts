import { describe, expect, it } from 'vitest'
import { Text } from '@codemirror/state'
import {
  acceptedContents,
  acceptedResult,
  fileUri,
  findTextRange,
  mentionedLines,
  pathFromUri,
  rejectedResult,
  selectionParams,
  toClaudeDiagnostic
} from './protocol'

const doc = (text: string) => Text.of(text.split('\n'))

describe('file URIs', () => {
  it('leaves the path as it is, as Claude Code compares it', () => {
    expect(fileUri('/home/me/My Game/main.rs')).toBe('file:///home/me/My Game/main.rs')
    expect(fileUri('C:\\Games\\My Game\\Player.cs')).toBe('file:///C:/Games/My Game/Player.cs')
  })

  it('reads paths back, escaped or not', () => {
    expect(pathFromUri('file:///home/me/My Game/main.rs')).toBe('/home/me/My Game/main.rs')
    expect(pathFromUri('file:///home/me/My%20Game/main.rs')).toBe('/home/me/My Game/main.rs')
    expect(pathFromUri('file:///C:/Games/Player.cs')).toBe('C:/Games/Player.cs')
    expect(pathFromUri('file:///home/me/100%/notes.md')).toBe('/home/me/100%/notes.md')
  })
})

describe('selections', () => {
  const text = doc('fn main() {\n    println!("hi");\n}')

  it('describes a selection with 0-based lines and characters', () => {
    const from = text.line(2).from + 4
    const to = text.line(2).to
    expect(selectionParams(text, '/p/main.rs', from, to)).toEqual({
      text: 'println!("hi");',
      filePath: '/p/main.rs',
      fileUrl: 'file:///p/main.rs',
      selection: { start: { line: 1, character: 4 }, end: { line: 1, character: 19 }, isEmpty: false }
    })
  })

  it('counts characters in UTF-16 units, as VS Code does', () => {
    const emoji = doc('let a = "😀"; let b = 1;')
    const from = emoji.toString().indexOf('let b')
    expect(selectionParams(emoji, '/p/a.js', from, from).selection.start).toEqual({ line: 0, character: 14 })
  })

  it('marks an empty selection, which means just the file', () => {
    const params = selectionParams(text, '/p/main.rs', 3, 3)
    expect(params.text).toBe('')
    expect(params.selection.isEmpty).toBe(true)
  })

  it('mentions the lines a selection touches', () => {
    expect(mentionedLines(text, 0, 0)).toBeNull()
    expect(mentionedLines(text, 2, text.line(2).to)).toEqual({ lineStart: 0, lineEnd: 1 })
    // Whole lines selected end at the start of the next one, which isn't part of it.
    expect(mentionedLines(text, 0, text.line(3).from)).toEqual({ lineStart: 0, lineEnd: 1 })
    expect(mentionedLines(text, 0, text.line(2).from)).toEqual({ lineStart: 0, lineEnd: 0 })
  })
})

describe('diagnostics', () => {
  it('describes a problem as VS Code does', () => {
    const text = doc('int x = y;')
    expect(toClaudeDiagnostic(text, { from: 8, to: 9, severity: 'error', message: 'The name y does not exist', source: 'csharp', code: 103 })).toEqual({
      message: 'The name y does not exist',
      severity: 'Error',
      range: { start: { line: 0, character: 8 }, end: { line: 0, character: 9 } },
      source: 'csharp',
      code: '103'
    })
    const hint = toClaudeDiagnostic(text, { from: 0, to: 3, severity: 'hint', message: 'Use var' })
    expect(hint.severity).toBe('Hint')
    expect(hint).not.toHaveProperty('source')
    expect(hint).not.toHaveProperty('code')
  })
})

describe('openFile selections', () => {
  const text = 'class A {\n  void Run() {\n    Go();\n  }\n}\n'

  it('selects from the start text to the end text after it', () => {
    const range = findTextRange(text, 'void Run', '}')!
    expect(text.slice(range.from, range.to)).toBe('void Run() {\n    Go();\n  }')
  })

  it('selects to the end of the line, or just the start text', () => {
    let range = findTextRange(text, 'void', undefined, true)!
    expect(text.slice(range.from, range.to)).toBe('void Run() {')
    range = findTextRange(text, 'Go()')!
    expect(text.slice(range.from, range.to)).toBe('Go()')
    expect(findTextRange(text, 'Missing')).toBeNull()
  })
})

describe('diff answers', () => {
  it('answers with what Claude Code expects', () => {
    expect(acceptedResult('new').content.map((c) => c.text)).toEqual(['FILE_SAVED', 'new'])
    expect(rejectedResult('✻ [Claude Code] a.rs (1a2b3c) ⧉').content.map((c) => c.text)).toEqual(['DIFF_REJECTED', '✻ [Claude Code] a.rs (1a2b3c) ⧉'])
  })

  it('hands back Claude Code’s own text when it wasn’t changed', () => {
    expect(acceptedContents('a\r\nb\r\n', 'a\nb\n')).toBe('a\r\nb\r\n')
    expect(acceptedContents('a\nb\n', 'a\nb\n')).toBe('a\nb\n')
  })

  it('keeps the proposal’s line endings in an edited version', () => {
    expect(acceptedContents('a\r\nb\r\n', 'a\nc\nb\n')).toBe('a\r\nc\r\nb\r\n')
    expect(acceptedContents('a\nb\n', 'a\nc\nb\n')).toBe('a\nc\nb\n')
  })
})
