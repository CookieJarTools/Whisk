import { describe, expect, it } from 'vitest'
import { afterDiskChange, conflictOf, diskInfo, forgetAllDisk, forgetDisk, isBusy, rememberDisk, sawStamp, setConflict, whileBusy } from './diskState'

describe('a file changed on disk while open', () => {
  it('shows the new text when nothing is unsaved, and waits for the user when something is', () => {
    expect(afterDiskChange('a', 'b', false, false)).toBe('reload')
    expect(afterDiskChange('a', 'b', true, false)).toBe('changed')
  })

  it('takes a file that now holds just what the editor shows as saved', () => {
    expect(afterDiskChange('a', 'b', true, true)).toBe('adopt')
  })

  it('only notes the stamp when the content is the version the editor has', () => {
    expect(afterDiskChange('a', 'a', true, false)).toBe('touch')
    expect(afterDiskChange('a', 'a', false, true)).toBe('touch')
  })

  it('counts a missing file as deleted, saved or not', () => {
    expect(afterDiskChange('a', null, false, false)).toBe('deleted')
    expect(afterDiskChange('a', null, true, false)).toBe('deleted')
  })
})

describe('what an editor knows about its file', () => {
  it('keeps each file’s version and conflict under one key, whatever the slashes and case', () => {
    forgetAllDisk()
    rememberDisk('C:\\Game\\Player.cs', { bom: true, version: { stamp: '10:1', hash: 'h1' } })
    expect(diskInfo('c:/game/player.cs')).toEqual({ bom: true, version: { stamp: '10:1', hash: 'h1' }, seen: '10:1' })
    sawStamp('C:/Game/Player.cs', '11:2')
    expect(diskInfo('C:\\Game\\Player.cs')?.seen).toBe('11:2')

    setConflict('C:\\Game\\Player.cs', 'changed')
    expect(conflictOf('c:/game/PLAYER.cs')).toBe('changed')
    forgetDisk('C:/Game/Player.cs')
    expect(conflictOf('C:\\Game\\Player.cs')).toBeNull()
    expect(diskInfo('C:\\Game\\Player.cs')).toBeUndefined()
  })

  it('marks a file busy only while its save runs', async () => {
    let during = false
    await whileBusy('/p/a.cs', async () => {
      during = isBusy('/P/a.cs')
    })
    expect(during).toBe(true)
    expect(isBusy('/p/a.cs')).toBe(false)
    await expect(whileBusy('/p/a.cs', () => Promise.reject(new Error('disk full')))).rejects.toThrow('disk full')
    expect(isBusy('/p/a.cs')).toBe(false)
  })
})
