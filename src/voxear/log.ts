import { create } from 'zustand'
import { usePanel } from '../store/panel'
import { call, isFailure, liveSource, useVoxear, type LinkName } from './voxear'

/**
 * The Engine log view's lines: the log of the game or editor running on the
 * project, as its Console keeps it (`console.read` on its link), read from
 * where the last read stopped while the view shows.
 */

export interface LogLine {
  number: number
  level: 'error' | 'warn' | 'info' | 'debug' | 'trace'
  message: string
  from?: string
  seconds: number
  frame: number
  file?: string
  line?: number
  stack?: string
  asset?: string
}

const POLL_MS = 500
const KEPT = 5000

interface LogState {
  /** Where lines come from; null for whichever runs. */
  source: LinkName | null
  reading: LinkName | null
  lines: LogLine[]
  next: number | null
  level: 'all' | 'warning' | 'error'
  filter: string
  status: string | null
}

export const useEngineLog = create<LogState>(() => ({ source: null, reading: null, lines: [], next: null, level: 'all', filter: '', status: null }))

export function pickLogSource(source: LinkName | null) {
  useEngineLog.setState({ source, reading: null, lines: [], next: null, status: null })
}

export const clearLog = () => useEngineLog.setState({ lines: [] })

/** The engine logs `warn`; the filter's names are the Console's. */
export function shownLines(lines: LogLine[], level: LogState['level'], filter: string): LogLine[] {
  const text = filter.trim().toLowerCase()
  return lines.filter((l) => {
    if (level === 'error' && l.level !== 'error') return false
    if (level === 'warning' && l.level !== 'error' && l.level !== 'warn') return false
    return !text || l.message.toLowerCase().includes(text) || !!l.file?.toLowerCase().includes(text)
  })
}

async function poll() {
  const s = useEngineLog.getState()
  const { open, view } = usePanel.getState()
  if (!open || view !== 'enginelog') return
  const from = s.source ?? liveSource()
  if (!from) {
    if (!s.status) useEngineLog.setState({ status: 'Nothing is running on this project. Its log shows here once a game or the editor runs.' })
    return
  }
  const after = s.reading === from ? s.next : null
  try {
    const read = await call<{ lines: LogLine[]; next: number }>(from, 'console.read', after === null ? { limit: 1000 } : { after, limit: 1000 })
    const now = useEngineLog.getState()
    if (now.source !== s.source) return
    const lines = now.reading === from ? [...now.lines, ...read.lines].slice(-KEPT) : read.lines
    useEngineLog.setState({ reading: from, lines, next: read.next, status: null })
  } catch (e) {
    const missing = isFailure(e) && (e.kind === 'absent' || e.kind === 'gone')
    // Lines already read stay, to look back at after a game closes.
    useEngineLog.setState({ status: missing ? `The ${from === 'Game' ? 'game' : 'editor'} has closed.` : `Couldn’t read the log: ${isFailure(e) ? e.message : String(e)}` })
  }
}

let installed = false

export function installEngineLog() {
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
  useVoxear.subscribe((s, prev) => {
    if (s.project?.root !== prev.project?.root) pickLogSource(null)
  })
}
