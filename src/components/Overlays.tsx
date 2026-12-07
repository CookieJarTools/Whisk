import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useStore, type MenuItem } from '../store/store'

// Whether the last thing the user did was press a key: a menu that opens from one (Alt+Enter, or Enter on an item
// that opens another menu) starts on its first item, as Rider's do; one opened by a click starts on none.
let byKeyboard = false
if (typeof window !== 'undefined') {
  window.addEventListener('keydown', () => (byKeyboard = true), true)
  window.addEventListener('pointerdown', () => (byKeyboard = false), true)
}

const usable = (item: MenuItem) => !item.type && !!item.onSelect

/** The usable item `step` places from `from`, wrapping round; -1 when there is none. */
function stepTo(items: MenuItem[], from: number, step: number): number {
  for (let n = 1; n <= items.length; n++) {
    const i = (((from + step * n) % items.length) + items.length) % items.length
    if (usable(items[i])) return i
  }
  return -1
}

export function ContextMenu() {
  const menu = useStore((s) => s.menu)
  const close = useStore((s) => s.closeMenu)
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const [active, setActiveState] = useState(-1)
  const activeRef = useRef(-1)
  const setActive = (i: number) => {
    activeRef.current = i
    setActiveState(i)
  }

  // Measure the menu, then keep it inside the window.
  useLayoutEffect(() => {
    if (!menu || !ref.current) return setPos(null)
    const { width, height } = ref.current.getBoundingClientRect()
    setPos({
      left: Math.max(8, Math.min(menu.x, window.innerWidth - width - 8)),
      top: Math.max(8, Math.min(menu.y, window.innerHeight - height - 8))
    })
    setActive(byKeyboard ? stepTo(menu.items, -1, 1) : -1)
  }, [menu])

  useEffect(() => {
    ref.current?.querySelector('.ctxmenu-item.active')?.scrollIntoView({ block: 'nearest' })
  }, [active])

  useEffect(() => {
    if (!menu) return
    const choose = (i: number) => {
      const item = menu.items[i]
      if (!item || !usable(item)) return
      close()
      item.onSelect!()
    }
    // While the menu is open its keys are its own, not the editor's behind it; any other key closes it and goes on.
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.altKey || e.metaKey || ['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key]
      const ends = { Home: stepTo(menu.items, -1, 1), End: stepTo(menu.items, menu.items.length, -1) }[e.key]
      if (step === undefined && ends === undefined && !['Enter', ' ', 'Escape', 'Tab'].includes(e.key)) return close()
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') close()
      else if (e.key === 'Enter' || e.key === ' ') choose(activeRef.current)
      else if (step !== undefined) {
        const i = activeRef.current
        setActive(stepTo(menu.items, i < 0 && step < 0 ? menu.items.length : i, step))
      } else if (ends !== undefined) setActive(ends)
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('blur', close)
    }
  }, [menu, close])

  if (!menu) return null
  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 59 }} onMouseDown={close} onContextMenu={(e) => e.preventDefault()}>
      <div
        ref={ref}
        className="ctxmenu"
        style={pos ? pos : { left: menu.x, top: menu.y, visibility: 'hidden' }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {menu.items.map((item, i) => {
          if (item.type === 'divider') return <div key={i} className="ctxmenu-sep" />
          if (item.type === 'header') return <div key={i} className="ctxmenu-header">{item.label}</div>
          return (
            <button
              key={i}
              className={i === active ? 'ctxmenu-item active' : 'ctxmenu-item'}
              disabled={!item.onSelect}
              // Focus stays where the menu was opened from, the editor usually, rather than going to the page when
              // the menu closes.
              onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => i !== active && usable(item) && setActive(i)}
              onClick={() => {
                close()
                item.onSelect?.()
              }}
            >
              {item.label}
              {item.hint && <span className="hint">{item.hint}</span>}
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function Toasts() {
  const toasts = useStore((s) => s.toasts)
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          {t.message}
        </div>
      ))}
    </div>
  )
}
