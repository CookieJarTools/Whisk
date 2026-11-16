import { useStore, type MenuItem } from '../store/store'
import { usePanel } from '../store/panel'
import { captureGpuFrame, profileRender } from '../voxear/profiler'
import { chooseEngine, engineLabel, pickSample, useVoxear } from '../voxear/voxear'
import { Icon } from './Icon'

/** Shown above the editor in a Voxear project whose engine Whisk can't find. */
export function VoxearBanner() {
  const project = useVoxear((s) => s.project)
  const engine = useVoxear((s) => s.engine)
  const looked = useVoxear((s) => s.looked)
  if (!project || !looked || engine) return null
  return (
    <div className="unity-banner">
      <Icon name="sparkle" size={13} />
      <span>
        This is a Voxear project, but Whisk can’t find the engine it runs with: no install it’s pinned to, no checkout it sits in, and no
        <code> vox</code> on the PATH. Choose the engine’s <code>vox</code> once, and Play, debugging and the Profiler work from then on.
      </span>
      <button className="btn btn-primary" onClick={() => void chooseEngine()}>
        Choose vox…
      </button>
    </div>
  )
}

/** In the status bar: the Voxear project, and the game or editor running on it. */
export function VoxearChip() {
  const project = useVoxear((s) => s.project)
  const engine = useVoxear((s) => s.engine)
  const game = useVoxear((s) => s.game)
  const editor = useVoxear((s) => s.editor)
  const samples = useVoxear((s) => s.samples)
  if (!project) return null
  const running = [game && 'game', editor && 'editor'].filter(Boolean).join(' and ')
  const title = [engine ? engineLabel(engine) : 'No engine found', running ? `Running: ${running}` : 'Nothing running'].join('\n')
  const open = (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect()
    const items: MenuItem[] = [
      { label: 'Profiler', hint: 'CPU samples and GPU passes', onSelect: () => usePanel.getState().show('profiler') },
      { label: 'Engine log', onSelect: () => usePanel.getState().show('enginelog') },
      { label: 'Capture a GPU frame', hint: 'RenderDoc', onSelect: () => void captureGpuFrame() },
      { label: 'Profile a render', onSelect: () => void profileRender() },
      { type: 'divider' },
      { label: 'Choose the engine…', hint: engine ? engine.from : 'not found', onSelect: () => void chooseEngine() }
    ]
    if (project.sample && samples.length > 1) {
      items.push({ type: 'divider' }, { type: 'header', label: 'Work on the sample' }, ...samples.map((name) => ({ label: name === project.name ? `● ${name}` : name, onSelect: () => void pickSample(name) })))
    }
    useStore.getState().openMenu(r.left, Math.max(8, r.top - items.length * 28 - 16), items)
  }
  return (
    <button className="sb-item" title={title} onClick={open}>
      <span className={`sb-dot ${running ? 'ready' : engine ? '' : 'missing'}`} />
      {project.sample ? `${project.name} (sample)` : project.name}
      {running && <span className="sb-voxear-running"> · {running}</span>}
    </button>
  )
}
