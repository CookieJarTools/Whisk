import type { EditorView } from '@codemirror/view'
import { ipc } from '../lib/ipc'
import type { Usage } from '../components/UsagesPopup'
import { lensPath } from '../editor/codeLens'
import { getView } from '../editor/views'
import { scriptTypes, type ScriptType } from './csharp'
import { fieldValues, ownUsages } from './labels'
import { eventRows, usageRows, valueRows } from './rows'
import { assetProject, usagesIn } from './store'

/** Where a symbol is declared: a file, and the 1-based line of its name there. */
export interface Declared {
  path: string
  line: number
}

type Member = { type: ScriptType; member: 'type' | 'field' | 'method' }

/** The type, field or method called `name` declared on `line`, or anywhere in the file without one. */
export function memberAt(types: ScriptType[], name: string, line?: number): Member | null {
  const at = (l: number) => line === undefined || l === line
  for (const type of types) {
    if (type.name === name && at(type.line)) return { type, member: 'type' }
    if (type.fields.some((f) => f.name === name && at(f.line))) return { type, member: 'field' }
    if (type.methods.some((m) => m.name === name && at(m.line))) return { type, member: 'method' }
  }
  return null
}

/**
 * Find Usages' asset usages for the class, serialized field or method named `name` at the cursor:
 * the objects using the class, the values set for the field, the UnityEvents calling the method.
 * `declaredAt` asks the language server where it's declared, when the cursor isn't on the declaration.
 */
export async function assetUsageRows(view: EditorView, name: string, declaredAt: () => Promise<Declared | null>): Promise<Usage[]> {
  const project = assetProject()
  const path = view.state.facet(lensPath)
  if (!project || !/\.cs$/i.test(path)) return []
  const here = view.state.doc.lineAt(view.state.selection.main.head).number
  const onDeclaration = memberAt(scriptTypes(view.state.doc.toString(), project.engine), name, here) !== null
  const target: Declared | { path: string; line?: number } = onDeclaration ? { path, line: here } : ((await declaredAt()) ?? { path })
  if (!/\.cs$/i.test(target.path)) return []
  const text = getView(target.path)?.state.doc.toString() ?? (await ipc.readText(target.path).catch(() => ''))
  const found = await usagesIn(target.path, text)
  const member = found && memberAt(found.types, name, target.line)
  const usages = member && found.answer.types.find((t) => t.name === member.type.name)
  if (!member || !usages) return []
  if (member.member === 'type') return usageRows(ownUsages(usages))
  if (member.member === 'method') return eventRows(usages.events.filter((e) => e.method === name))
  const field = member.type.fields.find((f) => f.name === name && (target.line === undefined || f.line === target.line))
  return field ? valueRows(fieldValues(project.engine, usages, field)) : []
}
