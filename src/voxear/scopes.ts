/**
 * Temporary profiler scopes: one click times a method or function in the
 * Profiler, and one command takes them all out again. Each is a single line
 * at the top of the body, marked so it can be found and removed:
 *
 *   Rust  `voxear_core::profile_scope!("Renderer::render"); // temporary profiler scope`
 *   C#    `using var profilerScope = Voxear.Profiler.Sample("Spinner.Update"); // temporary profiler scope`
 */

export const MARKER = '// temporary profiler scope'

export type ScopeLanguage = 'rust' | 'csharp'

export function scopeLanguage(path: string): ScopeLanguage | null {
  if (path.endsWith('.rs')) return 'rust'
  if (path.endsWith('.cs')) return 'csharp'
  return null
}

/** The sample's name: the method with the type it's in, as the Profiler lists scripts' callbacks. */
export function scopeName(language: ScopeLanguage, name: string, containers: string[]): string {
  const owner = containers.filter(Boolean).pop()
  if (!owner) return name
  return language === 'rust' ? `${owner}::${name}` : `${owner}.${name}`
}

/** The macro's path: the crate that defines it names it through `crate`. */
function rustMacro(path: string): string {
  return /[\\/]voxear_core[\\/]src[\\/]/.test(path) ? 'crate::profile_scope!' : 'voxear_core::profile_scope!'
}

export function scopeLine(language: ScopeLanguage, name: string, path: string, variable = 'profilerScope'): string {
  const quoted = JSON.stringify(name)
  return language === 'rust' ? `${rustMacro(path)}(${quoted}); ${MARKER}` : `using var ${variable} = Voxear.Profiler.Sample(${quoted}); ${MARKER}`
}

export interface ScopeEdit {
  from: number
  to: number
  insert: string
}

/**
 * Times the body whose `{` is at `open` in `text`, or untimes it when its first line is a temporary scope already:
 * the edit to make, and whether it adds or takes away.
 */
export function toggleScope(text: string, open: number, language: ScopeLanguage, name: string, path: string): { edit: ScopeEdit; added: boolean } {
  const lineStart = text.lastIndexOf('\n', open) + 1
  const headerIndent = /^[ \t]*/.exec(text.slice(lineStart))![0]
  const afterBrace = text.indexOf('\n', open)
  // A body on one line has nowhere to put a line of its own.
  if (afterBrace < 0) return { edit: { from: open + 1, to: open + 1, insert: '' }, added: false }
  const nextStart = afterBrace + 1
  const nextEnd = text.indexOf('\n', nextStart) < 0 ? text.length : text.indexOf('\n', nextStart)
  const next = text.slice(nextStart, nextEnd)
  if (next.trimEnd().endsWith(MARKER)) return { edit: { from: afterBrace, to: nextEnd, insert: '' }, added: false }
  const bodyIndent = /^[ \t]*/.exec(next)![0]
  const unit = headerIndent.includes('\t') || (!headerIndent && text.includes('\n\t')) ? '\t' : '    '
  const indent = bodyIndent.length > headerIndent.length ? bodyIndent : headerIndent + unit
  // A second scope in one C# method needs a name of its own.
  const body = text.slice(open, findClose(text, open))
  let variable = 'profilerScope'
  for (let n = 2; new RegExp(`\\b${variable}\\b`).test(body); n++) variable = `profilerScope${n}`
  // Keep the file's line ends: the new line goes before the brace's, with one of its own.
  const crlf = text[afterBrace - 1] === '\r'
  const at = crlf ? afterBrace - 1 : afterBrace
  return { edit: { from: at, to: at, insert: `${crlf ? '\r\n' : '\n'}${indent}${scopeLine(language, name, path, variable)}` }, added: true }
}

/** The `}` matching the `{` at `open`, skipping strings and comments only roughly; the end of the text if none. */
function findClose(text: string, open: number): number {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}' && --depth === 0) return i
  }
  return text.length
}

/** The text with every temporary scope taken out, and how many there were. */
export function removeScopes(text: string): { text: string; removed: number } {
  let removed = 0
  const kept = text.split('\n').filter((line) => {
    const scope = line.trimEnd().endsWith(MARKER)
    if (scope) removed++
    return !scope
  })
  return { text: kept.join('\n'), removed }
}
