/**
 * Development only: turns the preview's sample into a Voxear project with a
 * game running on it (preview.html?voxear), so the Profiler, the engine log
 * and the status bar can be looked at without the engine.
 */

type Handlers = Record<string, (args: any) => unknown>

const TOP = ['Script Reload Check', 'Block Streaming', 'First', 'FixedUpdate', 'Update', 'LateUpdate', 'Styles', 'Layout', 'Draw', 'Wait for GPU', 'Wait for Display', 'Record Passes', 'Submit']
const PASSES = ['Scene BVH', 'Light clusters', 'Virtual shadow moving copies', 'Shadows', 'Opaque', 'Sky', 'Bloom down', 'Bloom down', 'Bloom down', 'Bloom up', 'Tonemap', 'UI']

function frame(n: number) {
  const wobble = (base: number, by = 0.25) => +(base * (1 + by * Math.sin(n * 0.37 + base) + (n % 97 === 0 ? 2 : 0))).toFixed(3)
  const samples: { name: string; depth: number; ms: number; self_ms: number; calls: number; alloc?: number }[] = []
  for (const name of TOP) {
    const ms = name === 'Wait for Display' ? wobble(9, 0.4) : name === 'Record Passes' ? wobble(1.2) : name === 'Update' ? wobble(0.45) : wobble(0.02)
    samples.push({ name, depth: 0, ms, self_ms: name === 'Update' || name === 'Record Passes' ? ms * 0.2 : ms, calls: 1 })
    if (name === 'Update') {
      samples.push({ name: 'Hello.Spinner.Update()', depth: 1, ms: +(ms * 0.5).toFixed(3), self_ms: +(ms * 0.5).toFixed(3), calls: 3, alloc: 0 })
      samples.push({ name: 'Hello.FireflySpawner.Update()', depth: 1, ms: +(ms * 0.3).toFixed(3), self_ms: +(ms * 0.3).toFixed(3), calls: 1, alloc: 4096 })
    }
    if (name === 'Record Passes') for (const pass of ['Shadows', 'Opaque', 'Post']) samples.push({ name: pass, depth: 1, ms: +(ms * 0.27).toFixed(3), self_ms: +(ms * 0.27).toFixed(3), calls: 1 })
  }
  const gpu = PASSES.map((pass, i) => ({ pass, ms: wobble(pass === 'Opaque' ? 0.9 : pass === 'Shadows' ? 0.45 : 0.03 + i * 0.01, 0.15) }))
  const cpu = samples.filter((s) => s.depth === 0 && !s.name.startsWith('Wait')).reduce((sum, s) => sum + s.ms, 0)
  return { frame: n, frame_ms: 16.667, cpu_ms: +cpu.toFixed(3), gpu_ms: +gpu.reduce((sum, p) => sum + p.ms, 0).toFixed(3), samples, gpu }
}

const LOG = [
  ['info', 'Loaded Levels/Day.level in 412 ms'],
  ['info', 'Awake    Spinner A (Spinner)'],
  ['info', 'Start    Spinner A (Spinner), score now 1'],
  ['warn', 'Firefly Spawner: 3 fireflies asked for, the pool holds 2'],
  ['info', 'F1 shows frame stats, and the key left of 1 opens the console'],
  ['error', 'NullReferenceException: Object reference not set to an instance of an object']
] as const

export function addVoxearPreview(handlers: Handlers, files: Record<string, string>, at: (name: string) => string, sep: string) {
  for (const key of Object.keys(files)) if (key.includes(`${sep}ProjectSettings${sep}`) || key.includes(`${sep}Assets${sep}`)) delete files[key]
  files[at('voxear.toml')] = '[project]\nname = "Hello"\nscripts = "Scripts/Hello.Scripts.csproj"\nstart_level = "Levels/Day.level"\n'
  files[at(`Scripts${sep}Spinner.cs`)] = [
    'using System.Numerics;',
    'using Voxear;',
    '',
    'namespace Hello;',
    '',
    'public sealed class Spinner : Behaviour',
    '{',
    '\t[SerializeField] private float degreesPerSecond = 90f;',
    '',
    '\tprotected override void Update()',
    '\t{',
    '\t\tObj.Transform.Rotate(Vector3.UnitY, degreesPerSecond * Time.Delta);',
    '\t}',
    '}',
    ''
  ].join('\n')
  const started = Date.now()
  const frameNow = () => Math.floor((Date.now() - started) / 16.667) + 1
  handlers.voxear_engine = () => ({ vox: 'C:\\Voxear\\0.1.0\\bin\\vox.exe', home: 'C:\\Voxear\\0.1.0', from: 'installed', version: '0.1.0' })
  handlers.voxear_link = (a: { file: string }) => (a.file.endsWith('Game') ? { pid: 4242, kind: 'game', headless: false, version: '0.1.0', alive: true } : null)
  handlers.voxear_call = (a: { file: string; call: string; args: { after?: number; limit?: number } | null }) => {
    if (!a.file.endsWith('Game')) throw { kind: 'absent', message: 'nothing is running here' }
    const now = frameNow()
    if (a.call === 'profiler.frames') {
      const from = Math.max(a.args?.after ?? now - 120, now - 600)
      const frames = []
      for (let n = from; n < now; n++) frames.push(frame(n))
      return { frames, next: now }
    }
    if (a.call === 'console.read') {
      const after = a.args?.after ?? 0
      const lines = LOG.map(([level, message], number) => ({ number, level, message, from: 'script', seconds: number * 0.4, frame: number * 24, ...(level === 'error' ? { file: 'crates/voxear_scripting/src/interop.rs', line: 1453, stack: '   at Hello.Spinner.Update() in Scripts/Spinner.cs:line 12' } : {}) }))
      return { lines: lines.filter((l) => l.number >= after), next: LOG.length }
    }
    if (a.call === 'gpu.capture') throw { kind: 'not_allowed', message: 'RenderDoc is not loaded in this game' }
    throw { kind: 'no_such_call', message: a.call }
  }
}
