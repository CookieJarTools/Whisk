import { create } from 'zustand'
import { ipc } from '../lib/ipc'
import { baseName, isAbsolute, joinPath } from '../lib/paths'
import { isWindows } from '../lib/platform'
import { runCommand } from '../lib/runCommand'
import { usePanel } from '../store/panel'
import { useStore } from '../store/store'
import { openTerminal } from '../terminal/terminals'
import { parseSaved, type ProfileFrame, type SavedProfile } from './summary'
import { call, isFailure, liveSource, useVoxear, type LinkName } from './voxear'

/**
 * The Profiler view's frames: read live from the game or editor running on
 * the project (`profiler.frames` on its link, which samples only while
 * something reads), or from a saved profile. Frames are read only while the
 * view shows and records, so a game nobody watches pays nothing.
 */

/** How often frames are read while the view shows. */
const POLL_MS = 250
/** The most frames kept; at 60 frames a second, twenty seconds. */
const KEPT = 1200
export const PROFILES_FOLDER = '.voxear/Profiles'
const RENDER_PROFILE = 'Render.json'

export type FrameWindow = 60 | 300 | 'all' | 'timed'

interface ProfilerState {
  /** Where frames come from: a live program, a saved file, or the live one running (null). */
  source: LinkName | 'file' | null
  /** Which live program the frames now shown came from. */
  reading: LinkName | null
  file: { path: string; label: string } | null
  frames: ProfileFrame[]
  next: number | null
  recording: boolean
  /** A frame picked on the chart, shown alone; null for the window. */
  picked: number | null
  window: FrameWindow
  view: 'tree' | 'name'
  filter: string
  /** Why no frames come, when they don't. */
  status: string | null
  busy: string | null
}

export const useProfiler = create<ProfilerState>(() => ({
  source: null,
  reading: null,
  file: null,
  frames: [],
  next: null,
  recording: true,
  picked: null,
  window: 60,
  view: 'tree',
  filter: '',
  status: null,
  busy: null
}))

const toast = (message: string, kind?: 'info' | 'success' | 'error') => useStore.getState().toast(message, kind)
const failureText = (e: unknown) => (isFailure(e) ? e.message : e instanceof Error ? e.message : String(e))

/** Shows frames from `source`, or from whichever runs when null. */
export function pickSource(source: LinkName | null) {
  useProfiler.setState({ source, reading: null, frames: [], next: null, picked: null, file: null, status: null, recording: true })
}

export function clearFrames() {
  useProfiler.setState({ frames: [], picked: null })
}

async function poll() {
  const s = useProfiler.getState()
  const { open, view } = usePanel.getState()
  if (!open || view !== 'profiler' || !s.recording || s.source === 'file') return
  const from = s.source ?? liveSource()
  if (!from) {
    if (s.reading || !s.status) useProfiler.setState({ reading: null, status: 'Nothing is running on this project. Press ▶ on Play, or open the Voxear editor.' })
    return
  }
  // A different program: start again from its frames.
  const after = s.reading === from ? s.next : null
  try {
    const read = await call<{ frames: ProfileFrame[]; next: number }>(from, 'profiler.frames', after === null ? {} : { after })
    const now = useProfiler.getState()
    if (now.source !== s.source || !now.recording) return
    const frames = now.reading === from ? [...now.frames, ...read.frames].slice(-KEPT) : read.frames
    useProfiler.setState({ reading: from, frames, next: read.next, status: frames.length ? null : `Waiting for the ${from === 'Game' ? 'game' : 'editor'}’s first frames…` })
  } catch (e) {
    const missing = isFailure(e) && (e.kind === 'absent' || e.kind === 'gone')
    useProfiler.setState({ reading: null, status: missing ? `The ${from === 'Game' ? 'game' : 'editor'} isn’t running.` : `The ${from.toLowerCase()} didn’t give its frames: ${failureText(e)}` })
  }
}

const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '.')

/** Saves the frames shown, in the same form as `vox render --profile-out`, to the project's .voxear/Profiles. */
export async function saveProfile() {
  const { frames, reading, file } = useProfiler.getState()
  const project = useVoxear.getState().project
  if (!project || !frames.length) return toast('There are no frames to save yet.')
  const saved: SavedProfile = { voxear_profile: 1, source: reading?.toLowerCase() ?? 'file', project: project.name, frames }
  const path = joinPath(joinPath(project.root, '.voxear'), joinPath('Profiles', `${stamp()} ${reading ?? baseName(file?.path ?? 'Profile').replace(/\.json$/, '')}.json`))
  await ipc.writeText(path, JSON.stringify(saved))
  toast(`Saved ${frames.length} frames to ${PROFILES_FOLDER}/${baseName(path)}.`, 'success')
}

/** Shows a saved profile. */
export async function openProfile(path: string) {
  try {
    const saved = parseSaved(await ipc.readText(path))
    const label = [saved.source === 'render' ? 'Render' : saved.source, saved.gpu_name].filter(Boolean).join(' on ')
    const timed = saved.frames.some((f) => f.timed)
    useProfiler.setState({ source: 'file', reading: null, file: { path, label: `${baseName(path)} · ${label}` }, frames: saved.frames, next: null, picked: null, status: null, window: timed ? 'timed' : 'all' })
    usePanel.getState().show('profiler')
  } catch (e) {
    toast(`Couldn’t open ${baseName(path)}: ${failureText(e)}`, 'error')
  }
}

/** The saved profiles in the project, newest first. */
export async function savedProfiles(): Promise<{ name: string; path: string }[]> {
  const root = useVoxear.getState().project?.root
  if (!root) return []
  const entries = await ipc.listDir(joinPath(joinPath(root, '.voxear'), 'Profiles')).catch(() => [])
  return entries
    .filter((e) => !e.is_dir && e.name.endsWith('.json'))
    .sort((a, b) => (a.name === RENDER_PROFILE ? -1 : b.name === RENDER_PROFILE ? 1 : b.name.localeCompare(a.name)))
    .map((e) => ({ name: e.name, path: e.path }))
}

const quote = (s: string) => (/[\s"']/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s)

/** The engine's command line for `args`, with what the engine needs set around it when run through the shell. */
function voxCommand(args: string[]): string | null {
  const engine = useVoxear.getState().engine
  if (!engine) return null
  const line = [quote(engine.vox), ...args.map(quote)].join(' ')
  if (!engine.home) return line
  return isWindows ? `$env:VOXEAR_HOME=${quote(engine.home)}; & ${line}` : `VOXEAR_HOME=${quote(engine.home)} ${line}`
}

function needEngine(): boolean {
  if (useVoxear.getState().engine) return true
  toast('Whisk can’t find the Voxear engine for this project. Choose it in the bar above the editor.', 'error')
  return false
}

/** Renders the project offscreen with the CPU and GPU timed, in the Run panel, then shows the profile. */
export async function profileRender(frames = 300) {
  const project = useVoxear.getState().project
  const engine = useVoxear.getState().engine
  if (!project || !needEngine() || !engine) return
  const out = `${PROFILES_FOLDER}/${RENDER_PROFILE}`
  usePanel.getState().show('run')
  await openTerminal({
    kind: 'run',
    title: 'Profile a render',
    cwd: project.root,
    program: engine.vox,
    args: ['render', '.', '--frames', String(frames), '--profile', '--profile-out', out, '--out', `${PROFILES_FOLDER}/Render.png`],
    env: engine.home ? { VOXEAR_HOME: engine.home } : undefined,
    onExit: (code) => {
      if (code === 0) void openProfile(joinPath(project.root, out.replace(/\//g, project.root.includes('\\') ? '\\' : '/')))
      else toast('The render didn’t finish. Its output is in the Run panel.', 'error')
    }
  })
}

/** Opens a capture in RenderDoc: its own program where it's installed, as desktops don't all know .rdc files. */
async function openCapture(path: string) {
  try {
    const qrenderdoc = await ipc.which('qrenderdoc')
    if (qrenderdoc) void runCommand(`${quote(qrenderdoc)} ${quote(path)}`, () => {})
    else await ipc.openPath(path)
    toast(`Captured ${baseName(path)}, in .voxear/Captures. It opens in RenderDoc.`, 'success')
  } catch {
    toast(`Captured ${path}. Open it in RenderDoc.`, 'success')
  }
}

/**
 * Captures a frame in RenderDoc. A game started with RenderDoc captures its next frame, and RenderDoc opens on it;
 * otherwise Whisk renders the project offscreen with RenderDoc and opens that frame.
 */
export async function captureGpuFrame() {
  const project = useVoxear.getState().project
  if (!project || useProfiler.getState().busy) return
  if (useVoxear.getState().game?.alive) {
    useProfiler.setState({ busy: 'Capturing the game’s next frame…' })
    try {
      const done = await call<{ path: string }>('Game', 'gpu.capture')
      await openCapture(done.path)
      return
    } catch (e) {
      if (!isFailure(e) || e.kind !== 'not_allowed') return toast(`Couldn’t capture the game’s frame: ${failureText(e)}`, 'error')
      toast('The game wasn’t started with RenderDoc, so Whisk captures a render of its own. “Play with RenderDoc” captures the game itself.')
    } finally {
      useProfiler.setState({ busy: null })
    }
  }
  if (!needEngine()) return
  const command = voxCommand(['render', '.', '--renderdoc', '--frames', '30', '--out', '.voxear/Captures/Capture.png'])!
  useProfiler.setState({ busy: 'Rendering a frame to capture…' })
  const lines: string[] = []
  try {
    const code = await runCommand(command, (line) => lines.push(line), project.root)
    const captured = lines.map((l) => /RenderDoc capture: (.+\.rdc)\s*$/.exec(l)?.[1]).find(Boolean)
    if (code === 0 && captured) return openCapture(isAbsolute(captured) ? captured : joinPath(project.root, captured.replace(/^\.[\\/]/, '')))
    const missing = lines.some((l) => /RenderDoc/i.test(l) && /not (found|loaded|installed)|couldn|could not/i.test(l))
    toast(missing ? 'RenderDoc isn’t installed. Get it from renderdoc.org, then capture again.' : `The capture didn’t work: ${lines.slice(-3).join(' ') || `exit code ${code}`}`, 'error')
  } finally {
    useProfiler.setState({ busy: null })
  }
}

let installed = false

export function installProfiler() {
  if (installed) return
  installed = true
  let reading = false
  window.setInterval(async () => {
    if (reading) return
    reading = true
    try {
      await poll()
    } finally {
      reading = false
    }
  }, POLL_MS)
  // Another project: its own frames.
  useVoxear.subscribe((s, prev) => {
    if (s.project?.root !== prev.project?.root) pickSource(null)
  })
}
