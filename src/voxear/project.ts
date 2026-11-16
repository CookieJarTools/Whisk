/** What Whisk reads from a Voxear project's `voxear.toml`: its name, and the engine version it is pinned to. */
export interface VoxearProject {
  name: string
  engine: string | null
}

/** The `[project]` table's name and engine, or null when the file isn't a Voxear project's. */
export function parseProject(toml: string): VoxearProject | null {
  const start = toml.search(/^\s*\[project\]\s*$/m)
  if (start < 0) return null
  const body = toml.slice(start).replace(/^\s*\[project\]\s*$/m, '')
  const table = body.split(/^\s*\[/m)[0]
  const value = (key: string) => new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, 'm').exec(table)?.[1] ?? null
  const name = value('name')
  return name === null ? null : { name, engine: value('engine') }
}
