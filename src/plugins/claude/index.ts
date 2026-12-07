import type { ContextItem, IdeApi, IdePlugin, ProblemInfo, SymbolInfo } from '../api'

/**
 * Sends a method or type to Claude, ready for a question. "Ask Claude" sends
 * just the declaration; "+ context" also sends the members of the type it sits
 * in and the project types it uses. "Ask Claude about this error", in the
 * Alt+Enter menu, sends a problem with the code around it and the same context.
 *
 * Two places it can go, switchable from the command palette:
 * - desktop: copies the prompt and opens the Claude app with it prefilled
 * - code: opens Claude Code in Whisk's terminal in the project folder
 */

type Target = 'desktop' | 'code'

const TARGET_KEY = 'claude.target'
/** Longer prompts are too big for a URL; they go by clipboard only. */
const MAX_URL_PROMPT = 6000

/** What Claude Code is asked to do with the prompt, which it reads from a file. */
const ABOUT_CODE = 'It has code from this project I want to work on. Summarise it in one line, then wait for my question.'
const ABOUT_PROBLEM = 'It has a problem in this project and the code around it. Explain what causes it and how to fix it.'

function qualifiedName(symbol: SymbolInfo): string {
  return [...symbol.containers, symbol.name].join('.')
}

function appendContext(lines: string[], context: ContextItem[]) {
  if (!context.length) return
  lines.push('', 'Related code from the project, for context:')
  for (const item of context) {
    lines.push('', `#### ${item.title} — \`${item.source}\``, '```' + item.fence, item.text, '```')
  }
}

export function buildPrompt(symbol: SymbolInfo, context: ContextItem[]): string {
  const lines = [
    `I'm working on the ${symbol.kind} \`${qualifiedName(symbol)}\` in \`${symbol.relativePath}\` (lines ${symbol.startLine}–${symbol.endLine}, ${symbol.language}).`,
    '',
    '```' + symbol.fence,
    symbol.text,
    '```'
  ]
  appendContext(lines, context)
  lines.push('', '')
  return lines.join('\n')
}

const KIND: Record<ProblemInfo['severity'], string> = { error: 'error', warning: 'warning', info: 'problem', hint: 'problem' }

export function buildProblemPrompt(problem: ProblemInfo, context: ContextItem[]): string {
  const { symbol, excerpt } = problem
  const reported = [problem.code, problem.source && problem.source !== 'whisk' ? problem.source : null].filter(Boolean).join(', ')
  const where = symbol ? ` in the ${symbol.kind} \`${qualifiedName(symbol)}\`` : ''
  const lines = [
    `I have this ${KIND[problem.severity]} in \`${problem.relativePath}\` at line ${problem.line}${where} (${problem.language}):`,
    '',
    ...problem.message.split('\n').map((line) => `> ${line}`),
    ...(reported ? ['', `(${reported})`] : []),
    '',
    `Line ${problem.line} is \`${problem.lineText.trim()}\`. Here it is in lines ${excerpt.startLine}–${excerpt.endLine}:`,
    '',
    '```' + problem.fence,
    excerpt.text,
    '```'
  ]
  appendContext(lines, context)
  lines.push('', `What's causing this ${KIND[problem.severity]}, and how do I fix it?`, '')
  return lines.join('\n')
}

async function sendToDesktop(ide: IdeApi, prompt: string) {
  // Open Claude even if the copy fails; the prompt can still go via the URL.
  const copied = await ide.ui.copy(prompt).then(() => true, () => false)
  const url = prompt.length <= MAX_URL_PROMPT ? `claude://claude.ai/new?q=${encodeURIComponent(prompt)}` : 'claude://'
  await ide.shell.openUrl(url)
  if (!copied) ide.ui.toast('Opened Claude, but couldn\'t copy the prompt to the clipboard.', 'error')
  else if (prompt.length > MAX_URL_PROMPT) ide.ui.toast('Opened Claude. The prompt is too long to fill in, so paste it (Ctrl+V).', 'success')
  else ide.ui.toast('Opened Claude. The prompt is on your clipboard too, if it isn\'t filled in.', 'success')
}

/** What a prompt is about: names its scratch file, and gives a folder to start in without a project. */
interface Subject {
  name: string
  path: string
}

async function sendToClaudeCode(ide: IdeApi, subject: Subject, prompt: string, ask: string) {
  if (!(await ide.shell.which('claude'))) {
    ide.ui.toast('Claude Code (the `claude` command) isn\'t on PATH, so sending to the desktop app instead.', 'error')
    return sendToDesktop(ide, prompt)
  }
  const file = await ide.shell.writeTemp(`claude-${subject.name}.md`, prompt)
  const cwd = ide.workspace.root() ?? subject.path.replace(/[\\/][^\\/]*$/, '')
  await ide.shell.runInTerminal(cwd, ['claude', `Read ${file}. ${ask}`])
}

async function deliver(ide: IdeApi, subject: Subject, prompt: string, ask = ABOUT_CODE) {
  const target = ide.settings.get<Target>(TARGET_KEY, 'desktop')
  return target === 'code' ? sendToClaudeCode(ide, subject, prompt, ask) : sendToDesktop(ide, prompt)
}

async function askWithContext(ide: IdeApi, symbol: SymbolInfo) {
  const context = await ide.context.forSymbol(symbol)
  return deliver(ide, symbol, buildPrompt(symbol, context))
}

async function askAboutProblem(ide: IdeApi, problem: ProblemInfo) {
  const context = problem.symbol ? await ide.context.forSymbol(problem.symbol) : []
  const name = `${problem.relativePath.split(/[\\/]/).pop()}-line-${problem.line}`
  return deliver(ide, { name, path: problem.path }, buildProblemPrompt(problem, context), ABOUT_PROBLEM)
}

const claudePlugin: IdePlugin = {
  id: 'claude',
  name: 'Claude',
  activate(ctx) {
    ctx.registerSymbolAction({
      id: 'ask',
      label: '✦ Ask Claude',
      title: 'Ask Claude about this',
      run: (symbol, ide) => deliver(ide, symbol, buildPrompt(symbol, []))
    })
    ctx.registerSymbolAction({
      id: 'ask-context',
      label: '+ context',
      title: 'Ask Claude, with related code',
      run: (symbol, ide) => askWithContext(ide, symbol)
    })
    ctx.registerProblemAction({
      id: 'ask-problem',
      label: (problem) => `✦ Ask Claude about this ${KIND[problem.severity]}`,
      run: (problem, ide) => askAboutProblem(ide, problem)
    })
    ctx.registerCommand({
      id: 'ask-cursor',
      title: 'Claude: Ask about the code at the cursor',
      keys: ['Ctrl+Alt+A'],
      run: (ide) => {
        const symbol = ide.editor.symbolAtCursor()
        if (symbol) return askWithContext(ide, symbol)
        ide.ui.toast('Put the cursor inside a method or class first.')
      }
    })
    ctx.registerCommand({
      id: 'use-desktop',
      title: 'Claude: Send to the Claude desktop app',
      run: (ide) => {
        ide.settings.set<Target>(TARGET_KEY, 'desktop')
        ide.ui.toast('Claude actions now open the desktop app.', 'success')
      }
    })
    ctx.registerCommand({
      id: 'use-code',
      title: 'Claude: Send to Claude Code in a terminal',
      run: (ide) => {
        ide.settings.set<Target>(TARGET_KEY, 'code')
        ide.ui.toast('Claude actions now open Claude Code in a terminal.', 'success')
      }
    })
  }
}

export default claudePlugin
