/**
 * Profiled frames from a Voxear game, editor or saved render, and what they
 * add up to. The engine sends each frame's CPU samples in the order of their
 * tree, each with how deep it ran, and the GPU's passes in the frame's order
 * (see `profile_frames` in the engine).
 *
 * Over a run of frames each sample and pass gets its mean, least and slowest.
 * The least is the one to compare: other programs using the GPU or CPU only
 * ever add time, so the quickest of sixty frames is the work's own.
 */

export interface ProfileSample {
  name: string
  depth: number
  ms: number
  self_ms: number
  calls: number
  alloc?: number
}

export interface ProfileFrame {
  frame: number
  frame_ms: number
  cpu_ms: number
  gpu_ms: number
  samples: ProfileSample[]
  gpu: { pass: string; ms: number }[]
  /** A saved render's last frames, the ones its timings are over. */
  timed?: boolean
  /** A saved render's loading, before its first frame. */
  loading?: boolean
}

/** A saved profile, as `vox render --profile-out` and Whisk's Save write it. */
export interface SavedProfile {
  voxear_profile: number
  source: string
  project?: string
  gpu_name?: string
  frames: ProfileFrame[]
}

/** Samples that wait on the GPU or the display rather than work; they fill a frame with vsync on, so they go last. */
export const WAITS = ['Wait for GPU', 'Wait for Display']
export const isWait = (name: string) => WAITS.includes(name)
const costliest = (a: ScopeRow, b: ScopeRow) => Number(isWait(a.name)) - Number(isWait(b.name)) || b.mean - a.mean

export interface Stat {
  mean: number
  least: number
  slowest: number
}

export interface ScopeRow extends Stat {
  /** Names from the frame down, joined with " / ". */
  path: string
  name: string
  depth: number
  /** The path of the sample it ran in; null at the top. */
  parent: string | null
  /** Time outside the samples in it, on average. */
  self: number
  /** Runs a frame, on average. */
  calls: number
  /** In how many of the frames it ran. */
  frames: number
}

export interface PassRow extends Stat {
  name: string
  /** Which run of a pass of that name, from 1, for passes such as Bloom's that run several times. */
  run: number
}

export interface Summary {
  frames: number
  frame: Stat
  cpu: Stat
  gpu: Stat
  /** The samples as a tree, in the order they first ran. */
  tree: ScopeRow[]
  /** Each name's time added up wherever it ran in the frame, the most first. */
  byName: ScopeRow[]
  passes: PassRow[]
  /** The passes' least times added up, and the frame's least GPU time. */
  passesLeast: number
}

/** Mean, least and slowest of `values`; zeros for none. */
export function stat(values: number[]): Stat {
  if (!values.length) return { mean: 0, least: 0, slowest: 0 }
  let sum = 0
  let least = Infinity
  let slowest = -Infinity
  for (const v of values) {
    sum += v
    least = Math.min(least, v)
    slowest = Math.max(slowest, v)
  }
  return { mean: sum / values.length, least, slowest }
}

interface Gathered {
  name: string
  depth: number
  parent: string | null
  ms: number[]
  self: number
  calls: number
}

function gather(into: Map<string, Gathered>, key: string, parent: string | null, name: string, depth: number, sample: Pick<ProfileSample, 'ms' | 'self_ms' | 'calls'>) {
  const row = into.get(key) ?? { name, depth, parent, ms: [], self: 0, calls: 0 }
  row.ms.push(sample.ms)
  row.self += sample.self_ms
  row.calls += sample.calls
  into.set(key, row)
}

function rows(gathered: Map<string, Gathered>, frames: number): ScopeRow[] {
  return [...gathered].map(([path, g]) => {
    // A frame the sample didn't run in counts as none of its time in the mean; least and slowest are over the frames it ran in.
    const s = stat(g.ms)
    return { path, name: g.name, depth: g.depth, parent: g.parent, mean: (s.mean * g.ms.length) / frames, least: s.least, slowest: s.slowest, self: g.self / frames, calls: g.calls / frames, frames: g.ms.length }
  })
}

/** What `frames` add up to. Loading frames are left out. */
export function summarize(frames: ProfileFrame[]): Summary {
  const shown = frames.filter((f) => !f.loading)
  const n = Math.max(1, shown.length)
  const tree = new Map<string, Gathered>()
  const byName = new Map<string, Gathered>()
  const passes = new Map<string, { name: string; run: number; ms: number[] }>()
  for (const frame of shown) {
    const path: string[] = []
    const names = new Map<string, { ms: number; self_ms: number; calls: number }>()
    for (const s of frame.samples) {
      path.length = Math.min(path.length, s.depth)
      const parent = path.length ? path.join(' / ') : null
      path.push(s.name)
      gather(tree, path.join(' / '), parent, s.name, s.depth, s)
      // A name inside itself (a sample nested in one of the same name) is counted once, at the outer one.
      const nested = path.slice(0, -1).includes(s.name)
      const sum = names.get(s.name) ?? { ms: 0, self_ms: 0, calls: 0 }
      if (!nested) sum.ms += s.ms
      sum.self_ms += s.self_ms
      sum.calls += s.calls
      names.set(s.name, sum)
    }
    for (const [name, sum] of names) gather(byName, name, null, name, 0, sum)
    const runs = new Map<string, number>()
    for (const p of frame.gpu) {
      const run = (runs.get(p.pass) ?? 0) + 1
      runs.set(p.pass, run)
      const key = `${p.pass}#${run}`
      const row = passes.get(key) ?? { name: p.pass, run, ms: [] }
      row.ms.push(p.ms)
      passes.set(key, row)
    }
  }
  const passRows: PassRow[] = [...passes.values()].map((p) => ({ name: p.name, run: p.run, ...stat(p.ms) }))
  return {
    frames: shown.length,
    frame: stat(shown.map((f) => f.frame_ms)),
    cpu: stat(shown.map((f) => f.cpu_ms)),
    gpu: stat(shown.map((f) => f.gpu_ms)),
    tree: rows(tree, n),
    byName: rows(byName, n).sort(costliest),
    passes: passRows,
    passesLeast: passRows.reduce((sum, p) => sum + p.least, 0)
  }
}

/** The frames a summary is over: the last `count`, or for a saved render its timed ones when `count` is 'timed'. */
export function windowOf(frames: ProfileFrame[], count: number | 'all' | 'timed'): ProfileFrame[] {
  if (count === 'all') return frames
  if (count === 'timed') {
    const timed = frames.filter((f) => f.timed)
    return timed.length ? timed : frames
  }
  return frames.slice(-count)
}

/** Reads a saved profile, or explains why it isn't one. */
export function parseSaved(text: string): SavedProfile {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error('This file isn’t JSON.')
  }
  const saved = data as SavedProfile
  if (!saved || typeof saved.voxear_profile !== 'number' || !Array.isArray(saved.frames)) throw new Error('This file isn’t a saved Voxear profile.')
  if (saved.voxear_profile > 1) throw new Error(`This profile was saved by a newer Voxear (format ${saved.voxear_profile}). Update Whisk to read it.`)
  return saved
}

/** Milliseconds as the tables show them. */
export function ms(value: number): string {
  if (value === 0) return '0'
  if (value < 0.01) return value.toFixed(4)
  if (value < 1) return value.toFixed(3)
  if (value < 100) return value.toFixed(2)
  return value.toFixed(0)
}

export interface TreeRow extends ScopeRow {
  hasChildren: boolean
}

/** The tree's rows with each under the one it ran in, the costliest first among those beside each other, waits last. */
export function treeOrder(rows: ScopeRow[]): TreeRow[] {
  const children = new Map<string | null, ScopeRow[]>()
  for (const row of rows) children.set(row.parent, [...(children.get(row.parent) ?? []), row])
  const out: TreeRow[] = []
  const visit = (parent: string | null) => {
    for (const row of [...(children.get(parent) ?? [])].sort(costliest)) {
      out.push({ ...row, hasChildren: children.has(row.path) })
      visit(row.path)
    }
  }
  visit(null)
  return out
}
