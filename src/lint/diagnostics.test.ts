import { describe, expect, it } from 'vitest'
import { projectDidNotLoad } from './diagnostics'

describe('projectDidNotLoad', () => {
  it('spots a C# file checked without its project', () => {
    expect(
      projectDidNotLoad([
        { code: 'CS0246', message: "The type or namespace name 'System' could not be found" },
        { code: 'CS0518', message: "Predefined type 'System.Object' is not defined or imported" }
      ])
    ).toBe(true)
  })

  it('leaves real errors alone, including other missing predefined types', () => {
    expect(
      projectDidNotLoad([
        { code: 'CS0246', message: "The type or namespace name 'Foo' could not be found" },
        { code: 'CS0518', message: "Predefined type 'System.Runtime.CompilerServices.IsExternalInit' is not defined or imported" }
      ])
    ).toBe(false)
    expect(projectDidNotLoad([])).toBe(false)
  })
})
