import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { baseName } from '../lib/paths'
import {
  breakpointsIn,
  describeBreakpoint,
  isLogpoint,
  saveBreakpoint,
  useBreakpointEditor,
  type Breakpoint,
  type BreakpointEditing,
  type HitMode
} from '../debug/breakpoints'
import { emulatedBy } from '../debug/session'

/**
 * The breakpoint popup, as in Rider: opened by Alt-click or right-click in the
 * gutter. A condition, a hit count and a log message; with a message and
 * "Stop as well" unticked it's a logpoint. Enter or clicking away keeps the
 * changes, Escape drops them.
 */

const HIT_MODES: { mode: HitMode; label: string; title: string }[] = [
  { mode: 'equal', label: 'On hit', title: 'Stop on that hit only' },
  { mode: 'atLeast', label: 'From hit', title: 'Stop on that hit and every one after it' },
  { mode: 'every', label: 'Every', title: 'Stop on every so many hits' }
]

export function BreakpointEditor() {
  const editing = useBreakpointEditor((s) => s.editing)
  return editing ? <Popup key={`${editing.path}:${editing.line}`} editing={editing} /> : null
}

function Popup({ editing }: { editing: BreakpointEditing }) {
  const { path, line } = editing
  const [existing] = useState(() => breakpointsIn(path).find((p) => p.line === line))
  const [enabled, setEnabled] = useState(!existing?.disabled)
  const [condition, setCondition] = useState(existing?.condition ?? '')
  const [mode, setMode] = useState<HitMode>(existing?.hitCount?.mode ?? 'equal')
  const [count, setCount] = useState(existing?.hitCount ? String(existing.hitCount.count) : '')
  const [log, setLog] = useState(existing?.logMessage ?? '')
  const [suspend, setSuspend] = useState(!!existing?.suspend)
  const box = useRef<HTMLDivElement>(null)
  const conditionField = useRef<HTMLInputElement>(null)
  const logField = useRef<HTMLInputElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  const countValid = /^\s*([1-9]\d*)?\s*$/.test(count)
  const draft: Omit<Breakpoint, 'line'> = {
    ...(condition.trim() ? { condition: condition.trim() } : {}),
    ...(countValid && count.trim() ? { hitCount: { mode, count: Number(count) } } : {}),
    ...(log.trim() ? { logMessage: log.trim(), ...(suspend ? { suspend: true } : {}) } : {}),
    ...(enabled ? {} : { disabled: true })
  }
  const logpoint = isLogpoint({ line, ...draft })
  const emulated = enabled ? emulatedBy({ line, ...draft }) : null

  // Measure, then keep it inside the window, above the line if there's no room below.
  useLayoutEffect(() => {
    const rect = box.current?.getBoundingClientRect()
    if (!rect) return
    const below = editing.y + rect.height + 8 <= window.innerHeight
    setPos({
      left: Math.max(8, Math.min(editing.x, window.innerWidth - rect.width - 8)),
      top: below ? editing.y : Math.max(8, editing.y - rect.height - 24)
    })
  }, [editing])

  useEffect(() => {
    const field = editing.focus === 'log' ? logField.current : conditionField.current
    requestAnimationFrame(() => field?.focus())
  }, [editing])

  const finish = (bp: Omit<Breakpoint, 'line'> | null | 'keep') => {
    useBreakpointEditor.setState({ editing: null })
    if (bp !== 'keep') saveBreakpoint(path, line, bp)
    editing.view.focus()
  }

  return (
    <>
      <div className="bpe-backdrop" onMouseDown={() => finish(countValid ? draft : 'keep')} />
      <div
        ref={box}
        className="bpe"
        role="dialog"
        aria-label={`Breakpoint at line ${line}`}
        style={pos ?? { left: editing.x, top: editing.y, visibility: 'hidden' }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            finish('keep')
          } else if (e.key === 'Enter' && e.target instanceof HTMLInputElement && e.target.type === 'text' && countValid) {
            e.preventDefault()
            finish(draft)
          }
        }}
      >
        <div className="bpe-head">
          <span className={`cm-bp${logpoint ? ' log' : ''}${draft.condition || draft.hitCount ? ' conditional' : ''}${enabled ? '' : ' disabled'}`} />
          <span className="bpe-title">
            {baseName(path)}:{line}
          </span>
          <label className="bpe-check bpe-enabled">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            Enabled
          </label>
        </div>
        <div className="bpe-grid">
          <label htmlFor="bpe-condition">Condition</label>
          <input
            id="bpe-condition"
            ref={conditionField}
            className="field bpe-field"
            type="text"
            placeholder="e.g. health < 10"
            spellCheck={false}
            value={condition}
            onChange={(e) => setCondition(e.target.value)}
          />
          <label htmlFor="bpe-count">Hit count</label>
          <div className="bpe-hit">
            <div className="seg">
              {HIT_MODES.map((m) => (
                <button key={m.mode} className={mode === m.mode ? 'on' : ''} title={m.title} aria-pressed={mode === m.mode} onClick={() => setMode(m.mode)}>
                  {m.label}
                </button>
              ))}
            </div>
            <input
              id="bpe-count"
              className={`field bpe-count${countValid ? '' : ' invalid'}`}
              type="text"
              inputMode="numeric"
              placeholder="Any"
              value={count}
              onChange={(e) => setCount(e.target.value)}
            />
          </div>
          <label htmlFor="bpe-log">Log message</label>
          <input
            id="bpe-log"
            ref={logField}
            className="field bpe-field"
            type="text"
            placeholder="e.g. Health is {health}"
            spellCheck={false}
            value={log}
            onChange={(e) => setLog(e.target.value)}
          />
          <span />
          <label className={`bpe-check${log.trim() ? '' : ' off'}`}>
            <input type="checkbox" checked={suspend} disabled={!log.trim()} onChange={(e) => setSuspend(e.target.checked)} />
            Stop as well
          </label>
        </div>
        <div className="bpe-summary">
          {countValid ? describeBreakpoint(draft) : 'The hit count needs to be a whole number from 1.'}
          {emulated && countValid && <div className="bpe-note">{emulated} can’t do all of this itself, so Whisk pauses the program for a moment at each hit to do it.</div>}
        </div>
        <div className="bpe-foot">
          {existing ? (
            <button className="btn" onClick={() => finish(null)}>
              Remove
            </button>
          ) : (
            <button className="btn" onClick={() => finish('keep')}>
              Cancel
            </button>
          )}
          <div className="term-tabs-spacer" />
          <button className="btn btn-primary" disabled={!countValid} onClick={() => finish(draft)}>
            {existing ? 'Save' : logpoint ? 'Add logpoint' : 'Add breakpoint'}
          </button>
        </div>
      </div>
    </>
  )
}
