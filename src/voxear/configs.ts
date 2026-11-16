import type { VoxearEngine } from '../lib/ipc'
import type { RunConfig } from '../run/configs'

/**
 * What ▶ and the bug button offer in a Voxear project. Each runs the project's
 * engine in the project folder; the debugger starts the same command, so
 * breakpoints in scripts hit from the first frame.
 */

const quote = (s: string) => (/[\s"']/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s)

/** `cwd` is the project folder relative to the folder open in Whisk, when they differ (a sample in the engine's checkout). */
export function voxearConfigs(engine: VoxearEngine | null, cwd?: string): RunConfig[] {
  const vox = engine?.vox ?? 'vox'
  const env = engine?.home ? { VOXEAR_HOME: engine.home } : undefined
  const config = (id: string, name: string, args: string[], type: string, runs = true): RunConfig => ({
    id: `voxear:${id}`,
    name,
    command: runs ? [quote(vox), ...args].join(' ') : '',
    ...(cwd ? { cwd } : {}),
    ...(env ? { env } : {}),
    debug: { type, program: vox, args },
    source: 'detected'
  })
  return [
    config('play', 'Play', ['run', '.'], 'voxear-game'),
    config('play-renderdoc', 'Play with RenderDoc', ['run', '.', '--renderdoc'], 'voxear-game'),
    config('editor', 'Voxear editor', ['editor', '.'], 'voxear-editor'),
    // Rust and C# can't share one debugger, so this one stops in the engine's own code rather than in scripts.
    config('native', 'Play, debugging the engine', ['run', '.'], 'voxear-native', false)
  ]
}
