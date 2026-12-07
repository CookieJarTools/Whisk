/**
 * Development only: runs Whisk in a plain browser (http://localhost:1420/preview.html)
 * with a stand-in backend and a small sample project, so the interface can be
 * checked without the desktop app. Not part of the built app.
 */
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { textAfter } from '../editor/replacePicks'

const SEP = '\\'
const ROOT = `C:${SEP}Sample`
const at = (name: string) => ROOT + SEP + name

const files: Record<string, string> = {
  [at('Player.cs')]: [
    'using System;',
    'using UnityEngine;',
    '',
    'namespace Sample',
    '{',
    '    public class Player : MonoBehaviour',
    '    {',
    '        [SerializeField] private float speed = 4f;',
    '        private int health = 100;',
    '',
    '        private void Update()',
    '        {',
    '            var input = new Vector3(Input.GetAxis("Horizontal"), 0, Input.GetAxis("Vertical"));',
    '            transform.position += input * speed * Time.deltaTime;',
    '            if (health <= 0)',
    '            {',
    '                Die();',
    '            }',
    '        }',
    '',
    ...Array.from({ length: 30 }, (_, i) => `        // filler line ${i + 1}`),
    '',
    '        public void TakeDamage(int amount)',
    '        {',
    '            health -= amount;',
    '            Debug.Log($"Took {amount}");',
    '        }',
    '',
    '        private void Die()',
    '        {',
    '            Destroy(gameObject);',
    '        }',
    '    }',
    '}',
    ''
  ].join('\n'),
  [at('README.md')]: '# Sample\n\nA sample project for the preview.\n',
  [at('tools.py')]: 'def main():\n    for i in range(3):\n        print(i)\n\n\nif __name__ == "__main__":\n    main()\n',
  [at(`Scripts${SEP}Enemy.cs`)]: 'using UnityEngine;\n\npublic class Enemy : MonoBehaviour\n{\n}\n',
  [at(`Scripts${SEP}Enemy.cs.meta`)]: 'fileFormatVersion: 2\nguid: 5f1c0a7e2b9d4e3fa1c2d3e4f5a6b7c8\n',
  [at('Scripts.meta')]: 'fileFormatVersion: 2\nguid: 0a1b2c3d4e5f60718293a4b5c6d7e8f9\n'
}

/** Folders made in the preview that hold no files yet; others are seen from the files' paths. */
const dirs = new Set<string>()

const isUnder = (p: string, dir: string) => p === dir || p.startsWith(dir + SEP)
const exists = (p: string) => [...Object.keys(files), ...dirs].some((f) => isUnder(f, p))

/** A file's version for the stand-in: its length and a hash of its text. */
function versionOf(path: string) {
  let hash = 0
  for (const ch of files[path] ?? '') hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) | 0
  const hex = (hash >>> 0).toString(16)
  return { stamp: `${(files[path] ?? '').length}:${hex}`, hash: hex }
}

/** For trying the preview by hand: another program changing or deleting a file, as `whiskDisk.write(path, text)`. */
;(window as unknown as { whiskDisk: object }).whiskDisk = {
  files,
  write: (path: string, text: string) => void (files[path] = text),
  remove: (path: string) => void delete files[path]
}

interface SampleSearch {
  query: string
  caseSensitive: boolean
  wholeWord: boolean
  regex: boolean
}

/** Find and Replace in Files over the sample's files, with JavaScript's regular expressions standing in for Rust's. */
function sampleRegex(o: SampleSearch) {
  let source = o.regex ? o.query : o.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (o.wholeWord) source = `\\b(?:${source})\\b`
  return new RegExp(source, o.caseSensitive ? 'g' : 'gi')
}

function sampleReplacements(text: string, o: SampleSearch, replacement: string) {
  const re = sampleRegex(o)
  return text.split('\n').flatMap((raw, i) => {
    const line = raw.replace(/\r$/, '')
    return [...line.matchAll(re)]
      .filter((m) => m[0])
      .map((m) => ({
        line: i + 1,
        col: m.index,
        len: m[0].length,
        before: line.slice(0, m.index).trimStart(),
        found: m[0],
        after: line.slice(m.index + m[0].length).trimEnd(),
        replacement: o.regex ? m[0].replace(new RegExp(re.source, re.flags.replace('g', '')), replacement) : replacement
      }))
  })
}

function listDir(path: string) {
  const prefix = path.endsWith(SEP) ? path : path + SEP
  const out = new Map<string, { name: string; path: string; is_dir: boolean }>()
  for (const f of [...Object.keys(files), ...dirs]) {
    if (!f.startsWith(prefix)) continue
    const rest = f.slice(prefix.length)
    const name = rest.split(SEP)[0]
    const isDir = rest.includes(SEP) || dirs.has(f)
    if (name && (isDir || !out.has(name))) out.set(name, { name, path: prefix + name, is_dir: isDir })
  }
  return [...out.values()].sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()))
}

/** Moves everything at or under `from` to `to`. */
function moveTree(from: string, to: string) {
  const moved = (p: string) => (isUnder(p, from) ? to + p.slice(from.length) : p)
  for (const p of Object.keys(files).filter((f) => isUnder(f, from))) {
    const text = files[p]
    delete files[p]
    files[moved(p)] = text
  }
  for (const d of [...dirs].filter((f) => isUnder(f, from))) {
    dirs.delete(d)
    dirs.add(moved(d))
  }
}

function removeTree(path: string) {
  for (const p of Object.keys(files).filter((f) => isUnder(f, path))) delete files[p]
  for (const d of [...dirs].filter((f) => isUnder(f, path))) dirs.delete(d)
}

const handlers: Record<string, (args: any) => unknown> = {
  list_dir: (a) => listDir(a.path),
  read_text: (a) => files[a.path] ?? '',
  write_text: (a) => void (files[a.path] = a.content),
  read_file: (a) => {
    if (files[a.path] === undefined) throw `Can't open ${a.path}: not found`
    return { text: files[a.path], bom: false, version: versionOf(a.path) }
  },
  write_file: (a) => {
    if (a.expected !== null && files[a.path] === undefined) throw { kind: 'deleted', message: `${a.path} was deleted on disk` }
    if (a.expected !== null && versionOf(a.path).hash !== a.expected) throw { kind: 'changed', message: `${a.path} changed on disk since Whisk read it` }
    files[a.path] = a.content
    return versionOf(a.path)
  },
  disk_stamps: (a) => a.paths.map((p: string) => (files[p] === undefined ? null : versionOf(p).stamp)),
  create_entry: (a) => {
    if (exists(a.path)) throw `${a.path.split(SEP).pop()} already exists`
    if (a.isDir) dirs.add(a.path)
    else files[a.path] = ''
  },
  move_entry: (a: { from: string; to: string }) => {
    if (!exists(a.from)) throw `${a.from.split(SEP).pop()} isn't there any more`
    if (exists(a.to) && a.from.toLowerCase() !== a.to.toLowerCase()) throw `${a.to.split(SEP).pop()} already exists there`
    const meta = files[a.from + '.meta'] !== undefined
    moveTree(a.from, a.to)
    if (meta) moveTree(a.from + '.meta', a.to + '.meta')
    return { from: a.from, to: a.to, meta }
  },
  trash_entries: (a: { paths: string[] }) => {
    const gone = a.paths.flatMap((p) => [p, p + '.meta']).filter(exists)
    gone.forEach(removeTree)
    return gone
  },
  reveal_path: () => undefined,
  path_state: (a) => (files[a.path] !== undefined || a.path === ROOT || Object.keys(files).some((f) => f.startsWith(a.path + SEP)) ? 'used' : 'missing'),
  list_files: () => Object.keys(files),
  find_type_definitions: () => [],
  search_project: ({ options: o }) => {
    const matches = Object.entries(files).flatMap(([path, text]) =>
      sampleReplacements(text, o, '').map((m) => ({ path, line: m.line, col: m.col, len: m.len, text: text.split('\n')[m.line - 1] }))
    )
    return { matches, filesWithMatches: new Set(matches.map((m) => m.path)).size, truncated: false }
  },
  replace_preview: ({ options: o, replacement, editors }) => ({
    files: Object.entries(files)
      .map(([path, text]) => {
        const editor = editors.find((e: { path: string }) => e.path === path)
        return { path, hash: editor ? null : versionOf(path).hash, matches: sampleReplacements(editor?.text ?? text, o, replacement) }
      })
      .filter((f) => f.matches.length),
    truncated: false
  }),
  replace_in_files: ({ options: o, replacement, files: chosen }) =>
    chosen.map((c: { path: string; hash: string; picked: number[] }) => {
      if (files[c.path] === undefined) return { path: c.path, replaced: 0, leftOut: 'was deleted since the preview' }
      if (versionOf(c.path).hash !== c.hash) return { path: c.path, replaced: 0, leftOut: 'changed on disk since the preview' }
      files[c.path] = textAfter(files[c.path], sampleReplacements(files[c.path], o, replacement), c.picked)
      return { path: c.path, replaced: c.picked.length, leftOut: null }
    }),
  index_symbols: () => [],
  which_program: () => null,
  plugins_dir: () => 'C:/Users/preview/.whisk/plugins',
  startup_args: () => ({ folder: null, files: [] }),
  paste_text: () =>
    files[at('Player.cs')].replace('speed = 4f', 'speed = 6f').replace('health -= amount;', 'health = Math.Max(0, health - amount);'),
  list_releases: () => [],
  check_update: () => null
}

// A pretend repository: Player.cs has changes since the last commit, tools.py is new.
const committedPlayer = files[at('Player.cs')]
  .replace('speed = 4f', 'speed = 3f')
  .replace('            Debug.Log($"Took {amount}");\n', '')
  .replace('        private int health = 100;\n', '        private int health = 100;\n        private int armour;\n')
const H = 'f7a5e68b1da339f36ec3ad2449aa288ca0336dd1'
handlers.git = ({ args }: { args: string[] }) => {
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' })
  switch (args[0]) {
    case 'rev-parse':
      return ok('C:/Sample\n')
    case 'status':
      return ok(
        [
          `# branch.oid ${H}`,
          '# branch.head main',
          '# branch.upstream origin/main',
          '# branch.ab +1 -0',
          `1 .M N... 100644 100644 100644 ${H} ${H} Player.cs`,
          '? tools.py',
          ''
        ].join('\0')
      )
    case 'show':
      return args[1] === 'HEAD:Player.cs' ? ok(committedPlayer) : { code: 128, stdout: '', stderr: 'fatal: path not in HEAD' }
    case 'branch':
      return ok('*main\n feature/inventory\n')
    case 'blame': {
      const lines = files[at('Player.cs')].split('\n')
      return ok(
        lines
          .map((text, i) => {
            const old = i % 7 < 4
            const hash = old ? H : 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
            return [
              `${hash} ${i + 1} ${i + 1} 1`,
              `author ${old ? 'Joseph Cook' : 'Sam Lee'}`,
              `author-time ${old ? 1760000000 : 1790000000}`,
              `summary ${old ? 'First pass at the player' : 'Tune movement'}`,
              `\t${text}`
            ].join('\n')
          })
          .join('\n')
      )
    }
    default:
      return ok('')
  }
}

// A pretend shell: echoes what's typed and answers each line with a prompt.
let nextPty = 1
const prompt = `\x1b[32mPS\x1b[0m ${ROOT}> `
const ptyEmit = (id: number, data: string) => void import('@tauri-apps/api/event').then(({ emit }) => emit('pty-output', { id, data }))
handlers.pty_spawn = (a: { program: string | null; args: string[] }) => {
  const id = nextPty++
  const banner = a.program ? `\x1b[90m> ${a.program} ${a.args.join(' ')}\x1b[0m\r\n` : `PowerShell 7.5.0 (preview stand-in)\r\n\r\n${prompt}`
  setTimeout(() => ptyEmit(id, banner), 50)
  return id
}
handlers.pty_write = (a: { id: number; data: string }) => ptyEmit(a.id, a.data === '\r' ? `\r\n${prompt}` : a.data)

// It's a Unity project too, so the Unity set-up banner shows.
files[at(`ProjectSettings${SEP}ProjectVersion.txt`)] = 'm_EditorVersion: 6000.4.4f1\n'
files[at(`Assets${SEP}Readme.txt`)] = 'Assets\n'
handlers.bundled_path = (a: { name: string }) => `C:${SEP}Program Files${SEP}Whisk${SEP}${a.name}`
handlers.copy_dir = (a: { to: string }) => void (files[a.to + SEP + 'package.json'] = JSON.stringify({ version: '1.0.0' }))

// A runnable app, a test project and npm scripts, so the run widget and Tests view have something to show.
files[at('Sample.csproj')] = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>'
files[at('Sample.Tests.csproj')] = '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /></ItemGroup></Project>'
files[at('package.json')] = JSON.stringify({ scripts: { dev: 'vite', build: 'vite build' } })
const TEMP = `C:${SEP}Temp${SEP}whisk`
handlers.write_temp = (a: { name: string }) => TEMP + SEP + a.name
handlers.list_dir = (a: { path: string }) =>
  a.path.startsWith(TEMP) ? [{ name: 'whisk_net10.0.trx', path: a.path + SEP + 'whisk_net10.0.trx', is_dir: false }] : listDir(a.path)
const readFile = handlers.read_text
handlers.read_text = (a: { path: string }) => (a.path.endsWith('.trx') ? import('../tests/fixtures/xunit.trx?raw').then((m) => m.default) : readFile(a))
handlers.run_command = (a: { id: number; commandLine: string }) => {
  const build = a.commandLine.startsWith('dotnet build') || a.commandLine.startsWith('dotnet msbuild')
  const lines = a.commandLine.startsWith('dotnet msbuild')
    ? [`${ROOT}${SEP}bin${SEP}Debug${SEP}net10.0${SEP}Sample.dll`]
    : build
      ? ['  Sample -> bin/Debug/net10.0/Sample.dll']
      : ['  Determining projects to restore...', '  Calc.Tests -> bin/Debug/net10.0/Calc.Tests.dll', 'Failed!  - Failed: 1, Passed: 3, Skipped: 1']
  void import('@tauri-apps/api/event').then(async ({ emit }) => {
    for (const line of lines) await emit('install-output', { id: a.id, line })
    setTimeout(() => void emit('install-exit', { id: a.id, code: build ? 0 : 1 }), 300)
  })
}

// A pretend debug adapter: stops at the first breakpoint in Player.cs with a few variables.
handlers.which_program = (a: { program: string }) => (a.program === 'netcoredbg' ? 'C:/tools/netcoredbg.exe' : null)
const dapEmit = (message: object) =>
  void import('@tauri-apps/api/event').then(({ emit }) => emit('lsp-message', { id: 99, message: JSON.stringify(message) }))
let dapSeq = 1
handlers.lsp_start = (a: { command: string }) => (a.command.includes('netcoredbg') ? 99 : 1)
handlers.lsp_send = (a: { id: number; message: string }) => {
  if (a.id !== 99) return
  const req = JSON.parse(a.message)
  const reply = (body: object = {}) => dapEmit({ seq: dapSeq++, type: 'response', request_seq: req.seq, command: req.command, success: true, body })
  const event = (name: string, body: object = {}) => dapEmit({ seq: dapSeq++, type: 'event', event: name, body })
  const line = 13
  switch (req.command) {
    case 'initialize':
      event('initialized')
      return reply({
        supportsConfigurationDoneRequest: true,
        supportsConditionalBreakpoints: true,
        exceptionBreakpointFilters: [
          { filter: 'user-unhandled', label: 'user-unhandled' },
          { filter: 'all', label: 'all' }
        ]
      })
    case 'setBreakpoints':
      return reply({ breakpoints: req.arguments.breakpoints.map((b: { line: number }, i: number) => ({ id: i + 1, verified: true, line: b.line })) })
    case 'configurationDone':
      reply()
      event('output', { category: 'stdout', output: 'Player spawned\n' })
      setTimeout(() => event('stopped', { reason: 'breakpoint', threadId: 1 }), 400)
      return
    case 'threads':
      return reply({ threads: [{ id: 1, name: 'Main Thread' }] })
    case 'stackTrace':
      return reply({
        stackFrames: [
          { id: 1, name: 'Sample.Player.Update()', line, column: 13, source: { path: at('Player.cs') } },
          { id: 2, name: 'UnityEngine.PlayerLoop.Run()', line: 0, column: 0 }
        ]
      })
    case 'scopes':
      return reply({ scopes: [{ name: 'Locals', variablesReference: 10 }] })
    case 'variables': {
      const ref = req.arguments.variablesReference
      const kids: Record<number, object[]> = {
        10: [
          { name: 'this', value: '{Sample.Player}', type: 'Sample.Player', variablesReference: 11 },
          { name: 'input', value: '{(0.0, 0.0, 1.0)}', type: 'UnityEngine.Vector3', variablesReference: 0 }
        ],
        11: [
          { name: 'speed', value: '4', type: 'float', variablesReference: 0 },
          { name: 'health', value: '100', type: 'int', variablesReference: 0 },
          { name: 'name', value: '"Ranged(Clone)"', type: 'string', variablesReference: 0 },
          { name: 'team', value: '{Heirloom.Combat.Team}', type: 'Heirloom.Combat.Team', variablesReference: 12 },
          { name: 'grudges', value: 'null', type: 'List<Combatant>', variablesReference: 0 },
          { name: 'isActiveAndEnabled', value: 'true', type: 'bool', variablesReference: 0 },
          // Enough members to need scrolling, like a real Unity component.
          ...Array.from({ length: 30 }, (_, i) => ({ name: `field${i}`, value: String(i), type: 'int', variablesReference: 0 }))
        ],
        12: [
          { name: 'Id', value: '2', type: 'int', variablesReference: 0 },
          { name: 'Name', value: '"Raiders"', type: 'string', variablesReference: 0 }
        ]
      }
      return reply({ variables: kids[ref] ?? [] })
    }
    case 'evaluate':
      return req.arguments.expression === 'health'
        ? reply({ result: '100', type: 'int', variablesReference: 0 })
        : reply({ result: '{Ranged(Clone) (Heirloom.Combat.Combatant)}', type: 'Heirloom.Combat.Combatant', variablesReference: 11 })
    case 'disconnect':
      reply()
      return event('terminated')
    default:
      return reply()
  }
}

/** Lets later features add their own stand-in commands. */
export function mockCommand(name: string, handler: (args: any) => unknown) {
  handlers[name] = handler
}

// preview.html?voxear: a Voxear project with a game running on it.
if (new URLSearchParams(location.search).has('voxear')) (await import('./voxearPreview')).addVoxearPreview(handlers, files, at, SEP)

mockIPC((cmd, args) => (handlers[cmd] ? handlers[cmd](args) : null), { shouldMockEvents: true })
mockWindows('main')

localStorage.setItem('whisk.root', JSON.stringify(ROOT))
localStorage.setItem(
  `whisk.session.${ROOT.split(SEP).join('/').toLowerCase()}`,
  JSON.stringify({
    tabs: [
      { path: at('Player.cs'), line: 40, col: 0 },
      { path: at('tools.py'), line: 1, col: 0, pane: 1 }
    ],
    active: at('Player.cs')
  })
)

await import('../main')
const { useStore } = await import('../store/store')
const { allActions } = await import('../keymap/keymap')
const { getView } = await import('../editor/views')
const { useRun } = await import('../run/store')
const { useDebug } = await import('../debug/session')
// For poking at the interface from the browser console: __preview.run('git.blame').
;(window as any).__preview = { files, ROOT, at, useStore, useRun, useDebug, getView, run: (id: string) => allActions().find((a) => a.id === id)?.run() }
