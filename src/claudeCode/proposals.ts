import { ipc } from '../lib/ipc'
import { baseName, relativePath, samePath } from '../lib/paths'
import { useStore } from '../store/store'
import { getView } from '../editor/views'
import { reloadFromDisk } from '../editor/actions'
import { acceptedContents, acceptedResult, rejectedResult, type ToolResult } from './protocol'

/**
 * Claude Code's proposed edits (its openDiff tool), each in a diff tab with
 * Accept and Reject. The call waits until the user picks one or closes the tab,
 * which rejects it. Accepting hands back the contents for Claude Code to write.
 */

interface Proposal {
  call: number
  /** The diff tab's path in the store. */
  key: string
  resolve(result: ToolResult): void
}

/** By Claude Code's name for the tab, which it uses to close it again. */
const proposals = new Map<string, Proposal>()
/** How long to wait for Claude Code's write after an accept before giving up on showing it. */
const WRITE_WAIT_MS = 10_000

/** The tab's path in the store, which puts `diff:` in front of the key it was opened with. */
const tabPath = (tabName: string) => `diff:claude:${tabName}`

function finish(tabName: string, result: ToolResult, closeTab = true) {
  const proposal = proposals.get(tabName)
  if (!proposal) return
  proposals.delete(tabName)
  proposal.resolve(result)
  if (closeTab) useStore.getState().closeTab(proposal.key)
}

export interface OpenDiffArgs {
  old_file_path: string
  new_file_path: string
  new_file_contents: string
  tab_name: string
}

/** Shows a proposal beside the file as it is on disk, which is what Claude Code changed. */
export async function openProposal(args: OpenDiffArgs, call: number, resolvePath: (p: string) => string): Promise<ToolResult> {
  const path = resolvePath(args.new_file_path || args.old_file_path)
  const current = await ipc.readText(resolvePath(args.old_file_path)).catch(() => null)
  const tabName = args.tab_name
  const proposed = args.new_file_contents
  const shown = relativePath(useStore.getState().root, path)
  // The same tab again replaces the proposal in it.
  finish(tabName, rejectedResult(tabName), false)
  return new Promise<ToolResult>((resolve) => {
    proposals.set(tabName, { call, key: tabPath(tabName), resolve })
    useStore.getState().openDiff(`claude:${tabName}`, `${baseName(path)} (proposed)`, {
      leftTitle: current === null ? `${shown} (new file)` : shown,
      left: current ?? '',
      rightTitle: 'Proposed by Claude Code',
      right: proposed,
      path,
      review: {
        prompt: `Claude Code wants to ${current === null ? 'create' : 'change'} ${shown}. You can edit its version on the right before accepting it.`,
        accept: (right) => {
          const contents = acceptedContents(proposed, right)
          finish(tabName, acceptedResult(contents))
          void showWhenWritten(path, contents)
        },
        reject: () => finish(tabName, rejectedResult(tabName))
      }
    })
  })
}

/** close_tab: Claude Code is done with a proposal, usually because the user answered in its terminal. */
export function closeProposal(tabName: string): boolean {
  const open = useStore.getState().tabs.some((t) => t.path === tabPath(tabName))
  // Claude Code has stopped waiting by now, so this answer only matters if it hasn't.
  finish(tabName, rejectedResult(tabName))
  if (open) useStore.getState().closeTab(tabPath(tabName))
  return open
}

/** closeAllDiffTabs: also sent when Claude Code starts, for tabs a previous session left. */
export function closeAllProposals(): number {
  const tabs = useStore.getState().tabs.filter((t) => t.path.startsWith('diff:claude:'))
  for (const [tabName] of proposals) finish(tabName, rejectedResult(tabName))
  for (const tab of tabs) useStore.getState().closeTab(tab.path)
  return tabs.length
}

/** Claude Code cancelled a call or went away: its proposal closes unanswered. */
export function dropProposal(call: number) {
  for (const [tabName, proposal] of proposals) {
    if (proposal.call !== call) continue
    proposals.delete(tabName)
    useStore.getState().closeTab(proposal.key)
  }
}

/**
 * Claude Code writes the file after an accept. If the file is open and has no
 * unsaved changes, show the write once it lands.
 */
async function showWhenWritten(path: string, contents: string) {
  const wanted = contents.replace(/\r\n/g, '\n')
  const deadline = Date.now() + WRITE_WAIT_MS
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250))
    const disk = await ipc.readText(path).catch(() => null)
    if (disk === null || disk.replace(/\r\n/g, '\n') !== wanted) continue
    const { tabs, dirty } = useStore.getState()
    const tab = tabs.find((t) => !t.diff && samePath(t.path, path))
    if (tab && getView(tab.path) && !dirty[tab.path]) await reloadFromDisk(tab.path)
    return
  }
}

let installed = false

/** Closing a proposal's tab rejects it, as Reject does. */
export function installProposals() {
  if (installed) return
  installed = true
  useStore.subscribe((s, prev) => {
    if (s.tabs === prev.tabs) return
    for (const [tabName, proposal] of proposals) {
      if (!s.tabs.some((t) => t.path === proposal.key)) finish(tabName, rejectedResult(tabName), false)
    }
  })
}
