import { useEffect, useMemo, useRef, useState } from 'react'
import { useStore, type MenuItem } from '../store/store'
import { isAbsolute, joinPath } from '../lib/paths'
import { revealLine } from '../editor/views'
import { clearLog, pickLogSource, shownLines, useEngineLog, type LogLine } from '../voxear/log'
import { useVoxear } from '../voxear/voxear'
import { Icon } from './Icon'

/**
 * The Engine log view: the log of the Voxear game or editor running on the
 * project, as its Console shows it, with warnings and errors in their colours.
 * A line from a script opens at its file and line; one with a stack shows it
 * when clicked.
 */

async function openAt(line: LogLine) {
  const root = useVoxear.getState().project?.root ?? useStore.getState().root
  if (!line.file || !root) return
  const path = isAbsolute(line.file) ? line.file : joinPath(root, line.file)
  if (await useStore.getState().openFile(path)) revealLine(path, line.line ?? 1)
}

function Line({ line }: { line: LogLine }) {
  const [open, setOpen] = useState(false)
  return (
    <div className={`elog-line ${line.level}`} onClick={() => line.stack && setOpen(!open)}>
      <span className="elog-frame" title={`${line.seconds.toFixed(2)} s`}>
        {line.frame}
      </span>
      <span className="elog-message">
        {line.message}
        {line.file && (
          <a
            className="elog-at"
            onClick={(e) => {
              e.stopPropagation()
              void openAt(line)
            }}
          >
            {line.file.split(/[\\/]/).pop()}:{line.line}
          </a>
        )}
        {open && line.stack && <pre className="elog-stack">{line.stack}</pre>}
      </span>
    </div>
  )
}

export function EngineLogView() {
  const { lines, level, filter, status, source, reading } = useEngineLog()
  const game = useVoxear((v) => v.game)
  const editor = useVoxear((v) => v.editor)
  const shown = useMemo(() => shownLines(lines, level, filter), [lines, level, filter])
  const end = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const [follow, setFollow] = useState(true)

  // Braces matter: newer browsers return a promise from scrollIntoView, which React would take for a cleanup.
  useEffect(() => {
    if (follow) end.current?.scrollIntoView({ block: 'end' })
  }, [shown.length, follow])

  const openSourceMenu = (e: React.MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect()
    const mark = (on: boolean, label: string) => (on ? `● ${label}` : label)
    const items: MenuItem[] = [
      { label: mark(source === null, 'Whichever runs'), hint: 'The game, else the editor', onSelect: () => pickLogSource(null) },
      { label: mark(source === 'Game', 'Game'), hint: game ? `process ${game.pid}` : 'not running', onSelect: () => pickLogSource('Game') },
      { label: mark(source === 'Editor', 'Editor'), hint: editor ? `process ${editor.pid}` : 'not open', onSelect: () => pickLogSource('Editor') }
    ]
    useStore.getState().openMenu(r.left, r.bottom + 4, items)
  }

  const errors = lines.filter((l) => l.level === 'error').length
  const warnings = lines.filter((l) => l.level === 'warn').length
  return (
    <div className="elog-view">
      <div className="term-tabs">
        <button className="btn prof-source" onClick={openSourceMenu} title="Whose log this is">
          <span className={`term-dot${reading && !status ? ' live' : ''}`} />
          {source ?? (reading ? `Live: ${reading === 'Game' ? 'game' : 'editor'}` : 'Live')}
          <Icon name="chevronDown" size={10} strokeWidth={2} />
        </button>
        <div className="seg prof-seg">
          {(['all', 'warning', 'error'] as const).map((l) => (
            <button key={l} className={level === l ? 'on' : ''} onClick={() => useEngineLog.setState({ level: l })}>
              {l === 'all' ? 'All' : l === 'warning' ? `Warnings${warnings ? ` ${warnings}` : ''}` : `Errors${errors ? ` ${errors}` : ''}`}
            </button>
          ))}
        </div>
        <input className="prof-filter" placeholder="Find in the log" value={filter} spellCheck={false} onChange={(e) => useEngineLog.setState({ filter: e.target.value })} />
        <button className="icon-btn" title="Clear what shows" onClick={clearLog} disabled={!lines.length}>
          <Icon name="trash" size={12} />
        </button>
        <div className="term-tabs-spacer" />
        <span className="tests-summary">{status ?? `${shown.length} of ${lines.length} lines`}</span>
      </div>
      <div
        className="elog-body"
        ref={body}
        onScroll={() => {
          const el = body.current
          if (el) setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 24)
        }}
      >
        {shown.length === 0 && <div className="panel-empty">{status ?? (lines.length ? 'No line matches.' : 'Nothing logged yet.')}</div>}
        {shown.map((l) => (
          <Line key={l.number} line={l} />
        ))}
        <div ref={end} />
      </div>
    </div>
  )
}
