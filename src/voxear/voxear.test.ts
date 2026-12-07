import { describe, expect, it } from 'vitest'
import { parseProject } from './project'
import { voxearConfigs } from './configs'
import { parseSaved, summarize, treeOrder, windowOf, type ProfileFrame } from './summary'
import { MARKER, removeScopes, scopeName, toggleScope } from './scopes'
import { lineSource, shownLines, type LogLine } from './log'
import { shortCommand } from '../components/RunWidget'
import { shellQuote, voxCommand } from './voxear'

/** A frame as the engine sends it: samples in tree order with their depth. */
function frame(n: number, update: number, extra: Partial<ProfileFrame> = {}): ProfileFrame {
  return {
    frame: n,
    frame_ms: 16.7,
    cpu_ms: 2 + update,
    gpu_ms: 1.5,
    samples: [
      { name: 'Game', depth: 0, ms: 1 + update, self_ms: 0.2, calls: 1 },
      { name: 'Update', depth: 1, ms: update, self_ms: update - 0.1, calls: 1 },
      { name: 'Spinner.Update()', depth: 2, ms: 0.1, self_ms: 0.1, calls: 3 },
      { name: 'Render', depth: 0, ms: 1, self_ms: 0.5, calls: 1 },
      { name: 'Update', depth: 1, ms: 0.5, self_ms: 0.5, calls: 1 }
    ],
    gpu: [
      { pass: 'Shadows', ms: 0.5 + n / 100 },
      { pass: 'Bloom down', ms: 0.25 },
      { pass: 'Bloom down', ms: 0.125 }
    ],
    ...extra
  }
}

describe('voxear projects', () => {
  it('reads the name and pinned engine from the [project] table only', () => {
    expect(parseProject('[project]\nname = "Hello"\nscripts = "Scripts/Hello.Scripts.csproj"\n')).toEqual({ name: 'Hello', engine: null })
    expect(parseProject('[project]\nname = "Wizards"\nengine = "0.2.0"\n\n[world]\nengine = "nope"\n')).toEqual({ name: 'Wizards', engine: '0.2.0' })
    expect(parseProject('[package]\nname = "voxear_core"\n')).toBeNull()
  })

  it('offers Play, Play with RenderDoc, the editor and native debugging, each with its debugger', () => {
    const configs = voxearConfigs({ vox: '/opt/My Engines/vox', home: '/opt/My Engines', from: 'installed', version: '0.1.0' }, 'samples/Hello')
    expect(configs.map((c) => c.name)).toEqual(['Play', 'Play with RenderDoc', 'Voxear editor', 'Play, debugging the engine'])
    expect(configs[0].command).toBe('"/opt/My Engines/vox" run .')
    expect(configs[0].cwd).toBe('samples/Hello')
    expect(configs[0].env).toEqual({ VOXEAR_HOME: '/opt/My Engines' })
    expect(configs.map((c) => c.debug?.type)).toEqual(['voxear-game', 'voxear-game', 'voxear-editor', 'voxear-native'])
    expect(configs[3].command).toBe('')
    expect(voxearConfigs(null)[0].command).toBe('vox run .')
    expect(shortCommand(configs[0].command)).toBe('vox run .')
    expect(shortCommand('/run/media/x/target/release/vox editor .')).toBe('vox editor .')
    expect(shortCommand('npm run dev')).toBe('npm run dev')
  })

  it('runs a quoted engine with & in the Run panel’s PowerShell on Windows', () => {
    const installed = { vox: 'C:\\Users\\Jo Bloggs\\AppData\\Local\\Voxear\\engines\\0.1.1\\bin\\vox.exe', home: 'C:\\Users\\Jo Bloggs\\AppData\\Local\\Voxear\\engines\\0.1.1', from: 'installed' as const, version: '0.1.1' }
    const play = voxearConfigs(installed, undefined, true)[0]
    expect(play.command).toBe(`& "${installed.vox}" run .`)
    expect(shortCommand(play.command)).toBe('vox.exe run .')
    expect(voxearConfigs({ ...installed, vox: 'C:\\Voxear\\vox.exe' }, undefined, true)[0].command).toBe('C:\\Voxear\\vox.exe run .')
  })

  it('builds the engine’s command lines for cmd on Windows and sh elsewhere', () => {
    const windows = { vox: 'C:\\Users\\Jo Bloggs\\Voxear\\bin\\vox.exe', home: 'C:\\Users\\Jo Bloggs\\Voxear', from: 'installed' as const, version: '0.1.1' }
    expect(voxCommand(windows, ['scripts', 'build', '.'], true)).toBe('set "VOXEAR_HOME=C:\\Users\\Jo Bloggs\\Voxear" && "C:\\Users\\Jo Bloggs\\Voxear\\bin\\vox.exe" scripts build .')
    expect(voxCommand({ ...windows, home: null }, ['run', '.'], true)).toBe('"C:\\Users\\Jo Bloggs\\Voxear\\bin\\vox.exe" run .')
    const linux = { vox: "/home/jo/it's mine/bin/vox", home: "/home/jo/it's mine", from: 'installed' as const, version: '0.1.1' }
    expect(voxCommand(linux, ['render', '.', '--out', '.voxear/Captures/Capture.png'], false)).toBe(`VOXEAR_HOME='/home/jo/it'\\''s mine' '/home/jo/it'\\''s mine/bin/vox' render . --out .voxear/Captures/Capture.png`)
    expect(shellQuote('$HOME/vox', false)).toBe("'$HOME/vox'")
  })
})

describe('profiles', () => {
  it('gives each sample its mean, least and slowest, and the least of each pass by its place in the frame', () => {
    const summary = summarize([frame(1, 1), frame(2, 3), frame(3, 2)])
    expect(summary.frames).toBe(3)
    const update = summary.tree.find((r) => r.path === 'Game / Update')!
    expect([update.mean, update.least, update.slowest]).toEqual([2, 1, 3])
    expect(update.parent).toBe('Game')
    expect(summary.tree.find((r) => r.path === 'Render / Update')!.mean).toBe(0.5)
    expect(summary.tree.find((r) => r.name === 'Spinner.Update()')!.calls).toBe(3)
    const bloom = summary.passes.filter((p) => p.name === 'Bloom down')
    expect(bloom.map((p) => [p.run, p.least])).toEqual([
      [1, 0.25],
      [2, 0.125]
    ])
    expect(summary.passes[0].least).toBeCloseTo(0.51)
    expect(summary.passesLeast).toBeCloseTo(0.51 + 0.25 + 0.125)
  })

  it('adds a name up wherever it ran in the frame', () => {
    const byName = summarize([frame(1, 1), frame(2, 3)]).byName
    const update = byName.find((r) => r.name === 'Update')!
    expect(update.mean).toBe((1 + 0.5 + 3 + 0.5) / 2)
    expect(byName[0].name).toBe('Game')
  })

  it('counts a sample a frame missed as none of its time in the mean, not in its least', () => {
    const quiet = frame(2, 1)
    quiet.samples = quiet.samples.filter((s) => s.name !== 'Spinner.Update()')
    const spinner = summarize([frame(1, 1), quiet]).tree.find((r) => r.name === 'Spinner.Update()')!
    expect([spinner.mean, spinner.least, spinner.frames]).toEqual([0.05, 0.1, 1])
  })

  it('orders the tree with each sample under the one it ran in, the costliest first', () => {
    const order = treeOrder(summarize([frame(1, 3)]).tree).map((r) => r.path)
    expect(order).toEqual(['Game', 'Game / Update', 'Game / Update / Spinner.Update()', 'Render', 'Render / Update'])
  })

  it('takes a saved render’s timed frames, and leaves its loading out', () => {
    const frames = [frame(0, 9, { loading: true }), frame(1, 1), frame(2, 1, { timed: true }), frame(3, 1, { timed: true })]
    expect(windowOf(frames, 'timed').map((f) => f.frame)).toEqual([2, 3])
    expect(windowOf(frames, 2).map((f) => f.frame)).toEqual([2, 3])
    expect(summarize(frames).frames).toBe(3)
    expect(() => parseSaved('{"frames": []}')).toThrow(/isn’t a saved Voxear profile/)
    expect(() => parseSaved('{"voxear_profile": 9, "frames": []}')).toThrow(/newer Voxear/)
    expect(parseSaved(JSON.stringify({ voxear_profile: 1, source: 'render', frames })).frames).toHaveLength(4)
  })
})

describe('temporary profiler scopes', () => {
  const rust = 'impl Renderer {\n    pub fn render(&mut self) -> Result<()> {\n        self.draw()\n    }\n}\n'
  const csharp = 'public sealed class Spinner : Behaviour\n{\n\tprotected override void Update()\n\t{\n\t\tSpin();\n\t}\n}\n'

  it('puts a scope at the top of a Rust function, indented as its body', () => {
    const open = rust.indexOf('{', rust.indexOf('fn render'))
    const { edit, added } = toggleScope(rust, open, 'rust', scopeName('rust', 'render', ['Renderer']), '/src/crates/voxear_render/src/lib.rs')
    expect(added).toBe(true)
    const timed = rust.slice(0, edit.from) + edit.insert + rust.slice(edit.to)
    expect(timed).toContain(`{\n        voxear_core::profile_scope!("Renderer::render"); ${MARKER}\n        self.draw()`)
    // Again, and it comes out.
    const again = toggleScope(timed, open, 'rust', 'Renderer::render', '/x.rs')
    expect(again.added).toBe(false)
    expect(timed.slice(0, again.edit.from) + timed.slice(again.edit.to)).toBe(rust)
  })

  it('names the macro through crate inside voxear_core', () => {
    const open = rust.indexOf('{', rust.indexOf('fn render'))
    const { edit } = toggleScope(rust, open, 'rust', 'render', '/Voxear/crates/voxear_core/src/time.rs')
    expect(edit.insert).toContain('crate::profile_scope!("render")')
  })

  it('times a C# method with a using declaration, tabs kept, CRLF kept', () => {
    const crlf = csharp.replace(/\n/g, '\r\n')
    const open = crlf.indexOf('{', crlf.indexOf('Update()'))
    const { edit } = toggleScope(crlf, open, 'csharp', scopeName('csharp', 'Update', ['Hello', 'Spinner']), '/Scripts/Spinner.cs')
    const timed = crlf.slice(0, edit.from) + edit.insert + crlf.slice(edit.to)
    expect(timed).toContain(`\t{\r\n\t\tusing var profilerScope = Voxear.Profiler.Sample("Spinner.Update"); ${MARKER}\r\n\t\tSpin();`)
    expect(removeScopes(timed)).toEqual({ text: crlf, removed: 1 })
  })

  it('gives a second scope in one method a name of its own', () => {
    const text = csharp.replace('\t\tSpin();', `\t\tusing var profilerScope = Voxear.Profiler.Sample("x");\n\t\tSpin();`)
    const open = text.indexOf('{', text.indexOf('Update()'))
    expect(toggleScope(text, open, 'csharp', 'Spinner.Update', '/a.cs').edit.insert).toContain('using var profilerScope2 =')
  })
})

describe('the engine log', () => {
  const line = (number: number, level: LogLine['level'], message: string): LogLine => ({ number, level, message, seconds: 0, frame: number })
  const lines = [line(0, 'info', 'Loaded Day'), line(1, 'warn', 'Slow frame'), line(2, 'error', 'NullReference in Spinner')]

  it('opens a script’s line at the script, and the engine’s own only in its checkout', () => {
    const stack = '   at Hello.Spinner.OnDestroy() in /p/Hello/Scripts/Spinner.cs:line 36\n   at Voxear.Behaviour.Dispatch(Phase phase) in /v/managed/Voxear.Core/Objects/Behaviour.cs:line 299\n'
    const script = { ...line(5, 'info', 'OnDestroy Pyramid'), from: 'script', file: 'crates/voxear_scripting/src/interop.rs', line: 1453, stack }
    expect(lineSource(script, false)).toEqual({ file: '/p/Hello/Scripts/Spinner.cs', line: 36 })
    const engine = { ...line(6, 'warn', 'slow'), from: 'voxear_render', file: 'crates/voxear_render/src/lib.rs', line: 10 }
    expect(lineSource(engine, false)).toBeNull()
    expect(lineSource(engine, true)).toEqual({ file: 'crates/voxear_render/src/lib.rs', line: 10 })
  })

  it('filters by level, as the Console does, and by text', () => {
    expect(shownLines(lines, 'warning', '').map((l) => l.number)).toEqual([1, 2])
    expect(shownLines(lines, 'error', '').map((l) => l.number)).toEqual([2])
    expect(shownLines(lines, 'all', 'spinner').map((l) => l.number)).toEqual([2])
  })
})
