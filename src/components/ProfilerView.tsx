import { useMemo, useState } from 'react'
import { useStore, type MenuItem } from '../store/store'
import { ipc } from '../lib/ipc'
import { revealLine } from '../editor/views'
import { captureGpuFrame, clearFrames, openProfile, pickSource, profileRender, saveProfile, savedProfiles, useProfiler, type FrameWindow } from '../voxear/profiler'
import { isWait, ms, summarize, treeOrder, windowOf, type ProfileFrame, type ScopeRow, type Stat } from '../voxear/summary'
import { useVoxear } from '../voxear/voxear'
import { Icon } from './Icon'

/**
 * The Profiler view: frames from the Voxear game or editor running on the
 * project, live, or from a saved profile. A chart of each frame's CPU and GPU
 * time; the CPU's samples as a tree (or added up by name) and the GPU's passes,
 * each with its mean, least and slowest over the frames chosen.
 */

const WINDOWS: { id: FrameWindow; label: string }[] = [
  { id: 60, label: 'Last 60' },
  { id: 300, label: 'Last 300' },
  { id: 'all', label: 'All' }
]
const CHART_FRAMES = 300
/** The chart's top is never under this many milliseconds, so a quick frame doesn't fill it with noise. */
const LEAST_SCALE = 4
const GUIDES = [1000 / 60, 1000 / 30]

function FrameChart({ frames, picked, onPick }: { frames: ProfileFrame[]; picked: number | null; onPick: (frame: number | null) => void }) {
  const shown = frames.slice(-CHART_FRAMES)
  const top = Math.max(LEAST_SCALE, ...shown.map((f) => Math.max(f.cpu_ms, f.gpu_ms))) * 1.15
  const y = (v: number) => 56 - (v / top) * 56
  const gpu = shown.map((f, i) => `${i + 0.5},${y(f.gpu_ms).toFixed(2)}`).join(' ')
  return (
    <svg
      className="prof-chart"
      viewBox={`0 0 ${Math.max(shown.length, 1)} 56`}
      preserveAspectRatio="none"
      onMouseDown={(e) => {
        const r = e.currentTarget.getBoundingClientRect()
        const i = Math.floor(((e.clientX - r.left) / r.width) * shown.length)
        const frame = shown[Math.min(shown.length - 1, Math.max(0, i))]?.frame ?? null
        onPick(frame === picked ? null : frame)
      }}
    >
      {GUIDES.filter((g) => g < top).map((g) => (
        <line key={g} className="prof-guide" x1={0} x2={shown.length} y1={y(g)} y2={y(g)} />
      ))}
      {shown.map((f, i) => (
        <rect key={f.frame} className={`prof-bar${f.frame === picked ? ' on' : ''}`} x={i + 0.1} width={0.8} y={y(f.cpu_ms)} height={56 - y(f.cpu_ms)}>
          <title>{`Frame ${f.frame}: CPU ${ms(f.cpu_ms)} ms, GPU ${ms(f.gpu_ms)} ms`}</title>
        </rect>
      ))}
      <polyline className="prof-gpu-line" points={gpu} />
    </svg>
  )
}

const statCells = (s: Stat) => (
  <>
    <span className="prof-num">{ms(s.mean)}</span>
    <span className="prof-num least">{ms(s.least)}</span>
    <span className="prof-num">{ms(s.slowest)}</span>
  </>
)

/** Opens the code behind a sample: a script's callback by its class, or a scope by its name in quotes. */
async function revealSample(name: string) {
  const root = useStore.getState().root
  if (!root) return
  const callback = /^(?:[\w.]+\.)?(\w+)\.(\w+)\(\)$/.exec(name)
  if (callback) {
    const [, type, method] = callback
    const found = (await ipc.findTypeDefinitions(root, [type], ['cs']).catch(() => []))[0]
    if (found && (await useStore.getState().openFile(found.path))) {
      const text = await ipc.readText(found.path).catch(() => '')
      const at = text.split('\n').findIndex((l) => new RegExp(`\\b${method}\\s*\\(`).test(l))
      return revealLine(found.path, at >= 0 ? at + 1 : found.line)
    }
  }
  const quoted = JSON.stringify(name)
  const hits = await ipc
    .searchProject({ root, query: quoted, caseSensitive: true, wholeWord: false, regex: false, fileMask: '*.rs, *.cs', includeHidden: false, maxResults: 20 })
    .catch(() => null)
  const hit = hits?.matches.find((m) => /profile_(scope|marker)!|Profiler\.|Marker::new|ProfilerMarker/.test(m.text)) ?? hits?.matches[0]
  if (!hit) return useStore.getState().toast(`Whisk didn’t find where “${name}” is sampled.`)
  if (await useStore.getState().openFile(hit.path)) revealLine(hit.path, hit.line, hit.col)
}

function CpuTable({ rows, byName, filter }: { rows: ScopeRow[]; byName: boolean; filter: string }) {
  const [closed, setClosed] = useState<Set<string>>(() => new Set())
  const text = filter.trim().toLowerCase()
  const ordered = useMemo(() => (byName ? rows.map((r) => ({ ...r, hasChildren: false })) : treeOrder(rows)), [rows, byName])
  const visible = text
    ? ordered.filter((r) => r.name.toLowerCase().includes(text))
    : ordered.filter((r) => {
        for (let p = r.parent; p; p = rows.find((x) => x.path === p)?.parent ?? null) if (closed.has(p)) return false
        return true
      })
  const flat = byName || !!text
  return (
    <div className="prof-table prof-cpu">
      <div className="prof-row prof-head">
        <span className="prof-name">{byName ? 'Sample, wherever it ran' : 'Sample'}</span>
        <span className="prof-num">Mean</span>
        <span className="prof-num least" title="The quickest frame: other programs only ever add time, so this is the work’s own">
          Least
        </span>
        <span className="prof-num">Slowest</span>
        <span className="prof-num">Self</span>
        <span className="prof-num">Calls</span>
      </div>
      {visible.map((r) => (
        <div key={r.path} className={`prof-row${isWait(r.name) ? ' wait' : ''}`} title={`${r.path}\nIn ${r.frames} of the frames. Double-click to open where it’s sampled.`} onDoubleClick={() => void revealSample(r.name)}>
          <span className="prof-name" style={{ paddingLeft: 6 + (flat ? 0 : r.depth * 14) }}>
            <span
              className={`tree-chev${r.hasChildren && !closed.has(r.path) ? ' open' : ''}`}
              onClick={() =>
                setClosed((c) => {
                  const next = new Set(c)
                  if (!next.delete(r.path)) next.add(r.path)
                  return next
                })
              }
            >
              {r.hasChildren && !flat && <Icon name="chevron" size={10} strokeWidth={2.4} />}
            </span>
            {text && !byName ? r.path : r.name}
          </span>
          {statCells(r)}
          <span className="prof-num">{ms(r.self)}</span>
          <span className="prof-num">{r.calls < 10 ? r.calls.toFixed(r.calls % 1 ? 1 : 0) : Math.round(r.calls)}</span>
        </div>
      ))}
      {!visible.length && <div className="dbg-empty">{text ? `No sample has “${filter}” in its name.` : 'No samples yet.'}</div>}
    </div>
  )
}

function GpuTable({ frames }: { frames: ProfileFrame[] }) {
  const summary = useMemo(() => summarize(frames), [frames])
  const runs = new Map<string, number>()
  for (const p of summary.passes) runs.set(p.name, Math.max(runs.get(p.name) ?? 0, p.run))
  const mean = summary.passes.reduce((sum, p) => sum + p.mean, 0)
  return (
    <div className="prof-table prof-gpu">
      <div className="prof-row prof-head">
        <span className="prof-name">GPU pass</span>
        <span className="prof-num">Mean</span>
        <span className="prof-num least">Least</span>
        <span className="prof-num">Slowest</span>
      </div>
      {summary.passes.map((p) => (
        <div key={`${p.name}#${p.run}`} className="prof-row">
          <span className="prof-name">{(runs.get(p.name) ?? 1) > 1 ? `${p.name} ${p.run}` : p.name}</span>
          {statCells(p)}
        </div>
      ))}
      {summary.passes.length > 0 && (
        <>
          <div className="prof-row prof-total">
            <span className="prof-name">Passes added</span>
            <span className="prof-num">{ms(mean)}</span>
            <span className="prof-num least">{ms(summary.passesLeast)}</span>
            <span className="prof-num" />
          </div>
          <div className="prof-row prof-total">
            <span className="prof-name">Frame on the GPU</span>
            {statCells(summary.gpu)}
          </div>
        </>
      )}
      {!summary.passes.length && <div className="dbg-empty">No GPU passes in these frames.</div>}
    </div>
  )
}

function sourceLabel(source: string | null, reading: string | null, file: { label: string } | null) {
  if (source === 'file') return file?.label ?? 'Saved profile'
  if (source) return source === 'Game' ? 'Game' : 'Editor'
  return reading ? `Live: ${reading === 'Game' ? 'game' : 'editor'}` : 'Live'
}

export function ProfilerView() {
  const s = useProfiler()
  const project = useVoxear((v) => v.project)
  const game = useVoxear((v) => v.game)
  const editor = useVoxear((v) => v.editor)
  const windowed = useMemo(() => (s.picked !== null ? s.frames.filter((f) => f.frame === s.picked) : windowOf(s.frames, s.window)), [s.frames, s.window, s.picked])
  const summary = useMemo(() => summarize(windowed), [windowed])
  const live = s.source !== 'file'

  const openSourceMenu = async (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect()
    const saved = await savedProfiles()
    const mark = (on: boolean, label: string) => (on ? `● ${label}` : label)
    const items: MenuItem[] = [
      { type: 'header', label: 'Live' },
      { label: mark(s.source === null, 'Whichever runs'), hint: 'The game, else the editor', onSelect: () => pickSource(null) },
      { label: mark(s.source === 'Game', 'Game'), hint: game ? `process ${game.pid}` : 'not running', onSelect: () => pickSource('Game') },
      { label: mark(s.source === 'Editor', 'Editor'), hint: editor ? `process ${editor.pid}` : 'not open', onSelect: () => pickSource('Editor') }
    ]
    if (saved.length) items.push({ type: 'divider' }, { type: 'header', label: 'Saved in .voxear/Profiles' }, ...saved.slice(0, 20).map((p) => ({ label: mark(s.file?.path === p.path, p.name), onSelect: () => void openProfile(p.path) })))
    useStore.getState().openMenu(r.left, r.bottom + 4, items)
  }

  const timedWindow = s.frames.some((f) => f.timed)
  const windows = timedWindow ? [{ id: 'timed' as FrameWindow, label: 'Timed' }, ...WINDOWS] : WINDOWS
  const cpu = summary.cpu
  return (
    <div className="prof-view">
      <div className="term-tabs">
        <button className="btn prof-source" onClick={(e) => void openSourceMenu(e)} title="Where the frames come from">
          <span className={`term-dot${live && s.reading ? ' live' : ''}`} />
          {sourceLabel(s.source, s.reading, s.file)}
          <Icon name="chevronDown" size={10} strokeWidth={2} />
        </button>
        {live && (
          <button className="icon-btn" title={s.recording ? 'Pause: stop taking frames' : 'Record: take frames again'} onClick={() => useProfiler.setState({ recording: !s.recording })}>
            <Icon name={s.recording ? 'pause' : 'play'} size={12} />
          </button>
        )}
        <button className="icon-btn" title="Clear the frames" onClick={clearFrames} disabled={!s.frames.length}>
          <Icon name="trash" size={12} />
        </button>
        <button className="icon-btn" title="Save these frames in .voxear/Profiles" onClick={() => void saveProfile()} disabled={!s.frames.length}>
          <Icon name="download" size={12} />
        </button>
        <span className="dbg-sep" />
        <div className="seg prof-seg">
          {windows.map((w) => (
            <button key={String(w.id)} className={s.window === w.id && s.picked === null ? 'on' : ''} onClick={() => useProfiler.setState({ window: w.id, picked: null })}>
              {w.label}
            </button>
          ))}
        </div>
        <div className="seg prof-seg">
          <button className={s.view === 'tree' ? 'on' : ''} onClick={() => useProfiler.setState({ view: 'tree' })} title="Each sample under the one it ran in">
            Tree
          </button>
          <button className={s.view === 'name' ? 'on' : ''} onClick={() => useProfiler.setState({ view: 'name' })} title="Each name’s time added up, wherever it ran">
            By name
          </button>
        </div>
        <input className="prof-filter" placeholder="Find a sample" value={s.filter} spellCheck={false} onChange={(e) => useProfiler.setState({ filter: e.target.value })} />
        <div className="term-tabs-spacer" />
        <span className="tests-summary">
          {s.busy ??
            s.status ??
            (summary.frames
              ? `${s.picked !== null ? `Frame ${s.picked}` : `${summary.frames} frames`} · CPU ${ms(cpu.mean)} ms (least ${ms(cpu.least)}) · GPU ${ms(summary.gpu.mean)} ms (least ${ms(summary.gpu.least)})`
              : '')}
        </span>
        <button className="btn" title="Render the project offscreen with the CPU and GPU timed, and show the profile" onClick={() => void profileRender()} disabled={!project}>
          Profile a render
        </button>
        <button className="btn" title="Capture a frame in RenderDoc: the game’s, when it runs with RenderDoc, or a render’s" onClick={() => void captureGpuFrame()} disabled={!project || !!s.busy}>
          <Icon name="eye" size={12} /> GPU capture
        </button>
      </div>
      {s.frames.length > 0 ? (
        <div className="prof-main">
          <FrameChart frames={s.frames} picked={s.picked} onPick={(picked) => useProfiler.setState({ picked })} />
          <div className="prof-tables">
            <CpuTable rows={s.view === 'name' ? summary.byName : summary.tree} byName={s.view === 'name'} filter={s.filter} />
            <GpuTable frames={windowed} />
          </div>
        </div>
      ) : (
        <div className="panel-empty">{s.status ?? 'Waiting for frames…'}</div>
      )}
    </div>
  )
}
