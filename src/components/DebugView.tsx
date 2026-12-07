import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { shortcutLabel } from '../keymap/keymap'
import { baseName } from '../lib/paths'
import { useStore, type MenuItem } from '../store/store'
import { selectedConfig } from '../run/store'
import { adapterFor } from '../debug/adapters'
import { chooseFilters, chosenFilters, useExceptionFilters } from '../debug/exceptions'
import { addWatch, clearWatches, editWatch, removeWatch, useWatches } from '../debug/watches'
import {
  addToWatches,
  evaluate,
  exceptionFiltersChanged,
  loadChildren,
  pause,
  restartDebugging,
  resume,
  selectFrame,
  stepInto,
  stepOut,
  stepOver,
  stopDebugging,
  useDebug,
  type ExceptionDetails,
  type Variable
} from '../debug/session'
import { Icon, type IconName } from './Icon'

/**
 * The Debug view in the bottom panel: stepping buttons, the call stack,
 * watches and variables (expand to look inside), and a console for output
 * and expressions.
 */

/** How to evaluate a member on its own when the adapter doesn't say: `player.team`, `items[0]`. */
const memberPath = (parent: string | undefined, name: string) => (!parent ? name : name.startsWith('[') ? `${parent}${name}` : `${parent}.${name}`)

interface WatchActions {
  index: number
  edit(): void
}

function VariableRow({ v, depth, parent, watch, error, bare }: { v: Variable; depth: number; parent?: string; watch?: WatchActions; error?: boolean; bare?: boolean }) {
  const expandable = v.variablesReference > 0
  const children = useDebug((s) => (expandable ? s.children[v.variablesReference] : undefined))
  const [open, setOpen] = useState(false)
  const expression = watch ? v.name : (v.evaluateName ?? memberPath(parent, v.name))

  // Members are fetched again at each stop, as references only last until the program runs on.
  useEffect(() => {
    if (open && expandable && !children) void loadChildren(v.variablesReference)
  }, [open, expandable, v.variablesReference, children])

  const openMenu = (e: React.MouseEvent) => {
    const items: MenuItem[] = watch
      ? [
          { label: 'Edit watch', onSelect: watch.edit },
          { label: 'Remove watch', onSelect: () => removeWatch(watch.index) },
          { type: 'divider' },
          { label: 'Remove all watches', onSelect: clearWatches }
        ]
      : [{ label: 'Add to watches', hint: expression.length > 32 ? `${expression.slice(0, 31)}…` : expression, onSelect: () => addToWatches(expression) }]
    useStore.getState().openMenu(e.clientX, e.clientY, items)
  }

  return (
    <>
      <div
        className="dbg-var"
        style={{ paddingLeft: 8 + depth * 14 }}
        onClick={() => expandable && setOpen(!open)}
        onDoubleClick={watch?.edit}
        onContextMenu={openMenu}
        title={v.type ? `${v.name}: ${v.type}` : v.name}
      >
        <span className={`tree-chev${open ? ' open' : ''}`}>{expandable && <Icon name="chevron" size={10} strokeWidth={2.4} />}</span>
        <span className="dbg-var-name">{v.name}</span>
        {!bare && (
          <>
            <span className="dbg-var-eq">=</span>
            <span className={`dbg-var-value${error ? ' error' : ''}`}>{v.value}</span>
            {v.type && <span className="dbg-var-type">{v.type}</span>}
          </>
        )}
        {watch && (
          <button
            className="icon-btn dbg-watch-remove"
            title="Remove watch"
            onClick={(e) => {
              e.stopPropagation()
              removeWatch(watch.index)
            }}
          >
            <Icon name="close" size={10} strokeWidth={2} />
          </button>
        )}
      </div>
      {open && children?.map((c, i) => <VariableRow key={`${c.name}:${i}`} v={c} depth={depth + 1} parent={expression} />)}
    </>
  )
}

/** Edits a watch in place: Enter or leaving keeps the change, Escape doesn't, and an empty one is removed. */
function WatchEditor({ initial, onDone }: { initial: string; onDone: (text: string | null) => void }) {
  const [text, setText] = useState(initial)
  const done = useRef(false)
  const finish = (value: string | null) => {
    if (done.current) return
    done.current = true
    onDone(value)
  }
  return (
    <input
      className="dbg-watch-input"
      aria-label="Watch expression"
      autoFocus
      value={text}
      spellCheck={false}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') finish(text)
        else if (e.key === 'Escape') finish(null)
      }}
      onBlur={() => finish(text)}
    />
  )
}

function WatchRow({ index, expression, paused }: { index: number; expression: string; paused: boolean }) {
  const value = useDebug((s) => s.watchValues[expression])
  const [editing, setEditing] = useState(false)
  if (editing) {
    return (
      <WatchEditor
        initial={expression}
        onDone={(text) => {
          setEditing(false)
          if (text !== null) editWatch(index, text)
        }}
      />
    )
  }
  const watch = { index, edit: () => setEditing(true) }
  if (!paused || !value) return <VariableRow v={{ name: expression, value: '', variablesReference: 0 }} depth={0} watch={watch} bare />
  if ('error' in value) return <VariableRow v={{ name: expression, value: value.error, variablesReference: 0 }} depth={0} watch={watch} error />
  return <VariableRow v={{ name: expression, ...value }} depth={0} watch={watch} />
}

function Watches({ paused }: { paused: boolean }) {
  const expressions = useWatches((s) => s.expressions)
  const [text, setText] = useState('')
  return (
    <div className="dbg-section">
      <div className="dbg-head">Watches</div>
      {expressions.map((e, i) => (
        <WatchRow key={e} index={i} expression={e} paused={paused} />
      ))}
      <input
        className="dbg-watch-input"
        aria-label="Add a watch"
        placeholder="Add a watch (Enter)"
        value={text}
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && text.trim()) {
            addWatch(text)
            setText('')
          } else if (e.key === 'Escape') {
            setText('')
          }
        }}
      />
    </div>
  )
}

function Scope({ name, reference, startOpen }: { name: string; reference: number; startOpen: boolean }) {
  const children = useDebug((s) => s.children[reference])
  const [open, setOpen] = useState(startOpen)
  useEffect(() => {
    if (open && !children) void loadChildren(reference)
  }, [open, reference, children])
  return (
    <div>
      <div className="dbg-scope" onClick={() => setOpen(!open)}>
        <span className={`tree-chev${open ? ' open' : ''}`}>
          <Icon name="chevron" size={10} strokeWidth={2.4} />
        </span>
        {name}
      </div>
      {open && (children ? children.map((v, i) => <VariableRow key={`${v.name}:${i}`} v={v} depth={1} />) : <div className="dbg-empty">Loading…</div>)}
    </div>
  )
}

function Console() {
  const lines = useDebug((s) => s.console)
  const paused = useDebug((s) => s.state === 'paused')
  const [input, setInput] = useState('')
  const [history, setHistory] = useState<string[]>([])
  const [back, setBack] = useState(-1)
  const end = useRef<HTMLDivElement>(null)

  // Braces matter: newer browsers return a promise from scrollIntoView, which React would take for a cleanup.
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' })
  }, [lines.length])

  return (
    <div className="dbg-console">
      <div className="dbg-console-lines">
        {lines.map((l, i) => (
          <div key={i} className={`dbg-line ${l.kind}`}>
            {l.kind === 'input' ? `› ${l.text}` : l.text}
          </div>
        ))}
        <div ref={end} />
      </div>
      <input
        className="dbg-console-input"
        placeholder={paused ? 'Evaluate an expression (Enter)' : 'Expressions can be evaluated while paused'}
        value={input}
        spellCheck={false}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && input.trim()) {
            void evaluate(input.trim())
            setHistory((h) => [input.trim(), ...h.filter((x) => x !== input.trim())].slice(0, 50))
            setInput('')
            setBack(-1)
          } else if (e.key === 'ArrowUp' && history.length) {
            const i = Math.min(history.length - 1, back + 1)
            setBack(i)
            setInput(history[i])
            e.preventDefault()
          } else if (e.key === 'ArrowDown') {
            const i = back - 1
            setBack(Math.max(-1, i))
            setInput(i >= 0 ? history[i] : '')
            e.preventDefault()
          }
        }}
      />
    </div>
  )
}

const BREAK_MODES: Record<string, string> = { always: 'thrown', unhandled: 'not caught', userUnhandled: 'not caught by your code' }

function ExceptionBanner({ exception }: { exception: ExceptionDetails }) {
  const mode = exception.mode ? BREAK_MODES[exception.mode] : undefined
  return (
    <div className="dbg-exception" role="alert">
      <span className="dbg-exception-type" title={exception.fullType}>
        {exception.type}
      </span>
      {exception.message && <span className="dbg-exception-message">{exception.message}</span>}
      {mode && <span className="dbg-exception-mode">{mode}</span>}
    </div>
  )
}

/** Which exceptions stop the program, for the adapter being used, or the one the selected configuration would use. */
function ExceptionsPopover({ anchor, onClose }: { anchor: DOMRect; onClose: () => void }) {
  const config = useDebug((s) => s.config)
  const live = useDebug((s) => s.exceptionFilters)
  const byType = useExceptionFilters((s) => s.byType)
  const box = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: anchor.left, top: anchor.bottom + 4 })
  const type = config?.debug?.type ?? selectedConfig()?.debug?.type
  const adapter = type ? adapterFor(type) : undefined
  const offered = live ?? (type ? byType[type]?.offered : undefined)
  const chosen = type && offered ? chosenFilters(type, offered) : []

  // Keep it inside the window, above the button if there's no room below.
  useLayoutEffect(() => {
    const { width, height } = box.current?.getBoundingClientRect() ?? { width: 0, height: 0 }
    const below = anchor.bottom + 4 + height + 8 <= window.innerHeight
    setPos({ left: Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8)), top: below ? anchor.bottom + 4 : Math.max(8, anchor.top - height - 4) })
  }, [anchor])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const toggle = (filter: string, on: boolean) => {
    if (!type) return
    chooseFilters(type, on ? [...chosen, filter] : chosen.filter((c) => c !== filter))
    exceptionFiltersChanged()
  }

  return (
    <>
      <div className="dbg-pop-backdrop" onMouseDown={onClose} />
      <div ref={box} className="dbg-pop" style={pos} role="dialog" aria-label="Exceptions to stop on">
        <div className="dbg-pop-head">Stop on</div>
        {!adapter ? (
          <div className="dbg-pop-note">Pick something to debug first.</div>
        ) : !offered ? (
          <div className="dbg-pop-note">Start debugging once to see which exceptions {adapter.label} can stop on.</div>
        ) : offered.length === 0 ? (
          <div className="dbg-pop-note">{adapter.label} can’t choose which exceptions to stop on.</div>
        ) : (
          <>
            {offered.map((f) => (
              <label key={f.filter} className="dbg-pop-check">
                <input type="checkbox" checked={chosen.includes(f.filter)} onChange={(e) => toggle(f.filter, e.target.checked)} />
                <span>
                  {adapter.exceptionLabels?.[f.filter] ?? f.label}
                  {f.description && <span className="dbg-pop-hint">{f.description}</span>}
                </span>
              </label>
            ))}
            <div className="dbg-pop-note">Remembered for {adapter.languages}.</div>
          </>
        )}
      </div>
    </>
  )
}

function ExceptionsButton() {
  const [anchor, setAnchor] = useState<DOMRect | null>(null)
  return (
    <>
      <button className="btn dbg-exc-btn" title="Choose which exceptions stop the program" onClick={(e) => setAnchor(e.currentTarget.getBoundingClientRect())}>
        Exceptions
        <Icon name="chevronDown" size={10} strokeWidth={2} />
      </button>
      {anchor && <ExceptionsPopover anchor={anchor} onClose={() => setAnchor(null)} />}
    </>
  )
}

function ToolButton({ icon, title, action, disabled, onClick }: { icon: IconName; title: string; action: string; disabled?: boolean; onClick: () => void }) {
  const key = shortcutLabel(action)
  return (
    <button className="icon-btn" title={key ? `${title} (${key})` : title} disabled={disabled} onClick={onClick}>
      <Icon name={icon} size={13} />
    </button>
  )
}

export function DebugView() {
  const state = useDebug((s) => s.state)
  const config = useDebug((s) => s.config)
  const frames = useDebug((s) => s.frames)
  const frameId = useDebug((s) => s.frameId)
  const scopes = useDebug((s) => s.scopes)
  const reason = useDebug((s) => s.stopReason)
  const exception = useDebug((s) => s.exception)
  const paused = state === 'paused'
  const live = state !== 'idle'

  return (
    <div className="dbg-view">
      <div className="term-tabs">
        {paused ? (
          <ToolButton icon="resume" title="Resume" action="debug.resume" onClick={resume} />
        ) : (
          <ToolButton icon="pause" title="Pause" action="debug.pause" disabled={state !== 'running'} onClick={pause} />
        )}
        <ToolButton icon="stepOver" title="Step over" action="debug.stepOver" disabled={!paused} onClick={stepOver} />
        <ToolButton icon="stepInto" title="Step into" action="debug.stepInto" disabled={!paused} onClick={stepInto} />
        <ToolButton icon="stepOut" title="Step out" action="debug.stepOut" disabled={!paused} onClick={stepOut} />
        <span className="dbg-sep" />
        <ToolButton icon="refresh" title="Restart" action="debug.restart" disabled={!live} onClick={() => void restartDebugging()} />
        <button className="icon-btn dbg-stop" title={`Stop (${shortcutLabel('run.stop')})`} disabled={!live} onClick={() => void stopDebugging()}>
          <Icon name="stop" size={11} />
        </button>
        <span className="dbg-sep" />
        <ExceptionsButton />
        <div className="term-tabs-spacer" />
        <span className="tests-summary">
          {state === 'idle'
            ? config
              ? `Last run: ${config.name}`
              : 'Not debugging'
            : state === 'starting'
              ? `Starting ${config?.name}…`
              : paused
                ? `Paused${reason ? ` (${reason})` : ''}`
                : `Running ${config?.name}`}
        </span>
      </div>
      {paused && exception && <ExceptionBanner exception={exception} />}
      <div className="dbg-main">
        <div className="dbg-frames">
          <div className="dbg-head">Call stack</div>
          {frames.length === 0 && <div className="dbg-empty">{paused ? 'No frames' : live ? 'Running…' : 'Set a breakpoint and press Debug.'}</div>}
          {frames.map((f) => (
            <div key={f.id} className={`dbg-frame${f.id === frameId ? ' on' : ''}${f.path ? '' : ' external'}`} onClick={() => void selectFrame(f)} title={f.path}>
              <span className="dbg-frame-name">{f.name}</span>
              {f.path && (
                <span className="dbg-frame-loc">
                  {baseName(f.path)}:{f.line}
                </span>
              )}
            </div>
          ))}
        </div>
        <div className="dbg-vars">
          <Watches paused={paused} />
          <div className="dbg-section">
            <div className="dbg-head">Variables</div>
            {!paused && <div className="dbg-empty">Variables show when the program is paused.</div>}
            {paused && scopes.map((s, i) => <Scope key={`${frameId}:${s.variablesReference}`} name={s.name} reference={s.variablesReference} startOpen={i === 0 && !s.expensive} />)}
          </div>
        </div>
        <Console />
      </div>
    </div>
  )
}
