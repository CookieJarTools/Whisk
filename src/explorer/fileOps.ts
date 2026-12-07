import { ipc } from '../lib/ipc'
import { baseName, joinPath } from '../lib/paths'
import { isWindows } from '../lib/platform'
import { useStore } from '../store/store'
import { refreshGit } from '../git/store'
import { saveFile } from '../editor/actions'
import { whileBusy } from '../editor/diskState'
import { getView, revealLine } from '../editor/views'
import { useUnity } from '../unity/unity'
import { useVoxear } from '../voxear/voxear'

/**
 * Creating, renaming, moving and deleting from the explorer. A Unity or Voxear asset's `.meta` (its GUID, which
 * scenes and prefabs refer to it by) goes wherever the asset goes; the Rust side sees to that. Here, open files
 * follow their file to its new path, unsaved changes are saved first, and deleting goes to the Recycle Bin or trash.
 */

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

/** Whether `path` is `dir` or somewhere inside it. */
export function isInside(path: string, dir: string): boolean {
  const p = norm(path)
  const d = norm(dir)
  return p === d || p.startsWith(d + '/')
}

/** Where `path` ends up when `from` is moved to `to`. */
export function movedPath(path: string, from: string, to: string): string {
  if (!isInside(path, from)) return path
  const rest = path.slice(from.replace(/[\\/]+$/, '').length)
  const sep = to.includes('\\') ? '\\' : '/'
  return to.replace(/[\\/]+$/, '') + rest.replace(/[\\/]/g, sep)
}

export const parentOf = (path: string) => path.replace(/[\\/]+$/, '').replace(/[\\/][^\\/]*$/, '')

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i

/**
 * What's wrong with a name for a file or folder, or null when it's fine. Names have to work on Windows too, since
 * projects travel between machines. `nested` lets a new file's name make folders on the way, as `Enemies/Bat.cs`.
 */
export function nameProblem(name: string, nested = false): string | null {
  const trimmed = name.trim()
  if (!trimmed) return 'Type a name'
  if (!nested && /[\\/]/.test(trimmed)) return 'A name can’t contain a slash. Drag it onto a folder to move it.'
  for (const part of trimmed.split(/[\\/]/)) {
    if (!part) return 'A name can’t be empty between slashes'
    if (part === '.' || part === '..') return `“${part}” can’t be a name`
    if (/[<>:"|?*\x00-\x1f]/.test(part)) return 'A name can’t contain < > : " | ? or *'
    if (/[. ]$/.test(part)) return 'A name can’t end with a dot or a space'
    if (RESERVED.test(part)) return `Windows keeps the name ${part.split('.')[0].toUpperCase()} for itself`
  }
  return null
}

/** A name typed for a new file or folder in `dir`, as a path, with the folder's kind of slashes. */
export function pathFor(dir: string, name: string): string {
  const sep = dir.includes('\\') ? '\\' : '/'
  return joinPath(dir, name.trim().replace(/[\\/]+/g, sep))
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

/** What a new C# script starts as: a behaviour named for its file in a Unity or Voxear project, else nothing. */
export function newFileText(path: string, project: { unity: boolean; voxear: string | null }): string {
  const name = /^(.+)\.cs$/i.exec(baseName(path))?.[1]
  if (!name || !IDENTIFIER.test(name)) return ''
  if (project.voxear !== null) {
    // As the Voxear editor makes them: the project's name as the namespace, for the whole file.
    const words = project.voxear.replace(/[^A-Za-z0-9_]/g, '')
    const namespace = IDENTIFIER.test(words) ? words : 'Game'
    return `using Voxear;\n\nnamespace ${namespace};\n\npublic sealed class ${name} : Behaviour\n{\n\tprotected override void Start()\n\t{\n\t}\n\n\tprotected override void Update()\n\t{\n\t}\n}\n`
  }
  if (project.unity) return `using UnityEngine;\n\npublic class ${name} : MonoBehaviour\n{\n\tvoid Start()\n\t{\n\t}\n\n\tvoid Update()\n\t{\n\t}\n}\n`
  return ''
}

const trashName = isWindows ? 'the Recycle Bin' : 'the trash'

function fileTabsUnder(path: string) {
  return useStore.getState().tabs.filter((t) => !t.diff && isInside(t.path, path))
}

/** Runs `work` with every one of `paths` marked busy, so the disk watch doesn't take a move for a deletion. */
function whileAllBusy<T>(paths: string[], work: () => Promise<T>): Promise<T> {
  return paths.reduce<() => Promise<T>>((inner, path) => () => whileBusy(path, inner), work)()
}

/** Saves open files under `path` that have unsaved changes. False, with a toast, when one couldn't be saved. */
async function saveOpenUnder(path: string): Promise<boolean> {
  for (const tab of fileTabsUnder(path)) {
    if (!useStore.getState().dirty[tab.path]) continue
    await saveFile(tab.path)
    if (useStore.getState().dirty[tab.path]) {
      useStore.getState().toast(`${tab.name} has changes that couldn’t be saved, so it stays where it is.`, 'error')
      return false
    }
  }
  return true
}

function afterChange() {
  useStore.getState().refreshTree()
  void refreshGit()
}

/** Makes a new file or folder from a name typed in the explorer. Returns an error to show, or null when made. */
export async function createEntry(dir: string, name: string, isDir: boolean): Promise<string | null> {
  const problem = nameProblem(name, true)
  if (problem) return problem
  const path = pathFor(dir, name)
  try {
    await ipc.createEntry(path, isDir)
  } catch (e) {
    return String(e)
  }
  const store = useStore.getState()
  // Open the folders down to it, including any the name made.
  const folders = [dir]
  for (const part of name.trim().split(/[\\/]+/).slice(0, -1)) folders.push(joinPath(folders[folders.length - 1], part))
  store.expandTo(folders)
  afterChange()
  if (!isDir) {
    const text = newFileText(path, { unity: useUnity.getState().state.kind !== 'none', voxear: useVoxear.getState().project?.name ?? null })
    if (text) await ipc.writeText(path, text).catch(() => {})
    await store.openFile(path)
  }
  return null
}

/**
 * Moves or renames a file or folder (with its `.meta`); open files under it follow. Returns why nothing moved, or
 * null; an empty reason means a toast has said it.
 */
async function move(from: string, to: string): Promise<string | null> {
  if (from === to) return null
  if (isInside(to, from) && norm(to) !== norm(from)) return `Can’t move ${baseName(from)} into itself`
  if (!(await saveOpenUnder(from))) return ''
  const open = fileTabsUnder(from).map((t) => t.path)
  // Where each open file's cursor was, to put it back in the new editor.
  const cursors = new Map(
    open.map((path) => {
      const view = getView(path)
      const head = view?.state.selection.main.head ?? 0
      const line = view?.state.doc.lineAt(head)
      return [path, { line: line?.number ?? 1, col: line ? head - line.from : 0 }] as const
    })
  )
  try {
    await whileAllBusy(open, async () => {
      await ipc.moveEntry(from, to)
      for (const path of open) {
        const next = movedPath(path, from, to)
        const file = await ipc.readFile(next).catch(() => null)
        if (!file) {
          useStore.getState().closeTab(path)
          continue
        }
        useStore.getState().retargetTab(path, next, file)
        const at = cursors.get(path)!
        revealLine(next, at.line, at.col, false)
      }
    })
  } catch (e) {
    return String(e)
  }
  // Folders that were open inside it stay open at their new place.
  useStore.setState((s) => ({
    expanded: Object.fromEntries(Object.entries(s.expanded).map(([path, open]) => [movedPath(path, from, to), open]))
  }))
  afterChange()
  return null
}

/** Renames a file or folder in its own folder, from a name typed in the explorer. Returns an error to show, or null. */
export async function renameEntry(path: string, name: string): Promise<string | null> {
  const problem = nameProblem(name)
  if (problem) return problem
  if (name.trim() === baseName(path)) return null
  return move(path, joinPath(parentOf(path), name.trim()))
}

/** Moves a file or folder into `dir`, as dropping it on a folder in the explorer does. False when it didn't move. */
export async function moveInto(path: string, dir: string): Promise<boolean> {
  if (norm(parentOf(path)) === norm(dir)) return false
  const problem = await move(path, joinPath(dir, baseName(path)))
  if (problem) useStore.getState().toast(problem, 'error')
  return problem === null
}

/** Moves a file or folder, with its `.meta`, to the Recycle Bin or trash, after asking. Open files under it close. */
export async function deleteEntry(path: string, isDir: boolean) {
  const store = useStore.getState()
  const open = fileTabsUnder(path)
  const unsaved = open.filter((t) => store.dirty[t.path]).map((t) => t.name)
  const what = isDir ? `the folder ${baseName(path)} and everything in it` : baseName(path)
  const lost = unsaved.length ? `\n\nUnsaved changes to ${unsaved.join(', ')} will be lost.` : ''
  if (!window.confirm(`Move ${what} to ${trashName}?${lost}`)) return
  let gone: string[]
  try {
    gone = await whileAllBusy(
      open.map((t) => t.path),
      () => ipc.trashEntries([path])
    )
  } catch (e) {
    store.toast(String(e), 'error')
    return
  }
  for (const tab of open) useStore.getState().closeTab(tab.path)
  const meta = gone.some((p) => /\.meta$/i.test(p) && !/\.meta$/i.test(path))
  store.toast(`Moved ${baseName(path)}${meta ? ' and its .meta' : ''} to ${trashName}.`)
  afterChange()
}
