import { create } from 'zustand'
import type { DiskVersion, OpenedFile } from '../lib/ipc'

/**
 * What each open file's editor knows about the file on disk: whether it had a
 * byte-order mark, which version its text is based on, and the last stamp
 * looked at. A conflict is a file that changed on disk while it had unsaved
 * changes here, or that went: Whisk saves nothing over it until the user
 * chooses in the bar above the editor.
 */

export type Conflict = 'changed' | 'deleted'

interface Known {
  bom: boolean
  version: DiskVersion
  /** The stamp last looked at, which moves on past `version` while a conflict waits. */
  seen: string | null
}

export const diskKey = (path: string) => path.replace(/\\/g, '/').toLowerCase()

const known = new Map<string, Known>()
/** Files being saved or reloaded, which the check for outside changes leaves alone until they're done. */
const busy = new Set<string>()

export const useDiskConflicts = create<Record<string, Conflict>>(() => ({}))

export function rememberDisk(path: string, file: Pick<OpenedFile, 'bom' | 'version'>) {
  known.set(diskKey(path), { bom: file.bom, version: file.version, seen: file.version.stamp })
}

export const diskInfo = (path: string): Known | undefined => known.get(diskKey(path))

export function sawStamp(path: string, stamp: string | null) {
  const info = known.get(diskKey(path))
  if (info) info.seen = stamp
}

export const conflictOf = (path: string): Conflict | null => useDiskConflicts.getState()[diskKey(path)] ?? null

export function setConflict(path: string, conflict: Conflict | null) {
  const key = diskKey(path)
  const now = useDiskConflicts.getState()
  if ((now[key] ?? null) === conflict) return
  const next = { ...now }
  if (conflict) next[key] = conflict
  else delete next[key]
  useDiskConflicts.setState(next, true)
}

export function forgetDisk(path: string) {
  known.delete(diskKey(path))
  setConflict(path, null)
}

export function forgetAllDisk() {
  known.clear()
  useDiskConflicts.setState({}, true)
}

export const isBusy = (path: string) => busy.has(diskKey(path))

/** Runs a save or reload with the outside-change check holding off that file. */
export async function whileBusy<T>(path: string, work: () => Promise<T>): Promise<T> {
  const key = diskKey(path)
  busy.add(key)
  try {
    return await work()
  } finally {
    busy.delete(key)
  }
}

/**
 * What to do when an open file's stamp moved:
 * - `touch`: it holds the version the editor's text is based on (only its time changed, or it came back);
 * - `adopt`: it holds just what the editor shows, so that counts as saved;
 * - `reload`: it changed and the editor has nothing unsaved, so show the file's text;
 * - `changed` or `deleted`: a conflict, which waits for the user.
 *
 * `known` is the hash of the version the editor's text is based on, `disk` the file's now (null when it's gone).
 */
export type DiskAction = 'touch' | 'adopt' | 'reload' | Conflict

export function afterDiskChange(known: string, disk: string | null, dirty: boolean, sameAsEditor: boolean): DiskAction {
  if (disk === null) return 'deleted'
  if (disk === known) return 'touch'
  if (sameAsEditor) return 'adopt'
  return dirty ? 'changed' : 'reload'
}
