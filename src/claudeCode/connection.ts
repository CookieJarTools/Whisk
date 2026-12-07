import { listen } from '@tauri-apps/api/event'
import { create } from 'zustand'
import { ipc } from '../lib/ipc'
import { useStore } from '../store/store'
import { useSettings } from '../store/settings'
import { getView } from '../editor/views'
import { errorResult, mentionedLines } from './protocol'
import { dropProposal, installProposals } from './proposals'
import { resendSelection, trackSelection } from './selection'
import { runTool } from './tools'

/**
 * Whisk as Claude Code's IDE. While a folder is open, the Rust side listens for
 * Claude Code (src-tauri/src/claude_code.rs) and Whisk's terminals tell it
 * where; this side answers its tool calls and keeps it told of the selection.
 */

interface ClaudeCodeState {
  /** Where Whisk is listening, or null when it isn't. */
  port: number | null
  /** Claude Code sessions connected now. */
  clients: number
}

export const useClaudeCode = create<ClaudeCodeState>(() => ({ port: null, clients: 0 }))

type IdeEvent =
  | { kind: 'call'; call: number; tool: string; args: Record<string, unknown> }
  | { kind: 'cancel'; call: number }
  | { kind: 'clients'; count: number }

async function answer(call: number, tool: string, args: Record<string, unknown>) {
  const result = await runTool(tool, args, call).catch((e) => errorResult(e instanceof Error ? e.message : String(e)))
  await ipc.claudeCodeReply(call, result).catch(() => {})
}

function onEvent(event: IdeEvent) {
  if (event.kind === 'call') void answer(event.call, event.tool, event.args)
  else if (event.kind === 'cancel') dropProposal(event.call)
  else useClaudeCode.setState({ clients: event.count })
}

/** Starts and stops are queued, so a quick folder switch can't leave the wrong one running. */
let queue: Promise<unknown> = Promise.resolve()

function sync() {
  const root = useStore.getState().root
  const wanted = !!root && useSettings.getState().claudeCode
  queue = queue.then(async () => {
    if (!wanted || !root) {
      if (useClaudeCode.getState().port !== null) await ipc.claudeCodeStop().catch(() => {})
      useClaudeCode.setState({ port: null, clients: 0 })
      return
    }
    const port = await ipc.claudeCodeStart([root]).catch((e) => {
      console.warn('Claude Code connection not started:', e)
      return null
    })
    const started = port !== null && useClaudeCode.getState().port === null
    useClaudeCode.setState({ port })
    if (started) resendSelection()
  })
}

/** Puts `@file#L3-7` for the selection (or just the file) into Claude Code's prompt. */
export function mentionSelection() {
  const path = useStore.getState().active
  const view = getView(path)
  if (!view || !path) return useStore.getState().toast('Open a file first.')
  if (useClaudeCode.getState().clients === 0) {
    return useStore.getState().toast('Claude Code isn’t connected. Run claude in Whisk’s terminal and it connects by itself.')
  }
  const { from, to } = view.state.selection.main
  void ipc.claudeCodeNotify('at_mentioned', { filePath: path, ...mentionedLines(view.state.doc, from, to) })
}

let installed = false

export function installClaudeCode() {
  if (installed) return
  installed = true
  void listen<IdeEvent>('claude-code', (e) => onEvent(e.payload))
  installProposals()
  trackSelection((params) => {
    if (useClaudeCode.getState().port !== null) void ipc.claudeCodeNotify('selection_changed', params).catch(() => {})
  })
  useStore.subscribe((s, prev) => s.root !== prev.root && sync())
  useSettings.subscribe((s, prev) => s.claudeCode !== prev.claudeCode && sync())
  sync()
}
