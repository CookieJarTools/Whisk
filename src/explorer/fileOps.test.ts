import { describe, expect, it } from 'vitest'
import { isInside, movedPath, nameProblem, newFileText, parentOf, pathFor } from './fileOps'

describe('paths that follow a move', () => {
  it('counts a folder and what is in it, whatever the slashes and case, but not a sibling that starts the same', () => {
    expect(isInside('C:\\Game\\Assets\\Player.cs', 'c:/game/assets')).toBe(true)
    expect(isInside('C:\\Game\\Assets', 'C:\\Game\\Assets\\')).toBe(true)
    expect(isInside('C:\\Game\\Assets.meta', 'C:\\Game\\Assets')).toBe(false)
    expect(isInside('/p/AssetsOld/a.cs', '/p/Assets')).toBe(false)
  })

  it('puts a file inside a moved folder under the new place, in its slashes', () => {
    expect(movedPath('C:\\Game\\Scripts\\Ai\\Bat.cs', 'C:\\Game\\Scripts', 'C:\\Game\\Code')).toBe('C:\\Game\\Code\\Ai\\Bat.cs')
    expect(movedPath('/p/Scripts/Bat.cs', '/p/Scripts/Bat.cs', '/p/Scripts/Owl.cs')).toBe('/p/Scripts/Owl.cs')
    expect(movedPath('/p/Other/Bat.cs', '/p/Scripts', '/p/Code')).toBe('/p/Other/Bat.cs')
  })

  it('finds the folder a path is in', () => {
    expect(parentOf('C:\\Game\\Player.cs')).toBe('C:\\Game')
    expect(parentOf('/p/Scripts/')).toBe('/p')
  })
})

describe('names typed in the explorer', () => {
  it('takes ordinary names, and folders on the way for a new file', () => {
    expect(nameProblem('Player.cs')).toBeNull()
    expect(nameProblem('Enemies/Bat.cs', true)).toBeNull()
    expect(pathFor('C:\\Game\\Assets', ' Enemies/Bat.cs ')).toBe('C:\\Game\\Assets\\Enemies\\Bat.cs')
  })

  it('refuses names Windows can’t hold, so a project still opens there', () => {
    expect(nameProblem('  ')).toBe('Type a name')
    expect(nameProblem('Enemies/Bat.cs')).toMatch(/slash/)
    expect(nameProblem('a:b.cs')).toMatch(/can’t contain/)
    expect(nameProblem('Notes.')).toMatch(/end with a dot/)
    expect(nameProblem('aux.cs')).toMatch(/AUX/)
    expect(nameProblem('Enemies//Bat.cs', true)).toMatch(/empty/)
    expect(nameProblem('../Bat.cs', true)).toMatch(/can’t be a name/)
  })
})

describe('a new C# script', () => {
  it('is a MonoBehaviour named for its file in a Unity project', () => {
    const text = newFileText('/p/Assets/Bat.cs', { unity: true, voxear: null })
    expect(text).toContain('public class Bat : MonoBehaviour')
    expect(text).toContain('using UnityEngine;')
  })

  it('is a Behaviour in the project’s namespace in a Voxear project, as the Voxear editor makes it', () => {
    const text = newFileText('/p/Scripts/Bat.cs', { unity: false, voxear: 'Hello World' })
    expect(text).toContain('namespace HelloWorld;')
    expect(text).toContain('public sealed class Bat : Behaviour')
  })

  it('starts empty elsewhere, or when the file name isn’t a class name', () => {
    expect(newFileText('/p/Bat.cs', { unity: false, voxear: null })).toBe('')
    expect(newFileText('/p/Assets/Big Bat.cs', { unity: true, voxear: null })).toBe('')
    expect(newFileText('/p/Assets/notes.txt', { unity: true, voxear: null })).toBe('')
  })
})
