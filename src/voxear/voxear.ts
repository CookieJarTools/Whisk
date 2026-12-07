import { create } from 'zustand'
import { open } from '@tauri-apps/plugin-dialog'
import { ipc, type VoxearEngine, type VoxearFailure, type VoxearLinkAbout } from '../lib/ipc'
import { joinPath } from '../lib/paths'
import { isWindows } from '../lib/platform'
import { useSettings } from '../store/settings'
import { useStore } from '../store/store'
import { parseProject } from './project'

/**
 * Voxear projects: a folder with a `voxear.toml`. Whisk finds the engine the
 * project runs with (see `voxear_engine` in src-tauri/src/voxear.rs), offers
 * Play, Editor and native debugging as run configurations, and watches the
 * project's `.voxear` folder for a running editor or game. Each writes a link
 * file there (`Editor`, `Game`) that Whisk calls for profiled frames, the log
 * and GPU captures, with nothing to set up.
 *
 * Opened on the engine's own source checkout, one of its samples stands in
 * for the project (Hello, or the one picked last), so the engine's Rust can be
 * timed and debugged against it.
 */

export type LinkName = 'Editor' | 'Game'

export interface OpenProject {
  root: string
  name: string
  /** The folder open in Whisk is the engine's checkout, and this is one of its samples. */
  sample: boolean
}

interface VoxearState {
  project: OpenProject | null
  /** In the engine's checkout, its samples by name, to pick from. */
  samples: string[]
  /** Null until found, or when there is none. */
  engine: VoxearEngine | null
  /** Looked for the engine at least once for this project. */
  looked: boolean
  /** What is running on the project now, from its link files. */
  editor: VoxearLinkAbout | null
  game: VoxearLinkAbout | null
}

export const useVoxear = create<VoxearState>(() => ({ project: null, samples: [], engine: null, looked: false, editor: null, game: null }))

export const linkFile = (root: string, name: LinkName) => joinPath(joinPath(root, '.voxear'), name)

/** The environment to start the engine's programs in: an install finds its files through VOXEAR_HOME. */
export function engineEnv(engine: VoxearEngine | null): Record<string, string> {
  return engine?.home ? { VOXEAR_HOME: engine.home } : {}
}

/** Quotes for the shell `runCommand` uses: cmd on Windows, where a path can't hold a quote, and sh elsewhere. */
export function shellQuote(s: string, windows = isWindows): string {
  if (windows) return /[\s&|<>^()"]/.test(s) ? `"${s}"` : s
  return /[^\w@%+=:,./-]/.test(s) ? `'${s.replace(/'/g, `'\\''`)}'` : s
}

/** The engine's command line for `args`, for `runCommand`, with VOXEAR_HOME set in front for an install. */
export function voxCommand(engine: VoxearEngine, args: string[], windows = isWindows): string {
  const line = [engine.vox, ...args].map((s) => shellQuote(s, windows)).join(' ')
  if (!engine.home) return line
  return windows ? `set "VOXEAR_HOME=${engine.home}" && ${line}` : `VOXEAR_HOME=${shellQuote(engine.home, false)} ${line}`
}

export const isFailure = (e: unknown): e is VoxearFailure => !!e && typeof e === 'object' && 'kind' in e && 'message' in e

/** A call on the running editor's or game's link. */
export function call<T>(name: LinkName, method: string, args?: Record<string, unknown>): Promise<T> {
  const root = useVoxear.getState().project?.root
  if (!root) return Promise.reject({ kind: 'absent', message: 'No Voxear project is open.' } satisfies VoxearFailure)
  return ipc.voxearCall<T>(linkFile(root, name), method, args)
}

/** Which running program tools should read by default: the game when one runs, else the editor. */
export function liveSource(): LinkName | null {
  const { game, editor } = useVoxear.getState()
  if (game?.alive) return 'Game'
  if (editor?.alive) return 'Editor'
  return null
}

async function readProject(root: string) {
  const text = await ipc.readText(joinPath(root, 'voxear.toml')).catch(() => null)
  return text === null ? null : parseProject(text)
}

const sampleKey = (root: string) => `whisk.voxear.sample.${root.replace(/\\/g, '/').toLowerCase()}`

/** The engine's source checkout's samples that are projects, by name. */
async function checkoutSamples(root: string): Promise<string[]> {
  if ((await ipc.pathState(joinPath(joinPath(joinPath(root, 'crates'), 'voxear_core'), 'Cargo.toml'))) === 'missing') return []
  const entries = await ipc.listDir(joinPath(root, 'samples')).catch(() => [])
  const found = await Promise.all(entries.filter((e) => e.is_dir).map(async (e) => ((await ipc.pathState(joinPath(e.path, 'voxear.toml'))) === 'missing' ? null : e.name)))
  return found.filter((n): n is string => !!n).sort()
}

function rememberedSample(root: string): string | null {
  try {
    return localStorage.getItem(sampleKey(root))
  } catch {
    return null
  }
}

/** Looks at the open folder again: is it a Voxear project (or the engine's checkout), and which engine runs it. */
export async function refreshVoxear() {
  const root = useStore.getState().root
  if (!root) return useVoxear.setState({ project: null, samples: [], engine: null, looked: false, editor: null, game: null })
  let project: OpenProject | null = null
  let samples: string[] = []
  const own = await readProject(root)
  if (own) project = { root, name: own.name, sample: false }
  else {
    samples = await checkoutSamples(root)
    const wanted = rememberedSample(root)
    const name = samples.find((n) => n === wanted) ?? samples.find((n) => n === 'Hello') ?? samples[0]
    if (name) project = { root: joinPath(joinPath(root, 'samples'), name), name, sample: true }
  }
  if (useStore.getState().root !== root) return
  if (!project) return useVoxear.setState({ project: null, samples: [], engine: null, looked: false, editor: null, game: null })
  const same = useVoxear.getState().project?.root === project.root
  useVoxear.setState({ project, samples, ...(same ? {} : { editor: null, game: null }) })
  const chosen = useSettings.getState().voxearEngine || null
  const engine = await ipc.voxearEngine(project.root, chosen).catch(() => null)
  if (useStore.getState().root !== root) return
  useVoxear.setState({ engine, looked: true })
}

/** In the engine's checkout, works on another of its samples. */
export async function pickSample(name: string) {
  const root = useStore.getState().root
  if (!root) return
  try {
    localStorage.setItem(sampleKey(root), name)
  } catch {
    // Not remembered; Hello comes back next time.
  }
  await refreshVoxear()
}

/** Picks the engine's `vox` by hand, for a project Whisk can't find one for. */
export async function chooseEngine() {
  const picked = await open({ title: 'Choose the Voxear engine (vox)', multiple: false, directory: false })
  if (typeof picked !== 'string') return
  useSettings.getState().set({ voxearEngine: picked })
  await refreshVoxear()
  const engine = useVoxear.getState().engine
  useStore.getState().toast(engine ? `Whisk runs Voxear projects with ${engine.vox} now.` : 'That isn’t a program Whisk can run.', engine ? 'success' : 'error')
}

/** How the engine was found, for a tooltip. */
export function engineLabel(engine: VoxearEngine): string {
  switch (engine.from) {
    case 'chosen':
      return `Voxear from ${engine.vox}, chosen in Whisk`
    case 'environment':
      return `Voxear from VOXEAR_HOME (${engine.home})`
    case 'pinned':
      return `Voxear ${engine.version}, the version this project is pinned to`
    case 'checkout':
      return `Voxear built in this checkout (${engine.vox})`
    case 'installed':
      return `Voxear ${engine.version}, the newest installed`
    case 'path':
      return `Voxear from the PATH (${engine.vox})`
  }
}

const sameLink = (a: VoxearLinkAbout | null, b: VoxearLinkAbout | null) =>
  a === b || (!!a && !!b && a.pid === b.pid && a.alive === b.alive && a.headless === b.headless)

/** Looks at the link files: what is running on the project now. */
async function watchLinks() {
  const root = useVoxear.getState().project?.root
  if (!root) return
  const [editor, game] = await Promise.all([ipc.voxearLink(linkFile(root, 'Editor')).catch(() => null), ipc.voxearLink(linkFile(root, 'Game')).catch(() => null)])
  if (useVoxear.getState().project?.root !== root) return
  const live = (l: VoxearLinkAbout | null) => (l?.alive ? l : null)
  const s = useVoxear.getState()
  if (!sameLink(s.editor, live(editor)) || !sameLink(s.game, live(game))) useVoxear.setState({ editor: live(editor), game: live(game) })
}

const WATCH_MS = 1000
let installed = false

export function installVoxear() {
  if (installed) return
  installed = true
  let root = useStore.getState().root
  void refreshVoxear()
  useStore.subscribe((s) => {
    if (s.root === root) return
    root = s.root
    void refreshVoxear()
  })
  window.setInterval(() => void watchLinks(), WATCH_MS)
}
