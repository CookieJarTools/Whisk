import { useState } from 'react'
import { baseName } from '../lib/paths'
import { useStore } from '../store/store'
import { diskKey, useDiskConflicts } from '../editor/diskState'
import { compareWithDisk, keepMine, loadDiskVersion } from '../editor/diskWatch'
import { Icon } from './Icon'

/** Above the editor of a file that changed or went on disk while Whisk had it open: what to keep. */
export function DiskBanner() {
  const active = useStore((s) => s.active)
  const conflict = useDiskConflicts((s) => (active ? s[diskKey(active)] : undefined))
  const [busy, setBusy] = useState(false)
  if (!active || !conflict) return null
  const name = baseName(active)
  const run = (work: () => Promise<unknown>) => async () => {
    setBusy(true)
    try {
      await work()
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="unity-banner disk-banner" role="alert">
      <Icon name="alert" size={13} />
      {conflict === 'changed' ? (
        <>
          <span>
            <b>{name}</b> changed on disk while it had unsaved changes here. Whisk won’t save over it until you choose. Loading the disk’s version keeps
            yours in undo.
          </span>
          <button className="btn" disabled={busy} onClick={run(() => compareWithDisk(active))}>
            Compare
          </button>
          <button className="btn" disabled={busy} onClick={run(() => loadDiskVersion(active))}>
            Load disk version
          </button>
          <button className="btn" disabled={busy} onClick={run(() => keepMine(active))}>
            Keep mine
          </button>
        </>
      ) : (
        <>
          <span>
            <b>{name}</b> was deleted on disk. Whisk won’t save it again unless you choose to.
          </span>
          <button className="btn" disabled={busy} onClick={run(() => keepMine(active))}>
            Save it again
          </button>
          <button className="btn" disabled={busy} onClick={() => useStore.getState().closeTab(active)}>
            Close it
          </button>
        </>
      )}
    </div>
  )
}
