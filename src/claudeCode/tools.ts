import { forEachDiagnostic } from '@codemirror/lint'
import { EditorSelection } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { useStore, isFileTab } from '../store/store'
import { getView, whenView } from '../editor/views'
import { saveFile } from '../editor/actions'
import { languageFor } from '../lib/languages'
import { baseName, isAbsolute, joinPath, samePath } from '../lib/paths'
import type { ServerDiagnostic } from '../lsp/codeActions'
import {
  errorResult,
  fileUri,
  findTextRange,
  jsonResult,
  pathFromUri,
  textResult,
  toClaudeDiagnostic,
  type ToolResult
} from './protocol'
import { closeAllProposals, closeProposal, openProposal, type OpenDiffArgs } from './proposals'
import { latestSelection, selectionOf } from './selection'

/** Claude Code's IDE tools, answered from Whisk's open folder, tabs and editors. */

type Args = Record<string, unknown>

const str = (value: unknown) => (typeof value === 'string' ? value : '')

/** Claude Code sends absolute paths, but a relative one is taken from the open folder. */
function resolvePath(path: string): string {
  const root = useStore.getState().root
  return isAbsolute(path) || !root ? path : joinPath(root, path)
}

function openTab(path: string) {
  return useStore.getState().tabs.find((t) => isFileTab(t) && samePath(t.path, path)) ?? null
}

async function openFile(args: Args): Promise<ToolResult> {
  const path = resolvePath(str(args.filePath))
  const before = useStore.getState().active
  if (!(await useStore.getState().openFile(path))) return errorResult(`Couldn’t open ${path}`)
  const view = await whenView(openTab(path)?.path ?? path)
  const startText = str(args.startText)
  if (view && startText) {
    const range = findTextRange(view.state.doc.toString(), startText, str(args.endText) || undefined, args.selectToEndOfLine === true)
    if (range) view.dispatch({ selection: EditorSelection.range(range.from, range.to), effects: EditorView.scrollIntoView(range.from, { y: 'center' }) })
  }
  if (args.makeFrontmost !== false) return textResult(`Opened file: ${path}`)
  if (before && !samePath(before, path)) useStore.getState().setActive(before)
  return jsonResult({ success: true, filePath: path, languageId: languageFor(path).lspId, lineCount: view?.state.doc.lines ?? 0 })
}

function currentSelection(): ToolResult {
  const path = useStore.getState().active
  const view = getView(path)
  if (!view || !path) return jsonResult({ success: false, message: 'No active editor found' })
  return jsonResult({ success: true, ...selectionOf(view, path) })
}

function lastSelection(): ToolResult {
  const latest = latestSelection()
  return jsonResult(latest ? { success: true, ...latest } : { success: false, message: 'No selection available' })
}

function openEditors(): ToolResult {
  const { tabs, active, paneActive, dirty } = useStore.getState()
  return jsonResult({
    tabs: tabs.filter(isFileTab).map((t) => {
      const pane = t.pane ?? 0
      return {
        uri: fileUri(t.path),
        isActive: t.path === active,
        isPinned: false,
        isPreview: false,
        isDirty: !!dirty[t.path],
        label: t.name,
        groupIndex: pane,
        viewColumn: pane + 1,
        isGroupActive: paneActive[pane] === t.path,
        fileName: t.path,
        languageId: languageFor(t.path).lspId,
        lineCount: getView(t.path)?.state.doc.lines ?? 0
      }
    })
  })
}

function workspaceFolders(): ToolResult {
  const root = useStore.getState().root
  return jsonResult({ success: true, folders: root ? [{ name: baseName(root), uri: fileUri(root), path: root }] : [], rootPath: root })
}

function diagnosticsIn(path: string) {
  const view = getView(path)
  const found: ReturnType<typeof toClaudeDiagnostic>[] = []
  if (!view) return found
  forEachDiagnostic(view.state, (d, from, to) => {
    const lsp = (d as ServerDiagnostic).lsp as { code?: unknown } | undefined
    found.push(toClaudeDiagnostic(view.state.doc, { ...d, from, to, code: lsp?.code }))
  })
  return found
}

/**
 * Whisk has problems for the files it has open. Asked about one file, it answers
 * with that file's URI as given, which Claude Code checks against what it asked.
 */
function diagnostics(args: Args): ToolResult {
  const uri = str(args.uri)
  if (uri) return jsonResult([{ uri, diagnostics: diagnosticsIn(openTab(pathFromUri(uri))?.path ?? pathFromUri(uri)) }])
  const files = useStore.getState().tabs.filter(isFileTab).map((t) => ({ uri: fileUri(t.path), diagnostics: diagnosticsIn(t.path) }))
  return jsonResult(files.filter((f) => f.diagnostics.length > 0))
}

function documentDirty(args: Args): ToolResult {
  const tab = openTab(resolvePath(str(args.filePath)))
  if (!tab) return jsonResult({ success: false, message: `Document not open: ${str(args.filePath)}` })
  return jsonResult({ success: true, filePath: tab.path, isDirty: !!useStore.getState().dirty[tab.path], isUntitled: false })
}

async function saveDocument(args: Args): Promise<ToolResult> {
  const tab = openTab(resolvePath(str(args.filePath)))
  if (!tab) return jsonResult({ success: false, message: `Document not open: ${str(args.filePath)}` })
  await saveFile(tab.path)
  const saved = !useStore.getState().dirty[tab.path]
  return jsonResult({ success: saved, filePath: tab.path, saved, message: saved ? 'Document saved successfully' : 'Document couldn’t be saved' })
}

export async function runTool(tool: string, args: Args, call: number): Promise<ToolResult> {
  switch (tool) {
    case 'openFile':
      return openFile(args)
    case 'openDiff':
      return openProposal(args as unknown as OpenDiffArgs, call, resolvePath)
    case 'getCurrentSelection':
      return currentSelection()
    case 'getLatestSelection':
      return lastSelection()
    case 'getOpenEditors':
      return openEditors()
    case 'getWorkspaceFolders':
      return workspaceFolders()
    case 'getDiagnostics':
      return diagnostics(args)
    case 'checkDocumentDirty':
      return documentDirty(args)
    case 'saveDocument':
      return saveDocument(args)
    case 'close_tab':
      closeProposal(str(args.tab_name))
      return textResult('TAB_CLOSED')
    case 'closeAllDiffTabs':
      return textResult(`CLOSED_${closeAllProposals()}_DIFF_TABS`)
    default:
      return errorResult(`Whisk doesn’t have a tool called ${tool}.`)
  }
}
