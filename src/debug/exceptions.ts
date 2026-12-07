import { create } from 'zustand'

/**
 * Which exceptions stop the debugger. Each adapter offers its own filters
 * (netcoredbg: all, or those user code doesn't handle; debugpy: raised,
 * uncaught, user uncaught). Whisk remembers the filters each kind of adapter
 * offered and which were chosen, so they can be changed between sessions too.
 */

export interface ExceptionFilter {
  filter: string
  label: string
  description?: string
  default?: boolean
}

interface Remembered {
  offered: ExceptionFilter[]
  /** Unset until the user picks, so the adapter's defaults apply. */
  chosen?: string[]
}

const STORAGE_KEY = 'whisk.exceptionFilters'

function load(): Record<string, Remembered> {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Record<string, Remembered>
  } catch {
    return {}
  }
}

/** By adapter type. */
export const useExceptionFilters = create<{ byType: Record<string, Remembered> }>(() => ({ byType: load() }))

function update(type: string, change: Partial<Remembered>) {
  useExceptionFilters.setState((s) => ({ byType: { ...s.byType, [type]: { ...(s.byType[type] ?? { offered: [] }), ...change } } }))
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(useExceptionFilters.getState().byType))
  } catch {
    // Not remembered between sessions; the choice still holds for this one.
  }
}

/** Notes the filters an adapter offers, from its capabilities. */
export function offerFilters(type: string, offered: ExceptionFilter[]) {
  const known = useExceptionFilters.getState().byType[type]?.offered
  if (JSON.stringify(known) !== JSON.stringify(offered)) update(type, { offered })
}

/** Without a choice, stop on exceptions nothing catches, as Rider does: the adapter's defaults, or its "unhandled" filter. */
export function defaultFilters(offered: ExceptionFilter[]): string[] {
  const defaults = offered.filter((f) => f.default).map((f) => f.filter)
  if (defaults.length) return defaults
  const unhandled = offered.find((f) => /^(user-)?unhandled$|^uncaught$/.test(f.filter))
  return unhandled ? [unhandled.filter] : []
}

/** The filters to send: the remembered choice, limited to what the adapter offers now. */
export function chosenFilters(type: string, offered: ExceptionFilter[]): string[] {
  const chosen = useExceptionFilters.getState().byType[type]?.chosen
  return chosen ? chosen.filter((c) => offered.some((f) => f.filter === c)) : defaultFilters(offered)
}

export function chooseFilters(type: string, chosen: string[]) {
  update(type, { chosen })
}
