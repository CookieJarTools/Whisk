import { StateEffect, StateField, type EditorState, type Range } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { lensPath, refreshLenses } from '../editor/codeLens'
import { scriptTypes } from './csharp'
import { binaryNote, fieldHint, fieldValues } from './labels'
import { showRows, valueRows } from './rows'
import { answerFor, assetProject, ensure, MAX_SCAN_CHARS } from './store'

/** Reading a big file's types takes a while, so hints follow edits and are read again once typing stops. */
const REBUILD_MS = 300
const rebuildHints = StateEffect.define<null>()

/**
 * After each serialized field of a script, the value the project's scenes, prefabs and assets
 * give it: “4.5 in Player.prefab”, or “Set in 4 assets” when they differ. Click for the list.
 */

class HintWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly typeName: string,
    readonly fieldName: string
  ) {
    super()
  }

  eq(other: HintWidget) {
    return other.text === this.text && other.typeName === this.typeName && other.fieldName === this.fieldName
  }

  toDOM(view: EditorView) {
    const hint = document.createElement('span')
    hint.className = 'cm-asset-hint'
    hint.textContent = this.text
    hint.title = 'Set in scenes, prefabs or assets. Click to see where.'
    hint.addEventListener('mousedown', (e) => {
      e.preventDefault()
      e.stopPropagation()
      const box = hint.getBoundingClientRect()
      showFieldValues(view, this.typeName, this.fieldName, { x: box.left, y: box.bottom + 4 })
    })
    return hint
  }

  ignoreEvent() {
    return true
  }
}

function showFieldValues(view: EditorView, typeName: string, fieldName: string, at: { x: number; y: number }) {
  const project = assetProject()
  const path = view.state.facet(lensPath)
  const answer = answerFor(path)
  const usages = answer?.types.find((t) => t.name === typeName)
  const field = project && scriptTypes(view.state.doc.toString(), project.engine)
    .find((t) => t.name === typeName)
    ?.fields.find((f) => f.name === fieldName)
  if (!project || !answer || !usages || !field) return
  showRows(view, at, `${fieldName} in assets`, valueRows(fieldValues(project.engine, usages, field)), binaryNote(answer))
}

function buildHints(state: EditorState): DecorationSet {
  const project = assetProject()
  const path = state.facet(lensPath)
  if (!project || !/\.cs$/i.test(path) || state.doc.length > MAX_SCAN_CHARS) return Decoration.none
  const types = scriptTypes(state.doc.toString(), project.engine)
  ensure(path, types)
  const answer = answerFor(path)
  if (!answer) return Decoration.none
  const ranges: Range<Decoration>[] = []
  for (const type of types) {
    const usages = answer.types.find((t) => t.name === type.name)
    if (!usages?.usages.length) continue
    for (const field of type.fields) {
      const text = fieldHint(fieldValues(project.engine, usages, field))
      if (!text || field.line > state.doc.lines) continue
      const widget = new HintWidget(text, type.name, field.name)
      ranges.push(Decoration.widget({ widget, side: 1 }).range(state.doc.line(field.line).to))
    }
  }
  return Decoration.set(ranges, true)
}

const hintField = StateField.define<DecorationSet>({
  create: buildHints,
  update(value, tr) {
    if (tr.effects.some((e) => e.is(refreshLenses) || e.is(rebuildHints))) return buildHints(tr.state)
    return tr.docChanged ? value.map(tr.changes) : value
  },
  provide: (field) => EditorView.decorations.from(field)
})

const rebuildAfterTyping = ViewPlugin.fromClass(
  class {
    timer = 0
    constructor(readonly view: EditorView) {}
    update(update: ViewUpdate) {
      if (!update.docChanged) return
      clearTimeout(this.timer)
      this.timer = window.setTimeout(() => this.view.dispatch({ effects: rebuildHints.of(null) }), REBUILD_MS)
    }
    destroy() {
      clearTimeout(this.timer)
    }
  }
)

const hintTheme = EditorView.baseTheme({
  '.cm-asset-hint': {
    marginLeft: '3ch',
    fontSize: '10.5px',
    color: 'var(--text-faint)',
    cursor: 'pointer',
    userSelect: 'none',
    whiteSpace: 'pre'
  },
  '.cm-asset-hint:hover': {
    color: 'var(--accent-hover)',
    textDecoration: 'underline'
  }
})

export const assetHints = [hintField, rebuildAfterTyping, hintTheme]
