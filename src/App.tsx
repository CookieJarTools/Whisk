import { useEffect, useRef, useState } from 'react'
import { useStore } from './store/store'
import { useSettings } from './store/settings'
import { TitleBar } from './components/TitleBar'
import { Sidebar } from './components/Sidebar'
import { EditorArea } from './components/EditorArea'
import { StatusBar } from './components/StatusBar'
import { SearchEverywhere } from './components/SearchEverywhere'
import { NewProjectWizard } from './components/NewProjectWizard'
import { UsagesPopup } from './components/UsagesPopup'
import { BreakpointEditor } from './components/BreakpointEditor'
import { ContextMenu, Toasts } from './components/Overlays'
import { SettingsDialog } from './components/Settings'
import { Welcome } from './components/Welcome'
import { GitDialogs } from './components/GitView'
import { loadPlugins } from './plugins/host'
import { stopAllServers } from './lsp/servers'
import claudePlugin from './plugins/claude'
import { testsPlugin } from './tests/plugin'
import { installRun } from './run/store'
import { installTests } from './tests/runner'
import { installBreakpoints } from './debug/breakpoints'
import { installDebug } from './debug/session'
import './components/panelViews'
import { installKeymap } from './keymap/keymap'
import { isProjectConfig, loadProjectLint } from './lint/project'
import { onFileSaved } from './editor/actions'
import { startUpdater } from './updates/updates'
import { installSessionSaving, restoreSession } from './editor/session'
import { installAutoSave } from './editor/autoSave'
import { installDiskWatch } from './editor/diskWatch'
import { installGit } from './git/store'
import { installOpenArgs } from './lib/openArgs'
import { installUnity } from './unity/unity'
import { installVoxear } from './voxear/voxear'
import { installProfiler } from './voxear/profiler'
import { installEngineLog } from './voxear/log'
import { voxearPlugin } from './voxear/plugin'
import { installClaudeCode } from './claudeCode/connection'
import { assetUsagesPlugin } from './assetUsages/plugin'
import { installAssetUsages } from './assetUsages/store'

/** How long a slid-in bar stays after the mouse leaves it, so brushing past doesn't flicker. */
const PEEK_LINGER_MS = 350

/** Zen-style reveal: show on entering an edge strip, hide a moment after leaving. */
function usePeek() {
  const [open, setOpen] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  const show = () => {
    clearTimeout(timer.current)
    setOpen(true)
  }
  const hide = () => {
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      // Keep it out while one of its menus is open.
      if (!useStore.getState().menu) setOpen(false)
    }, PEEK_LINGER_MS)
  }
  return { open, show, hide }
}

export default function App() {
  const root = useStore((s) => s.root)
  const hideTitleBar = useSettings((s) => s.hideTitleBar)
  const hideExplorer = useSettings((s) => s.hideExplorer)
  const top = usePeek()
  const left = usePeek()

  useEffect(() => {
    installKeymap()
    onFileSaved((path) => isProjectConfig(path) && loadProjectLint(useStore.getState().root))
    startUpdater()
    installSessionSaving()
    installAutoSave()
    installDiskWatch()
    installGit()
    installRun()
    installTests()
    installBreakpoints()
    installDebug()
    loadPlugins([claudePlugin, testsPlugin, voxearPlugin, assetUsagesPlugin])
    installUnity()
    installVoxear()
    installProfiler()
    installEngineLog()
    installAssetUsages()
    installOpenArgs()
    installClaudeCode()
  }, [])

  // Language servers belong to a folder; switching folders restarts them.
  useEffect(() => {
    loadProjectLint(root)
    if (root && useStore.getState().tabs.length === 0) void restoreSession(root)
    return () => {
      stopAllServers()
    }
  }, [root])

  const explorerFloats = !!root && hideExplorer
  return (
    <div className={`app${hideTitleBar ? ' no-titlebar' : ''}`} onContextMenu={(e) => e.preventDefault()}>
      {hideTitleBar ? (
        <>
          <div className="edge edge-top" onMouseEnter={top.show} />
          <div className={`titlebar-float${top.open ? ' peek' : ''}`} onMouseEnter={top.show} onMouseLeave={top.hide}>
            <TitleBar />
          </div>
        </>
      ) : (
        <TitleBar />
      )}
      <div className="body">
        {explorerFloats && <div className="edge edge-left" onMouseEnter={left.show} />}
        {root && (
          <Sidebar
            floating={explorerFloats}
            peek={left.open}
            onMouseEnter={explorerFloats ? left.show : undefined}
            onMouseLeave={explorerFloats ? left.hide : undefined}
          />
        )}
        <div className="panel">
          {root ? <EditorArea /> : <Welcome />}
          <StatusBar />
        </div>
      </div>
      <SearchEverywhere />
      <NewProjectWizard />
      <UsagesPopup />
      <BreakpointEditor />
      <SettingsDialog />
      <GitDialogs />
      <ContextMenu />
      <Toasts />
    </div>
  )
}
