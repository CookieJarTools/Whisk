import type { IdePlugin, SymbolInfo } from '../plugins/api'
import { getView } from '../editor/views'
import { useStore } from '../store/store'
import { binaryNote, classLabel, methodLabel, ownUsages } from './labels'
import { belowLine, eventRows, showRows, usageRows } from './rows'
import { isScriptPath, typeUsages } from './store'

/**
 * Lenses for asset usages, like Rider's Unity usages: “Used in 3 scenes, 5 prefabs” above a
 * script's class, and “Called in 1 prefab” above a method a UnityEvent calls. Each lists them.
 */

const toast = (message: string) => useStore.getState().toast(message)

const BINARY =
  'This project saves its scenes and prefabs in binary, which Whisk can’t read. To see where scripts are used, set Asset Serialization to Force Text in Unity, under Edit › Project Settings › Editor.'

const eventsOf = (path: string, owner: string | undefined, method: string) =>
  (owner ? typeUsages(path, owner)?.type.events : undefined)?.filter((e) => e.method === method) ?? []

function show(symbol: SymbolInfo, title: string, rows: ReturnType<typeof usageRows>, note?: string) {
  const view = getView(symbol.path)
  if (view) showRows(view, belowLine(view, symbol.startLine), title, rows, note)
}

function showTypeUsages(symbol: SymbolInfo) {
  const found = typeUsages(symbol.path, symbol.name)
  if (!found) return
  if (found.answer.serialization === 'binary') return toast(BINARY)
  const own = ownUsages(found.type)
  if (own.length === 0) return toast(`${symbol.name} isn’t on any object in a scene or prefab, nor in an asset.`)
  show(symbol, `${symbol.name} in assets`, usageRows(own), binaryNote(found.answer))
}

function showEventUsages(symbol: SymbolInfo) {
  const owner = symbol.containers.at(-1)
  const events = eventsOf(symbol.path, owner, symbol.name)
  const found = owner ? typeUsages(symbol.path, owner) : null
  if (events.length) show(symbol, `UnityEvents calling ${symbol.name}`, eventRows(events), found ? binaryNote(found.answer) : undefined)
}

export const assetUsagesPlugin: IdePlugin = {
  id: 'whisk.assetUsages',
  name: 'Asset usages',
  activate(ctx) {
    ctx.registerSymbolAction({
      id: 'asset-usages',
      label: 'Asset usages',
      title: 'Show where scenes, prefabs and assets use this',
      kinds: ['class', 'struct', 'record'],
      when: (s) => isScriptPath(s.path),
      labelFor: (s) => {
        const found = typeUsages(s.path, s.name)
        return found ? classLabel(found.type, found.answer) : null
      },
      run: (symbol) => showTypeUsages(symbol)
    })
    ctx.registerSymbolAction({
      id: 'event-usages',
      label: 'UnityEvents',
      title: 'Show the UnityEvents that call this',
      kinds: ['method'],
      when: (s) => isScriptPath(s.path),
      labelFor: (s) => methodLabel(eventsOf(s.path, s.containers.at(-1), s.name)),
      run: (symbol) => showEventUsages(symbol)
    })
  }
}
