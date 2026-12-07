import { ipc } from '../lib/ipc'
import { baseName } from '../lib/paths'
import { useStore } from '../store/store'
import { conflictText, reloadFromDisk, saveFile, showDiskText } from './actions'
import { afterDiskChange, conflictOf, diskInfo, isBusy, rememberDisk, sawStamp, setConflict, type Conflict } from './diskState'
import { getView, markSaved } from './views'

/**
 * Notices when another program (Claude Code, Unity, git in a terminal) changes
 * or deletes a file open here. Open files' stamps are looked at every second
 * and when Whisk gets focus back: a file with nothing unsaved shows the new
 * text, and one with unsaved changes waits for the user to choose, so neither
 * side's work is lost.
 */

const CHECK_MS = 1000

async function checkOpenFiles() {
  const paths = useStore
    .getState()
    .tabs.filter((t) => !t.diff && getView(t.path) && diskInfo(t.path) && !isBusy(t.path))
    .map((t) => t.path)
  if (!paths.length) return
  const stamps = await ipc.diskStamps(paths).catch(() => null)
  if (!stamps) return
  for (const [i, path] of paths.entries()) {
    if (stamps[i] !== diskInfo(path)?.seen) await lookAgain(path, stamps[i])
  }
}

async function lookAgain(path: string, stamp: string | null) {
  const info = diskInfo(path)
  if (!info || isBusy(path)) return
  const file = stamp === null ? null : await ipc.readFile(path).catch(() => null)
  const view = getView(path)
  // A save or reload that started meanwhile knows better.
  if (!view || isBusy(path) || diskInfo(path) !== info) return
  if (stamp !== null && !file) return sawStamp(path, stamp)
  const dirty = !!useStore.getState().dirty[path]
  const same = !!file && view.state.toText(file.text).eq(view.state.doc)
  const action = afterDiskChange(info.version.hash, file?.version.hash ?? null, dirty, same)
  if (action === 'touch' || action === 'adopt') {
    rememberDisk(path, file!)
    setConflict(path, null)
    if (action === 'adopt') {
      markSaved(path, view.state.doc)
      useStore.getState().setDirty(path, false)
    }
    return
  }
  if (action === 'reload') return showDiskText(path, file!)
  sawStamp(path, stamp)
  raise(path, action, dirty)
}

function raise(path: string, conflict: Conflict, dirty: boolean) {
  if (conflictOf(path) === conflict) return
  setConflict(path, conflict)
  // A file with nothing unsaved that went (a branch switch, say) only gets the bar above its editor.
  if (conflict === 'changed' || dirty) useStore.getState().toast(conflictText(path, conflict))
}

/** The user's choices in the bar above a file in conflict. */
export const loadDiskVersion = (path: string) => reloadFromDisk(path)

export const keepMine = (path: string) => saveFile(path, { force: true })

export async function compareWithDisk(path: string) {
  const view = getView(path)
  const file = await ipc.readFile(path).catch(() => null)
  if (!view || !file) return
  useStore.getState().openDiff(`disk:${path}`, `${baseName(path)} ↔ disk`, {
    leftTitle: 'Yours, not saved',
    left: view.state.doc.toString(),
    rightTitle: 'On disk',
    right: view.state.toText(file.text).toString(),
    path
  })
}

let checking = false
let installed = false

async function checkOnce() {
  if (checking) return
  checking = true
  try {
    await checkOpenFiles()
  } finally {
    checking = false
  }
}

export function installDiskWatch() {
  if (installed) return
  installed = true
  window.setInterval(() => void checkOnce(), CHECK_MS)
  window.addEventListener('focus', () => void checkOnce())
}
