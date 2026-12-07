import { registerPanelView, TerminalTabs } from './BottomPanel'
import { TestsView } from './TestsView'
import { DebugView } from './DebugView'
import { ProfilerView } from './ProfilerView'
import { EngineLogView } from './EngineLogView'
import { ReplacePreviewView } from './ReplacePreview'
import { useVoxear } from '../voxear/voxear'
import { useReplace } from '../editor/replaceInFiles'

// The bottom panel's Run, Tests and Debug views (the terminal view is built in).
registerPanelView({
  id: 'run',
  label: 'Run',
  render: () => <TerminalTabs kind="run" empty={<>Nothing has run yet. Pick a configuration at the top and press ▶.</>} />
})
registerPanelView({ id: 'tests', label: 'Tests', render: () => <TestsView /> })
registerPanelView({ id: 'debug', label: 'Debug', render: () => <DebugView /> })

// A Replace in Files preview, while there is one.
registerPanelView({ id: 'replace', label: 'Replace', render: () => <ReplacePreviewView />, useShown: () => useReplace((s) => !!s.session) })

// A Voxear project's Profiler and its engine's log.
const useVoxearProject = () => useVoxear((s) => !!s.project)
registerPanelView({ id: 'profiler', label: 'Profiler', render: () => <ProfilerView />, useShown: useVoxearProject })
registerPanelView({ id: 'enginelog', label: 'Engine log', render: () => <EngineLogView />, useShown: useVoxearProject })
