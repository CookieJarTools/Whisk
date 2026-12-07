import { describe, expect, it } from 'vitest'
import type { ContextItem, PluginContext, ProblemAction, ProblemInfo, SymbolInfo } from '../api'
import claudePlugin, { buildProblemPrompt } from './index'

const symbol: SymbolInfo = {
  name: 'TakeDamage',
  kind: 'method',
  path: '/game/Scripts/Player.cs',
  relativePath: 'Scripts/Player.cs',
  language: 'C#',
  fence: 'csharp',
  startLine: 10,
  endLine: 13,
  text: 'public void TakeDamage(int amount)\n{\n    helth -= amount;\n}',
  header: 'public void TakeDamage(int amount)',
  containers: ['Game', 'Player']
}

const problem: ProblemInfo = {
  message: "The name 'helth' does not exist in the current context",
  severity: 'error',
  source: 'csharp',
  code: 'CS0103',
  path: symbol.path,
  relativePath: symbol.relativePath,
  language: 'C#',
  fence: 'csharp',
  line: 12,
  column: 5,
  lineText: '    helth -= amount;',
  symbol,
  excerpt: { startLine: 10, endLine: 13, text: symbol.text }
}

const context: ContextItem[] = [{ title: 'Player members', source: 'Scripts/Player.cs:3', fence: 'csharp', text: 'private int health;' }]

describe('asking Claude about a problem', () => {
  it('gives the problem, where it is, the code around it and related code', () => {
    const prompt = buildProblemPrompt(problem, context)
    expect(prompt).toContain('I have this error in `Scripts/Player.cs` at line 12 in the method `Game.Player.TakeDamage` (C#):')
    expect(prompt).toContain("> The name 'helth' does not exist in the current context\n\n(CS0103, csharp)")
    expect(prompt).toContain('Line 12 is `helth -= amount;`. Here it is in lines 10–13:\n\n```csharp\npublic void TakeDamage')
    expect(prompt).toContain('#### Player members — `Scripts/Player.cs:3`\n```csharp\nprivate int health;\n```')
    expect(prompt.trimEnd().endsWith('What\'s causing this error, and how do I fix it?')).toBe(true)
  })

  it('leaves out what it doesn’t know', () => {
    const prompt = buildProblemPrompt({ ...problem, severity: 'warning', code: undefined, source: 'whisk', symbol: null }, [])
    expect(prompt).toContain('I have this warning in `Scripts/Player.cs` at line 12 (C#):')
    expect(prompt).not.toContain('(whisk)')
    expect(prompt).not.toContain('Related code')
  })

  async function activate(target: 'desktop' | 'code') {
    let action: ProblemAction | undefined
    const sent: { terminal?: string[]; temp?: [string, string]; url?: string; forSymbol?: SymbolInfo } = {}
    const ide = {
      workspace: { root: () => '/game' },
      context: { forSymbol: async (s: SymbolInfo) => ((sent.forSymbol = s), context) },
      ui: { toast: () => {}, copy: async () => {} },
      shell: {
        which: async () => '/usr/bin/claude',
        writeTemp: async (name: string, content: string) => ((sent.temp = [name, content]), `/tmp/${name}`),
        runInTerminal: async (_cwd: string, args: string[]) => void (sent.terminal = args),
        openUrl: async (url: string) => void (sent.url = url)
      },
      settings: { get: () => target, set: () => {} },
      registerSymbolAction: () => {},
      registerCommand: () => {},
      registerProblemAction: (a: ProblemAction) => void (action = a)
    } as unknown as PluginContext
    await claudePlugin.activate(ide)
    return { action: action!, ide, sent }
  }

  it('is in the Alt+Enter menu, named for the kind of problem', async () => {
    const { action } = await activate('desktop')
    const label = action.label as (p: ProblemInfo) => string
    expect(label(problem)).toBe('✦ Ask Claude about this error')
    expect(label({ ...problem, severity: 'warning' })).toBe('✦ Ask Claude about this warning')
    expect(label({ ...problem, severity: 'hint' })).toBe('✦ Ask Claude about this problem')
  })

  it('hands Claude Code the prompt in a file, with related code', async () => {
    const { action, ide, sent } = await activate('code')
    await action.run(problem, ide)
    expect(sent.forSymbol).toBe(symbol)
    expect(sent.temp?.[0]).toBe('claude-Player.cs-line-12.md')
    expect(sent.temp?.[1]).toBe(buildProblemPrompt(problem, context))
    expect(sent.terminal?.[0]).toBe('claude')
    expect(sent.terminal?.[1]).toMatch(/^Read \/tmp\/claude-Player\.cs-line-12\.md\. It has a problem .* how to fix it\.$/)
  })

  it('opens the desktop app with the prompt', async () => {
    const { action, ide, sent } = await activate('desktop')
    await action.run(problem, ide)
    expect(sent.url).toBe(`claude://claude.ai/new?q=${encodeURIComponent(buildProblemPrompt(problem, context))}`)
  })
})
