import type { IdePlugin, SymbolInfo } from '../plugins/api'
import { ipc } from '../lib/ipc'
import { baseName } from '../lib/paths'
import { scopeField } from '../editor/scopes'
import { allViews, getView, whenView } from '../editor/views'
import { refreshLenses } from '../editor/codeLens'
import { usePanel } from '../store/panel'
import { useStore } from '../store/store'
import { captureGpuFrame, profileRender } from './profiler'
import { MARKER, removeScopes, scopeLanguage, scopeName, toggleScope } from './scopes'
import { useVoxear } from './voxear'

/**
 * Voxear's tools in the editor: "⏱ Time it" above each method and function
 * puts a temporary profiler scope at the top of its body (and takes it out
 * again), and commands open the Profiler and the engine log, capture a GPU
 * frame and profile a render.
 */

const toast = (message: string, kind?: 'info' | 'success' | 'error') => useStore.getState().toast(message, kind)

/** Adds a temporary scope to `symbol`'s body, or takes it out when it has one. */
async function timeSymbol(symbol: SymbolInfo) {
  const language = scopeLanguage(symbol.path)
  if (!language) return
  if (!(await useStore.getState().openFile(symbol.path))) return
  const view = getView(symbol.path) ?? (await whenView(symbol.path))
  if (!view) return
  const found = view.state
    .field(scopeField)
    .symbols.find((s) => s.name === symbol.name && view.state.doc.lineAt(s.from).number === symbol.startLine)
  if (!found) return toast(`Whisk couldn’t find the body of ${symbol.name}.`, 'error')
  const name = scopeName(language, symbol.name, symbol.containers)
  const { edit, added } = toggleScope(view.state.doc.toString(), found.block.from, language, name, symbol.path)
  if (edit.from === edit.to && !edit.insert) return toast(`${symbol.name}’s body is on one line, so there’s no room for a scope.`)
  view.dispatch({ changes: edit, userEvent: 'input' })
  toast(
    added
      ? `Timing “${name}” once ${language === 'rust' ? 'the engine is built again' : 'the scripts build'}. ⏱ again takes it out, as does “Voxear: Remove temporary profiler scopes”.`
      : `Stopped timing “${name}”.`,
    'success'
  )
}

/** Takes every temporary scope out of the project's Rust and C#, in open editors as edits that undo. */
async function removeAllScopes() {
  const root = useStore.getState().root
  if (!root) return
  const found = await ipc.searchProject({ root, query: MARKER, caseSensitive: true, wholeWord: false, regex: false, fileMask: '*.rs, *.cs', includeHidden: false, maxResults: 5000 })
  const files = [...new Set(found.matches.map((m) => m.path))]
  let removed = 0
  for (const path of files) {
    const view = getView(path)
    if (view) {
      const changes = []
      for (let n = 1; n <= view.state.doc.lines; n++) {
        const line = view.state.doc.line(n)
        if (!line.text.trimEnd().endsWith(MARKER)) continue
        changes.push({ from: line.from, to: Math.min(line.to + 1, view.state.doc.length) })
      }
      view.dispatch({ changes, userEvent: 'delete' })
      removed += changes.length
      continue
    }
    const text = await ipc.readText(path)
    const cleaned = removeScopes(text)
    if (cleaned.removed) await ipc.writeText(path, cleaned.text)
    removed += cleaned.removed
  }
  toast(removed ? `Took out ${removed} temporary profiler scope${removed === 1 ? '' : 's'} from ${files.length === 1 ? baseName(files[0]) : `${files.length} files`}.` : 'There are no temporary profiler scopes in the project.', 'success')
}

const inVoxear = () => !!useVoxear.getState().project

function needProject(run: () => unknown) {
  return () => {
    if (!inVoxear()) return toast('Open a Voxear project first.')
    void run()
  }
}

export const voxearPlugin: IdePlugin = {
  id: 'whisk.voxear',
  name: 'Voxear',
  activate(ctx) {
    // "⏱ Time it" shows in a Voxear project only, which is known a moment after files open.
    useVoxear.subscribe((s, prev) => {
      if (!!s.project !== !!prev.project) for (const view of allViews()) view.dispatch({ effects: refreshLenses.of(null) })
    })
    ctx.registerSymbolAction({
      id: 'voxear-time',
      label: '⏱ Time it',
      title: 'Time it in the Voxear Profiler (a temporary scope)',
      kinds: ['method', 'function'],
      when: (s) => inVoxear() && scopeLanguage(s.path) !== null,
      run: (symbol) => timeSymbol(symbol)
    })
    ctx.registerCommand({ id: 'voxear.profiler', title: 'Voxear: Show the Profiler', run: needProject(() => usePanel.getState().show('profiler')) })
    ctx.registerCommand({ id: 'voxear.log', title: 'Voxear: Show the engine log', run: needProject(() => usePanel.getState().show('enginelog')) })
    ctx.registerCommand({ id: 'voxear.capture', title: 'Voxear: Capture a GPU frame in RenderDoc', run: needProject(captureGpuFrame) })
    ctx.registerCommand({ id: 'voxear.profileRender', title: 'Voxear: Profile a render', run: needProject(() => profileRender()) })
    ctx.registerCommand({ id: 'voxear.removeScopes', title: 'Voxear: Remove temporary profiler scopes', run: () => void removeAllScopes() })
  }
}
