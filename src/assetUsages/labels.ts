import type { AssetEventUsage, AssetField, AssetUsage, AssetUsagesAnswer, TypeAssetUsages } from '../lib/ipc'
import { baseName } from '../lib/paths'
import { sameField, type Engine, type ScriptField } from './csharp'

/** How the lenses and hints put asset usages into words. */

const HINT_VALUE_CHARS = 40

const KINDS: [AssetUsage['kind'], string, string][] = [
  ['scene', 'scene', 'scenes'],
  ['prefab', 'prefab', 'prefabs'],
  ['asset', 'asset', 'assets']
]

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** “3 scenes, 5 prefabs”: the files, by kind. */
export function countByKind(items: { path: string; kind: AssetUsage['kind'] }[]): string {
  const files = new Map<string, AssetUsage['kind']>()
  for (const item of items) files.set(item.path, item.kind)
  const kinds = [...files.values()]
  return KINDS.map(([kind, one, many]) => ({ count: kinds.filter((k) => k === kind).length, one, many }))
    .filter((k) => k.count > 0)
    .map((k) => plural(k.count, k.one, k.many))
    .join(', ')
}

/** Where the type itself is used: on objects, or changed by prefab instances. Subclasses' uses only give field values. */
export const ownUsages = (type: TypeAssetUsages) => type.usages.filter((u) => u.how !== 'derived')

/** The class lens: “Used in 3 scenes, 5 prefabs”, or null when there's nothing worth saying. */
export function classLabel(type: TypeAssetUsages, answer: AssetUsagesAnswer): string | null {
  if (answer.serialization === 'binary') return type.script ? 'Assets are binary' : null
  const own = ownUsages(type)
  if (own.length === 0) return type.script ? 'Not used in any asset' : null
  return `Used in ${countByKind(own)}`
}

/** The method lens, for methods UnityEvents call: “Called in 1 scene”. */
export function methodLabel(events: AssetEventUsage[]): string | null {
  return events.length ? `Called in ${countByKind(events)}` : null
}

export interface FieldValue {
  usage: AssetUsage
  field: AssetField
}

/** Every value the assets give a field, from the type's own uses and its subclasses'. */
export function fieldValues(engine: Engine, type: TypeAssetUsages, field: ScriptField): FieldValue[] {
  const values: FieldValue[] = []
  for (const usage of type.usages) {
    for (const written of usage.fields) if (sameField(engine, field, written.name)) values.push({ usage, field: written })
  }
  return values
}

function clip(text: string, max = HINT_VALUE_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/** The hint after a field: its value and where, “Set in 4 assets” when they differ, or null when no asset sets it. */
export function fieldHint(values: FieldValue[]): string | null {
  if (values.length === 0) return null
  const files = new Set(values.map((v) => v.usage.path))
  const distinct = new Set(values.map((v) => v.field.value))
  const where = files.size === 1 ? baseName(values[0].usage.path) : `${files.size} assets`
  if (distinct.size === 1) return `${clip(values[0].field.value)} in ${where}`
  return files.size === 1 ? `Set ${values.length} ways in ${where}` : `Set in ${where}`
}

/** One row of a list of usages: the object, and how it uses the type. */
export function usageText(usage: AssetUsage): string {
  const object = usage.object || baseName(usage.path)
  if (usage.how === 'derived') return `${object} (${usage.script})`
  if (usage.how === 'instance') return `${object} (prefab instance)`
  return object
}

export function valueText(value: FieldValue): string {
  return `${usageText(value.usage)}: ${value.field.name} = ${value.field.value}`
}

export function eventText(event: AssetEventUsage): string {
  return `${event.object || baseName(event.path)} calls ${event.method}()`
}

/** Said above a list of usages when some of the project's assets couldn't be read. */
export function binaryNote(answer: AssetUsagesAnswer): string | undefined {
  if (answer.binary === 0) return undefined
  return `${plural(answer.binary, 'binary scene or prefab', 'binary scenes and prefabs')} not searched`
}
