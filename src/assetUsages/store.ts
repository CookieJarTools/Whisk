import { ipc, type AssetUsagesAnswer, type TypeAssetUsages } from '../lib/ipc'
import { logError } from '../lib/log'
import { useStore } from '../store/store'
import { useUnity } from '../unity/unity'
import { useVoxear } from '../voxear/voxear'
import { allViews, getView } from '../editor/views'
import { lensPath, refreshLenses } from '../editor/codeLens'
import { onFileSaved } from '../editor/actions'
import { scriptTypes, type Engine, type ScriptType } from './csharp'

/**
 * Asset usages for the C# files open in a Unity or Voxear project, asked of the index in
 * src-tauri/src/asset_usages and kept per file. The lenses and field hints read what's here and
 * ask again as the file's types change; coming back to Whisk asks again for every open file, as
 * Unity or the Voxear editor may have saved scenes meanwhile.
 */

export interface AssetProject {
  root: string
  engine: Engine
}

/** Bigger files go without: they're scanned on every change. */
export const MAX_SCAN_CHARS = 500_000
const TYPING_MS = 600
const FOCUS_MS = 250

/** The open folder's Unity project, or the Voxear project it is or stands in for. */
export function assetProject(): AssetProject | null {
  const voxear = useVoxear.getState().project
  if (voxear) return { root: voxear.root, engine: 'voxear' }
  const root = useStore.getState().root
  return root && useUnity.getState().state.kind !== 'none' ? { root, engine: 'unity' } : null
}

export const isScriptPath = (path: string) => /\.cs$/i.test(path) && assetProject() !== null

const ASSET_FILE = /\.(unity|prefab|asset|controller|scene|dimension)$/i

interface Entry {
  /** The types last asked about, so a renamed or new one asks again. */
  key: string
  types: ScriptType[]
  answer: AssetUsagesAnswer | null
  loading: boolean
  /** Asked again while a question was out. */
  again: boolean
  fresh: boolean
  timer?: number
}

const entries = new Map<string, Entry>()
const keyOf = (path: string) => path.replace(/\\/g, '/').toLowerCase()

/** The types the index is asked about: those an object or asset can hold. */
const askable = (types: ScriptType[]) => types.filter((t) => t.kind === 'class' || t.kind === 'struct' || t.kind === 'record')
const typesKey = (types: ScriptType[]) => askable(types).map((t) => `${t.fullName}:${t.bases.join('+')}`).join(';')

export function answerFor(path: string): AssetUsagesAnswer | null {
  return entries.get(keyOf(path))?.answer ?? null
}

export function typeUsages(path: string, name: string): { type: TypeAssetUsages; answer: AssetUsagesAnswer } | null {
  const answer = answerFor(path)
  const type = answer?.types.find((t) => t.name === name)
  return answer && type ? { type, answer } : null
}

function query(project: AssetProject, path: string, types: ScriptType[], refresh: boolean) {
  return ipc.assetUsages({
    root: project.root,
    engine: project.engine,
    path,
    refresh,
    types: askable(types).map((t) => ({ name: t.name, fullName: t.fullName, bases: t.bases }))
  })
}

async function ask(path: string, entry: Entry) {
  const project = assetProject()
  if (!project) return
  entry.loading = true
  const fresh = entry.fresh
  entry.fresh = false
  try {
    const answer = await query(project, path, entry.types, fresh)
    if (entries.get(keyOf(path)) !== entry) return
    const changed = JSON.stringify(answer.types) !== JSON.stringify(entry.answer?.types) || answer.serialization !== entry.answer?.serialization
    entry.answer = answer
    if (changed) getView(path)?.dispatch({ effects: refreshLenses.of(null) })
  } catch (e) {
    logError('asset usages', e)
  } finally {
    entry.loading = false
    if (entry.again) {
      entry.again = false
      void ask(path, entry)
    }
  }
}

function askSoon(path: string, entry: Entry, delay: number) {
  clearTimeout(entry.timer)
  entry.timer = window.setTimeout(() => {
    if (entry.loading) entry.again = true
    else void ask(path, entry)
  }, delay)
}

/**
 * Makes sure there's an answer about the types the file declares now: asks straight away the
 * first time, and a moment after typing stops when they change. Never dispatches while called.
 */
export function ensure(path: string, types: ScriptType[]) {
  const key = typesKey(types)
  const entry = entries.get(keyOf(path))
  if (!entry) {
    const created: Entry = { key, types, answer: null, loading: false, again: false, fresh: false }
    entries.set(keyOf(path), created)
    askSoon(path, created, 0)
    return
  }
  if (entry.key === key) return
  entry.key = key
  entry.types = types
  askSoon(path, entry, TYPING_MS)
}

/** Asks again about every open script, the index first looking for changed files. */
function askAgain(delay: number) {
  for (const view of allViews()) {
    const path = view.state.facet(lensPath)
    const entry = entries.get(keyOf(path))
    if (!entry) continue
    entry.fresh = true
    askSoon(path, entry, delay)
  }
}

/** Asks once about a file that may not be open, as Find Usages does on a declaration elsewhere. */
export async function usagesIn(path: string, text: string): Promise<{ types: ScriptType[]; answer: AssetUsagesAnswer } | null> {
  const project = assetProject()
  if (!project || text.length > MAX_SCAN_CHARS) return null
  const types = scriptTypes(text, project.engine)
  if (askable(types).length === 0) return null
  const cached = entries.get(keyOf(path))
  if (cached?.answer && cached.key === typesKey(types)) return { types, answer: cached.answer }
  const answer = await query(project, path, types, false).catch((e) => {
    logError('asset usages', e)
    return null
  })
  return answer && { types, answer }
}

function forgetAll() {
  for (const entry of entries.values()) clearTimeout(entry.timer)
  entries.clear()
  for (const view of allViews()) view.dispatch({ effects: refreshLenses.of(null) })
}

let installed = false

export function installAssetUsages() {
  if (installed) return
  installed = true
  let project = assetProject()
  const projectChanged = () => {
    const now = assetProject()
    if (now?.root === project?.root && now?.engine === project?.engine) return
    project = now
    forgetAll()
  }
  useStore.subscribe(projectChanged)
  useUnity.subscribe(projectChanged)
  useVoxear.subscribe(projectChanged)
  window.addEventListener('focus', () => askAgain(FOCUS_MS))
  onFileSaved((path) => {
    if (ASSET_FILE.test(path)) askAgain(0)
  })
}
