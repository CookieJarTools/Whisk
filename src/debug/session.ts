import { create } from 'zustand'
import { hoverTooltip, type EditorView } from '@codemirror/view'
import { useStore, type MenuItem } from '../store/store'
import { usePanel } from '../store/panel'
import { relativePath } from '../lib/paths'
import { getView, revealLine, whenView } from '../editor/views'
import { saveAllDirty } from '../editor/autoSave'
import type { RunConfig } from '../run/configs'
import { openTerminal } from '../terminal/terminals'
import { DapClient } from './dap'
import { adapterFor, customDebuggerFor, type AdapterDef } from './adapters'
import { ipc } from '../lib/ipc'
import { runCommand } from '../lib/runCommand'
import { fileKey, setExecLine, useBreakpoints, type Breakpoint } from './breakpoints'
import { valueTree } from './valueTree'
import { onHit, planBreakpoint, SentBreakpoints, type AdapterSupport, type Sent } from './emulation'
import { chosenFilters, offerFilters, type ExceptionFilter } from './exceptions'
import { addWatch, expressionAt, installWatches, useWatches } from './watches'

/**
 * The debug session: starts the adapter for a run configuration, sends it the
 * breakpoints, and keeps the panel up to date as the program stops and runs.
 * Breakpoint features the adapter lacks are done here (see emulation.ts).
 */

export interface Frame {
  id: number
  name: string
  path?: string
  line: number
  column: number
}

export interface Variable {
  name: string
  value: string
  type?: string
  variablesReference: number
  /** How to evaluate it on its own (`player.team.Name`), from adapters that say. */
  evaluateName?: string
}

/** A watch's value at this stop, or why it has none. */
export type WatchValue = { value: string; type?: string; variablesReference: number } | { error: string }

/** The exception the program stopped on. */
export interface ExceptionDetails {
  type: string
  fullType?: string
  message: string
  /** DAP's break mode: always (thrown), unhandled or userUnhandled. */
  mode?: string
}

export interface ConsoleLine {
  kind: 'out' | 'err' | 'info' | 'input' | 'result' | 'error'
  text: string
}

type Status = 'idle' | 'starting' | 'running' | 'paused'

interface DebugState {
  state: Status
  config: RunConfig | null
  threads: { id: number; name: string }[]
  threadId: number | null
  frames: Frame[]
  frameId: number | null
  scopes: { name: string; variablesReference: number; expensive?: boolean }[]
  /** Loaded children by variablesReference. */
  children: Record<number, Variable[]>
  console: ConsoleLine[]
  stopReason: string | null
  exception: ExceptionDetails | null
  /** By expression. */
  watchValues: Record<string, WatchValue>
  /** The exception filters this session's adapter offers. */
  exceptionFilters: ExceptionFilter[] | null
  stop(): void
}

export const useDebug = create<DebugState>(() => ({
  state: 'idle',
  config: null,
  threads: [],
  threadId: null,
  frames: [],
  frameId: null,
  scopes: [],
  children: {},
  console: [],
  stopReason: null,
  exception: null,
  watchValues: {},
  exceptionFilters: null,
  stop: () => void stopDebugging()
}))

/** What goes when the program runs on: references into it only last until it stops again. */
const RUNNING = { frames: [], scopes: [], children: {}, stopReason: null, exception: null, watchValues: {} }

let client: DapClient | null = null
let capabilities: any = {}
let sessionAdapter: AdapterDef | null = null
let execPath: string | null = null
/** The breakpoints the adapter has, to tell which one the program stopped at and do what the adapter can't. */
const sent = new SentBreakpoints(fileKey)
/** Set while a step runs, so a breakpoint Whisk would go on from doesn't turn the step into a run. */
let stepping = false
const MAX_CONSOLE = 5000

/** Terminal colours and styles, which programs such as a Voxear game print even into a pipe. */
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g

function print(kind: ConsoleLine['kind'], text: string) {
  useDebug.setState((s) => {
    const lines = [...s.console, ...text.replace(ANSI, '').replace(/\r?\n$/, '').split(/\r?\n/).map((t) => ({ kind, text: t }))]
    return { console: lines.length > MAX_CONSOLE ? lines.slice(-MAX_CONSOLE) : lines }
  })
}

function clearExecLine() {
  if (!execPath) return
  getView(execPath)?.dispatch({ effects: setExecLine.of(null) })
  execPath = null
}

async function showExecLine(path: string, line: number) {
  clearExecLine()
  if (!(await useStore.getState().openFile(path))) return
  const view = await whenView(path)
  if (!view) return
  const pos = view.state.doc.line(Math.min(Math.max(1, line), view.state.doc.lines)).from
  view.dispatch({ effects: setExecLine.of(pos) })
  execPath = path
  revealLine(path, line)
}

/** What this session's adapter does itself. */
function support(): AdapterSupport {
  const syntax = capabilities.supportsHitConditionalBreakpoints ? sessionAdapter?.hitConditions : undefined
  return {
    conditions: !!capabilities.supportsConditionalBreakpoints,
    logPoints: !!capabilities.supportsLogPoints,
    hitCondition: (hit) => syntax?.[hit.mode]?.(hit.count) ?? null
  }
}

/** The debugger's name when, in the session running now, Whisk would check some of this breakpoint itself. */
export function emulatedBy(bp: Breakpoint): string | null {
  if (!client || useDebug.getState().state === 'starting') return null
  return planBreakpoint(bp, support()).emulate ? (sessionAdapter?.label ?? 'This debugger') : null
}

/** Sends one file's breakpoints, and records which ones the debugger accepted. */
async function sendBreakpoints(path: string, all: Breakpoint[]) {
  if (!client) return
  const points = all.filter((p) => !p.disabled)
  const plans = points.map((p) => planBreakpoint(p, support()))
  try {
    const body = await client.request('setBreakpoints', {
      source: { path, name: path.split(/[\\/]/).pop() },
      breakpoints: plans.map((p) => p.request),
      lines: points.map((p) => p.line),
      sourceModified: false
    })
    const returned: any[] = body.breakpoints ?? []
    sent.record(
      path,
      plans.map((plan, i): Sent => ({ line: plan.request.line, adapterLine: returned[i]?.line, id: returned[i]?.id, emulate: plan.emulate, hits: 0 }))
    )
    const verified = returned.map((b, i) => (b.verified ? (b.line ?? points[i]?.line) : null)).filter((n: number | null) => n !== null)
    useBreakpoints.setState((s) => ({ verified: { ...s.verified, [fileKey(path)]: verified } }))
  } catch (e) {
    print('error', `Couldn’t set breakpoints in ${path}: ${e instanceof Error ? e.message : e}`)
  }
}

async function sendAllBreakpoints() {
  for (const { path, points } of Object.values(useBreakpoints.getState().byFile)) await sendBreakpoints(path, points)
}

async function loadScopes(frameId: number) {
  if (!client) return
  const body = await client.request('scopes', { frameId }).catch(() => ({ scopes: [] }))
  const scopes = (body.scopes ?? []).map((s: any) => ({ name: s.name, variablesReference: s.variablesReference, expensive: s.expensive }))
  useDebug.setState({ scopes, children: {} })
  // Open the first (usually "Locals") straight away.
  const first = scopes.find((s: any) => !s.expensive)
  if (first) await loadChildren(first.variablesReference)
}

export async function loadChildren(ref: number) {
  await variablesOf(ref)
}

let watchRound = 0

/** Evaluates the watches in the selected frame. */
async function evaluateWatches() {
  const c = client
  const { frameId, state } = useDebug.getState()
  if (!c || state !== 'paused') return
  const round = ++watchRound
  const values: Record<string, WatchValue> = {}
  await Promise.all(
    useWatches.getState().expressions.map(async (expression) => {
      try {
        const body = await c.request('evaluate', { expression, frameId: frameId ?? undefined, context: 'watch' })
        values[expression] = { value: body.result ?? '', type: body.type, variablesReference: body.variablesReference ?? 0 }
      } catch (e) {
        values[expression] = { error: e instanceof Error ? e.message : String(e) }
      }
    })
  )
  // A later stop or frame has its own round under way.
  if (round === watchRound && useDebug.getState().state === 'paused') useDebug.setState({ watchValues: values })
}

/** A value's members, fetched once per stop (references only last until the program runs on). */
export async function variablesOf(ref: number): Promise<Variable[]> {
  const cached = useDebug.getState().children[ref]
  if (cached || !client || ref <= 0) return cached ?? []
  const body = await client.request('variables', { variablesReference: ref }).catch(() => ({ variables: [] }))
  const vars: Variable[] = (body.variables ?? []).map((v: any) => ({
    name: v.name,
    value: v.value,
    type: v.type,
    variablesReference: v.variablesReference ?? 0,
    evaluateName: v.evaluateName || undefined
  }))
  useDebug.setState((s) => ({ children: { ...s.children, [ref]: vars } }))
  return vars
}

export async function selectFrame(frame: Frame) {
  useDebug.setState({ frameId: frame.id })
  if (frame.path) void showExecLine(frame.path, frame.line)
  await loadScopes(frame.id)
  await evaluateWatches()
}

/** The breakpoint the program stopped at, when Whisk has something to do there, and the frame to evaluate in. */
async function stoppedAt(c: DapClient, body: any): Promise<{ point: Sent; frameId?: number } | null> {
  const ids: unknown[] = Array.isArray(body.hitBreakpointIds) ? body.hitBreakpointIds : []
  const byId = ids.map((id) => (typeof id === 'number' ? sent.byId(id)?.sent : undefined)).find((p) => p?.emulate)
  const stack = await c.request('stackTrace', { threadId: body.threadId, startFrame: 0, levels: 1 }).catch(() => null)
  const top = stack?.stackFrames?.[0]
  const point = byId ?? (top?.source?.path ? sent.at(top.source.path, top.line) : undefined)
  return point?.emulate ? { point, frameId: top?.id } : null
}

/**
 * For a breakpoint Whisk checks itself (see emulation.ts): checks it, prints its message, and goes on at once if it
 * shouldn't stop. True when the program went on.
 */
async function passBreakpoint(body: any): Promise<boolean> {
  const c = client
  if (!c || body.reason !== 'breakpoint' || typeof body.threadId !== 'number' || !sent.emulating) return false
  const at = await stoppedAt(c, body)
  if (!at) return false
  const evaluate = (expression: string) =>
    c.request('evaluate', { expression, frameId: at.frameId, context: 'watch' }).then((b) => String(b.result ?? ''))
  const outcome = await onHit(at.point, evaluate)
  if (outcome.log !== undefined) print('out', outcome.log)
  if (outcome.error) print('error', outcome.error)
  if (outcome.stop || stepping || client !== c) return false
  await c.request('continue', { threadId: body.threadId }).catch((e) => print('error', String(e)))
  return true
}

/** The exception the program stopped on, from the adapter's exception info where it has it. */
async function exceptionDetails(c: DapClient, body: any, threadId: number | null): Promise<ExceptionDetails> {
  const info = capabilities.supportsExceptionInfoRequest && threadId !== null ? await c.request('exceptionInfo', { threadId }).catch(() => null) : null
  const details = info?.details ?? {}
  const id = typeof info?.exceptionId === 'string' ? info.exceptionId.replace(/^CLR\//, '') : ''
  return {
    type: details.typeName || id || 'Exception',
    fullType: details.fullTypeName || undefined,
    message: details.message ?? info?.description ?? body.text ?? body.description ?? '',
    mode: info?.breakMode
  }
}

async function onStopped(body: any) {
  if (!client) return
  const c = client
  if (await passBreakpoint(body)) return
  stepping = false
  const threads = await c.request('threads').then((b) => b.threads ?? []).catch(() => [])
  const threadId = body.threadId ?? useDebug.getState().threadId ?? threads[0]?.id ?? null
  const exception = body.reason === 'exception' ? await exceptionDetails(c, body, threadId) : null
  useDebug.setState({ state: 'paused', threads, threadId, stopReason: body.description ?? body.reason ?? null, exception })
  if (exception) print('error', `Stopped on ${exception.type}${exception.message ? `: ${exception.message}` : ''}`)
  if (threadId === null || client !== c) return
  const stack = await c.request('stackTrace', { threadId, startFrame: 0, levels: 50 }).catch(() => ({ stackFrames: [] }))
  const frames: Frame[] = (stack.stackFrames ?? []).map((f: any) => ({ id: f.id, name: f.name, path: f.source?.path, line: f.line, column: f.column }))
  useDebug.setState({ frames })
  usePanel.getState().show('debug')
  const top = frames.find((f) => f.path) ?? frames[0]
  if (top) await selectFrame(top)
}

function onEvent(event: string, body: any) {
  switch (event) {
    case 'output':
      if (body.category !== 'telemetry') print(body.category === 'stderr' ? 'err' : body.category === 'console' ? 'info' : 'out', body.output ?? '')
      break
    case 'stopped':
      void onStopped(body)
      break
    case 'continued':
      clearExecLine()
      useDebug.setState({ state: 'running', ...RUNNING })
      break
    case 'capabilities':
      capabilities = { ...capabilities, ...body.capabilities }
      break
    case 'exited':
      print('info', `Program exited with code ${body.exitCode}`)
      break
    case 'terminated':
      void endSession()
      break
    case 'breakpoint': {
      // Adapters confirm pending breakpoints later, often by id alone.
      const b = body.breakpoint
      const known = typeof b?.id === 'number' ? sent.byId(b.id) : undefined
      if (known && typeof b.line === 'number') known.sent.adapterLine = b.line
      const path = b?.source?.path ?? known?.path
      const line = b?.line ?? known?.sent.adapterLine ?? known?.sent.line
      if (path && b.verified && line) {
        const key = fileKey(path)
        useBreakpoints.setState((s) => ({ verified: { ...s.verified, [key]: [...new Set([...(s.verified[key] ?? []), line])] } }))
      }
      break
    }
  }
}

async function onReverseRequest(command: string, args: any): Promise<unknown> {
  if (command === 'runInTerminal') {
    const [program, ...rest] = args.args ?? []
    await openTerminal({ kind: 'run', title: args.title ?? 'Debug', cwd: args.cwd, program, args: rest, env: args.env ?? undefined })
    return {}
  }
  throw new Error(`Whisk doesn’t support ${command} yet`)
}

/** Waits for an event from the adapter, or gives up after `ms`. */
function waitForEvent(name: string, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const previous = onEventHook
    const timer = setTimeout(() => {
      onEventHook = previous
      reject(new Error(`The debugger didn’t start (no ${name} after ${ms / 1000}s)`))
    }, ms)
    onEventHook = (event) => {
      if (event !== name) return
      clearTimeout(timer)
      onEventHook = previous
      resolve()
    }
  })
}
let onEventHook: (event: string) => void = () => {}

/** Sends the exception filters chosen for this kind of adapter. */
async function sendExceptionFilters() {
  const { config, exceptionFilters } = useDebug.getState()
  const type = config?.debug?.type
  if (!client || !type || !exceptionFilters) return
  await client.request('setExceptionBreakpoints', { filters: chosenFilters(type, exceptionFilters) }).catch(() => {})
}

/** Sends a new choice of exception filters straight away while debugging. */
export function exceptionFiltersChanged() {
  if (useDebug.getState().state !== 'starting') void sendExceptionFilters()
}

/** Fills in what "Current file" needs to debug with a custom debugger. */
function withDebugInfo(config: RunConfig): RunConfig {
  if (config.debug || config.id !== 'current-file') return config
  const { root, active } = useStore.getState()
  const custom = active ? customDebuggerFor(active) : undefined
  if (!custom || !root || !active) return config
  return { ...config, debug: { type: custom.id, program: relativePath(root, active) } }
}

/** Installs an adapter the first time it's needed, its output in the Debug console; how to start it, once installed. */
async function installAdapter(adapter: AdapterDef): Promise<{ command: string; args: string[] } | null> {
  print('info', `Installing ${adapter.label}, the debugger for ${adapter.languages}. This happens once.`)
  const command = await adapter.install!()
  print('out', `> ${command}`)
  const code = await runCommand(command, (line) => print('out', line))
  await ipc.refreshPath()
  const resolved = code === 0 ? await adapter.resolve() : null
  if (!resolved) print('error', `Couldn’t install ${adapter.label}. Settings › Debuggers can try again, or link to how to install it yourself.`)
  return resolved
}

export async function startDebugging(original: RunConfig) {
  const root = useStore.getState().root
  if (!root || useDebug.getState().state !== 'idle') return
  const config = withDebugInfo(original)
  const adapter = config.debug && adapterFor(config.debug.type)
  if (!config.debug || !adapter) {
    useStore.getState().toast(`Whisk can’t debug “${config.name}” yet. You can add a debugger for it in Settings › Debuggers.`)
    return
  }
  let resolved = await adapter.resolve()
  if (!resolved && !(adapter.autoInstall && adapter.install)) {
    useStore.getState().toast(`Debugging needs ${adapter.label}. Install it in Settings › Debuggers.`, 'error')
    useStore.getState().setSettingsOpen(true, 'debuggers')
    return
  }

  await saveAllDirty()
  useDebug.setState({ state: 'starting', config, console: [], ...RUNNING, threads: [], exceptionFilters: null })
  usePanel.getState().show('debug')
  if (!resolved) resolved = await installAdapter(adapter)
  if (!resolved) {
    useStore.getState().setSettingsOpen(true, 'debuggers')
    return endSession()
  }
  print('info', `Debugging ${config.name} with ${adapter.label}`)

  try {
    const launch = await adapter.prepare(config, { root, log: (line) => print('out', line), cancelled: () => useDebug.getState().state === 'idle' })
    client = await DapClient.start(resolved.command, resolved.args, root)
    sessionAdapter = adapter
    client.onEvent = (event, body) => {
      onEventHook(event)
      onEvent(event, body)
    }
    client.onReverseRequest = onReverseRequest
    client.onExit = () => void endSession()
    // Listen before asking, as some adapters send "initialized" right behind their answer.
    const initialized = waitForEvent('initialized', 20000)
    initialized.catch(() => {})
    capabilities = await client.request('initialize', {
      clientID: 'whisk',
      clientName: 'Whisk',
      adapterID: config.debug.type,
      linesStartAt1: true,
      columnsStartAt1: true,
      pathFormat: 'path',
      supportsVariableType: true,
      supportsRunInTerminalRequest: true,
      locale: 'en-GB'
    })
    // Adapters answer launch only after configuration is done, so don't wait on it here.
    const command = launch.request === 'attach' && adapter.attachRequest ? 'attach' : 'launch'
    const launched = client.request(command, { name: config.name, ...launch })
    launched.catch(() => {})
    await Promise.race([initialized, launched.then(() => initialized)])
    const offered: ExceptionFilter[] = capabilities.exceptionBreakpointFilters ?? []
    offerFilters(config.debug.type, offered)
    useDebug.setState({ exceptionFilters: offered })
    await sendAllBreakpoints()
    await sendExceptionFilters()
    if (capabilities.supportsConfigurationDoneRequest) await client.request('configurationDone')
    await launched
    if (useDebug.getState().state === 'starting') useDebug.setState({ state: 'running' })
  } catch (e) {
    print('error', e instanceof Error ? e.message : String(e))
    // A program the adapter started for this session ends with it, rather than being left behind.
    if (client && !adapter.attach) await Promise.race([client.request('disconnect', { terminateDebuggee: true }).catch(() => {}), new Promise((r) => setTimeout(r, 2000))])
    await endSession()
  }
}

async function endSession() {
  if (useDebug.getState().state === 'idle' && !client) return
  const c = client
  client = null
  c?.dispose()
  clearExecLine()
  useBreakpoints.setState({ verified: {} })
  sent.clear()
  stepping = false
  useDebug.setState({ state: 'idle', ...RUNNING, threads: [], threadId: null, frameId: null, exceptionFilters: null })
  print('info', 'Debugging stopped')
}

export async function stopDebugging() {
  if (!client) return endSession()
  const c = client
  // Ask nicely, but don't wait long for an adapter that's stuck.
  // Attached sessions (Unity) detach; anything Whisk started is ended.
  const terminateDebuggee = !adapterFor(useDebug.getState().config?.debug?.type ?? '')?.attach
  await Promise.race([c.request('disconnect', { terminateDebuggee }).catch(() => {}), new Promise((r) => setTimeout(r, 2000))])
  await endSession()
}

export async function restartDebugging() {
  const config = useDebug.getState().config
  await stopDebugging()
  if (config) await startDebugging(config)
}

function step(command: 'continue' | 'next' | 'stepIn' | 'stepOut') {
  const { threadId, state } = useDebug.getState()
  if (!client || state !== 'paused' || threadId === null) return
  clearExecLine()
  stepping = command !== 'continue'
  useDebug.setState({ state: 'running', ...RUNNING })
  void client.request(command, { threadId }).catch((e) => print('error', String(e)))
}

export const resume = () => step('continue')
export const stepOver = () => step('next')
export const stepInto = () => step('stepIn')
export const stepOut = () => step('stepOut')

export function pause() {
  const { threadId, threads } = useDebug.getState()
  if (client && useDebug.getState().state === 'running') void client.request('pause', { threadId: threadId ?? threads[0]?.id ?? 0 }).catch(() => {})
}

export async function evaluate(expression: string): Promise<void> {
  print('input', expression)
  if (!client) return print('error', 'Not debugging.')
  try {
    const body = await client.request('evaluate', { expression, frameId: useDebug.getState().frameId ?? undefined, context: 'repl' })
    print('result', body.result ?? '')
  } catch (e) {
    print('error', e instanceof Error ? e.message : String(e))
  }
}

export const isPaused = () => useDebug.getState().state === 'paused'
export const isDebugging = () => useDebug.getState().state !== 'idle'

/** While paused, hovering a name shows its value. */
export const debugHover = hoverTooltip(async (view: EditorView, pos: number) => {
  if (!client || !isPaused()) return null
  const at = expressionAt(view.state, pos)
  if (!at) return null
  const expression = at.text
  const body = await client
    .request('evaluate', { expression, frameId: useDebug.getState().frameId ?? undefined, context: 'hover' })
    .catch(() => null)
  if (!body?.result) return null
  const root: Variable = { name: expression, value: body.result, type: body.type, variablesReference: body.variablesReference ?? 0 }
  return {
    pos: at.from,
    end: at.to,
    above: true,
    create() {
      const dom = document.createElement('div')
      dom.className = 'cm-debug-hover'
      dom.append(valueTree(root, variablesOf))
      return { dom }
    }
  }
})

/** "Add to watches" for the editor's right-click menu: the selection, or while debugging the expression clicked on. */
export function watchMenuItems(view: EditorView): MenuItem[] {
  const { from, to, head } = view.state.selection.main
  const picked = from < to ? view.state.sliceDoc(from, to) : isDebugging() ? (expressionAt(view.state, head)?.text ?? '') : ''
  const expression = picked.trim().replace(/\s+/g, ' ')
  if (!expression) return []
  const hint = expression.length > 32 ? `${expression.slice(0, 31)}…` : expression
  return [{ label: 'Add to watches', hint, onSelect: () => addToWatches(expression) }]
}

export function addToWatches(expression: string) {
  addWatch(expression)
  usePanel.getState().show('debug')
}

let installed = false

/** Breakpoints added or moved while debugging are sent straight away, and new watches evaluated. */
export function installDebug() {
  if (installed) return
  installed = true
  installWatches()
  useWatches.subscribe((s, prev) => {
    if (s.expressions !== prev.expressions) void evaluateWatches()
  })
  useBreakpoints.subscribe((s, prev) => {
    if (!client || s.byFile === prev.byFile) return
    const keys = new Set([...Object.keys(s.byFile), ...Object.keys(prev.byFile)])
    for (const key of keys) {
      if (s.byFile[key] === prev.byFile[key]) continue
      const path = s.byFile[key]?.path ?? prev.byFile[key]?.path
      if (path) void sendBreakpoints(path, s.byFile[key]?.points ?? [])
    }
  })
}
