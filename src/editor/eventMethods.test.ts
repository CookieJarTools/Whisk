import { describe, expect, it } from 'vitest'
import { EditorState, type TransactionSpec } from '@codemirror/state'
import { indentUnit } from '@codemirror/language'
import { CompletionContext, type CompletionResult } from '@codemirror/autocomplete'
import { baseTypes, declaredMethods, eventStub, eventsOf, findBase, missingEvents, parseTypeRef, signature, type Engine } from './eventMethods'
import { calledByEngineAt, eventInsertion, eventMethods, scriptAtCursor } from './eventMethodsExtension'
import { braceFlavor, scopeField } from './scopes'
import { UNITY } from '../unity/messages'
import { VOXEAR } from '../voxear/events'

const PLAYER = `using UnityEngine;

namespace Game
{
	public class Player : MonoBehaviour, ISerializationCallbackReceiver
	{
		[SerializeField]
		private float speed = Mathf.Max(1f, 2f);

		[Range(0, 1)] public float volume;

		private void Start()
		{
			Debug.Log("Update(");
		}

		void Update() { Move(); }

		private void Move()
		{
			var list = new List<int>();
		}

		public int Count => Compute();

		public Player() : base()
		{
		}

		private T Get<T>(string key) where T : Component => GetComponent<T>();

		// private void OnDisable() {}
		/* void Awake() {} */
	}
}
`

const SPINNER = `using Voxear;

namespace Hello;

public sealed class Spinner : Behaviour {
    protected override void Update() {
        Obj.Rotate(1f);
    }

}
`

const eventsFor = (engine: Engine, header: string) => {
  const resolved = baseTypes(header)
    .map((ref) => findBase(engine, ref))
    .find(Boolean)
  return resolved ? eventsOf(engine, resolved) : []
}

const body = (text: string, className: string) => {
  const open = text.indexOf('{', text.indexOf(`class ${className}`))
  return [open + 1, text.lastIndexOf('}', text.lastIndexOf('}') - 1)] as const
}

describe('script classes', () => {
  it('reads the bases a class header names', () => {
    expect(baseTypes('public class Player : MonoBehaviour, ISerializationCallbackReceiver')).toEqual([
      { name: 'MonoBehaviour', args: [] },
      { name: 'ISerializationCallbackReceiver', args: [] }
    ])
    expect(baseTypes('public sealed class TowerInspector : Voxear.BehaviourInspector<Tower>')).toEqual([{ name: 'BehaviourInspector', args: ['Tower'] }])
    expect(baseTypes('class Pool<T> : global::UnityEngine.MonoBehaviour where T : Component, new()')).toEqual([{ name: 'MonoBehaviour', args: [] }])
    expect(baseTypes('public class StepDrawer : AttributeDrawer<StepAttribute, Dictionary<string, int>>')).toEqual([
      { name: 'AttributeDrawer', args: ['StepAttribute', 'Dictionary<string, int>'] }
    ])
    expect(baseTypes('public class Plain')).toEqual([])
    expect(parseTypeRef('List<int>?')).toEqual({ name: 'List', args: ['int'] })
  })

  it('knows the engine bases, and the engine classes that come from them', () => {
    expect(findBase(UNITY, { name: 'MonoBehaviour', args: [] })?.base.name).toBe('MonoBehaviour')
    expect(findBase(UNITY, { name: 'Button', args: [] })?.base.name).toBe('UIBehaviour')
    expect(findBase(UNITY, { name: 'Behaviour', args: [] })).toBeNull()
    expect(findBase(VOXEAR, { name: 'Behaviour', args: [] })?.base.name).toBe('Behaviour')
    expect(findBase(VOXEAR, { name: 'IInstance', args: [] })).toBeNull()
  })

  it('gathers events through the bases, the nearest one’s first', () => {
    const editor = eventsFor(UNITY, 'class LevelEditor : Editor').map((e) => e.name)
    expect(editor).toContain('OnInspectorGUI')
    expect(editor).toContain('OnEnable')
    const button = eventsFor(UNITY, 'class FancyButton : Button')
    expect(button.find((e) => e.name === 'OnEnable')?.override).toBe('protected')
    expect(button.find((e) => e.name === 'Update')?.override).toBeUndefined()
    expect(button.filter((e) => e.name === 'Awake')).toHaveLength(1)
    const window = eventsFor(VOXEAR, 'class EnemyCount : SideBarItem').map((e) => e.name)
    expect(window).toEqual(['Build', 'Update', 'Closed'])
  })

  it('fills in a generic base’s type arguments', () => {
    const tower = eventsFor(VOXEAR, 'class TowerInspector : BehaviourInspector<Tower>')
    expect(tower.map(signature)).toEqual([
      'protected override void Refresh(Tower behaviour)',
      'protected override void Draw(Tower behaviour, UiDocument ui)',
      'protected override void Build(UiElement root)'
    ])
    expect(eventsFor(VOXEAR, 'class HealthDrawer : ValueDrawer<Health>').map(signature)).toContain('protected override Health Draw(Health value, UiDocument ui)')
    expect(eventsFor(VOXEAR, 'class StepDrawer : AttributeDrawer<StepAttribute, int>').map(signature)).toContain('protected override void Refresh(int value)')
    expect(eventsFor(VOXEAR, 'class NoteDrawer : AttributeDrawer<NoteAttribute>').map(signature)).toContain('protected override object? Draw(object? value, UiDocument ui)')
  })

  it('finds the methods a class declares, and not calls, initialisers, attributes or comments', () => {
    const [from, to] = body(PLAYER, 'Player')
    const declared = declaredMethods(PLAYER, from, to)
    expect(declared.map((d) => d.name)).toEqual(['Start', 'Update', 'Move', 'Player', 'Get'])
    const update = declared[1]
    expect(PLAYER.slice(update.nameFrom, update.nameTo)).toBe('Update')
    expect(PLAYER.slice(update.from, update.to)).toBe('void Update()')
    expect(PLAYER.slice(declared[0].from, declared[0].to)).toBe('private void Start()')
  })

  it('lists the events a class doesn’t declare yet', () => {
    const [from, to] = body(PLAYER, 'Player')
    const missing = missingEvents(eventsFor(UNITY, 'class Player : MonoBehaviour'), declaredMethods(PLAYER, from, to)).map((e) => e.name)
    expect(missing.slice(0, 4)).toEqual(['Awake', 'OnEnable', 'FixedUpdate', 'LateUpdate'])
    expect(missing).not.toContain('Start')
    expect(missing).not.toContain('Update')
  })
})

describe('event method stubs', () => {
  const update = UNITY.bases[0].events.find((e) => e.name === 'Update')!

  it('writes a Unity message as a private method, in the file’s brace style', () => {
    const allman = eventStub(update, { indent: '\t', unit: '\t', allman: true })
    expect(allman.text).toBe('\tprivate void Update()\n\t{\n\t\t\n\t}')
    expect(allman.text.slice(0, allman.cursor)).toBe('\tprivate void Update()\n\t{\n\t\t')
    const kr = eventStub(update, { indent: '    ', unit: '    ', allman: false })
    expect(kr.text).toBe('    private void Update() {\n        \n    }')
  })

  it('overrides Voxear’s events, and returns what the base would', () => {
    const style = { indent: '\t', unit: '\t', allman: true }
    const onUiBuilt = VOXEAR.bases[0].events.find((e) => e.name === 'OnUiBuilt')!
    expect(eventStub(onUiBuilt, style).text).toBe('\tprotected override void OnUiBuilt(UiDocument ui)\n\t{\n\t\t\n\t}')
    const rules = eventsFor(VOXEAR, 'class OreRules : BlockRules')
    const breakTime = eventStub(rules.find((e) => e.name === 'BreakTime')!, style)
    expect(breakTime.text).toBe('\tpublic override float BreakTime(Block block, Item? held)\n\t{\n\t\treturn base.BreakTime(block, held);\n\t}')
    expect(breakTime.text.slice(breakTime.cursor)).toBe('return base.BreakTime(block, held);\n\t}')
    expect(signature(rules.find((e) => e.name === 'OnMined')!)).toBe('public override void OnMined(in BlockHit hit, Item? held)')
  })

  it('writes static messages and messages that return something', () => {
    const style = { indent: '', unit: '\t', allman: true }
    const postprocessor = eventsFor(UNITY, 'class Importer : AssetPostprocessor')
    expect(signature(postprocessor.find((e) => e.name === 'OnPostprocessAllAssets')!)).toBe(
      'private static void OnPostprocessAllAssets(string[] importedAssets, string[] deletedAssets, string[] movedAssets, string[] movedFromAssetPaths)'
    )
    expect(eventStub(postprocessor.find((e) => e.name === 'OnAssignMaterialModel')!, style).text).toContain('\treturn default;\n}')
  })
})

describe('event methods in the editor', () => {
  const stateOf = (doc: string, cursor = 0, unit = '\t') =>
    EditorState.create({ doc, selection: { anchor: cursor }, extensions: [braceFlavor.of('c'), indentUnit.of(unit), scopeField, eventMethods] })

  const generated = (doc: string, cursor: number, name: string, unit?: string) => {
    const state = stateOf(doc, cursor, unit)
    const script = scriptAtCursor(state)!
    const spec = eventInsertion(state, script, script.events.find((e) => e.name === name)!)
    const after = state.update(spec).state
    return { text: after.doc.toString(), cursor: after.selection.main.head }
  }

  it('generates an event at the end of the class, a blank line from the last member', () => {
    const { text, cursor } = generated(PLAYER, PLAYER.indexOf('class Player'), 'Awake')
    expect(text).toBe(PLAYER.replace('/* void Awake() {} */\n', '/* void Awake() {} */\n\n\t\tprivate void Awake()\n\t\t{\n\t\t\t\n\t\t}\n'))
    expect(text.slice(0, cursor).endsWith('private void Awake()\n\t\t{\n\t\t\t')).toBe(true)
  })

  it('generates an event on the blank line between members', () => {
    const { text } = generated(SPINNER, SPINNER.indexOf('\n\n}') + 1, 'Start', '    ')
    expect(text).toBe(SPINNER.replace('    }\n\n}', '    }\n\n    protected override void Start() {\n        \n    }\n}'))
  })

  it('knows which declarations the engine calls', () => {
    const state = stateOf(PLAYER)
    expect(calledByEngineAt(state, PLAYER.indexOf('Update() {'))).toBe(true)
    expect(calledByEngineAt(state, PLAYER.indexOf('Start()'))).toBe(true)
    expect(calledByEngineAt(state, PLAYER.indexOf('Move()'))).toBe(false)
    // Its body is the script's own code, not the declaration.
    expect(calledByEngineAt(state, PLAYER.indexOf('Debug.Log'))).toBe(false)
  })

  it('offers the missing events between members, and nowhere else', () => {
    const typed = SPINNER.replace('\n\n}', '\n    Sta\n}')
    const state = stateOf(typed)
    const complete = (pos: number) => {
      const source = state.languageDataAt<(c: CompletionContext) => CompletionResult | null>('autocomplete', pos)[0]
      return source(new CompletionContext(state, pos, false))
    }
    const result = complete(typed.indexOf('Sta') + 3)!
    expect(result.from).toBe(typed.indexOf('Sta'))
    const labels = result.options.map((o) => o.label)
    expect(labels).toContain('Start')
    expect(labels).not.toContain('Update')
    expect(result.options[0].detail).toBe('Voxear event')
    expect(complete(typed.indexOf('Obj.Rotate') + 3)).toBeNull()
  })

  it('completes an event a blank line from the members around it, but under its own attribute', () => {
    const accept = (doc: string, typed: string, name: string, unit?: string) => {
      let state = stateOf(doc, doc.indexOf(typed) + typed.length, unit)
      const pos = state.selection.main.head
      const source = state.languageDataAt<(c: CompletionContext) => CompletionResult | null>('autocomplete', pos)[0]
      const option = source(new CompletionContext(state, pos, false))!.options.find((o) => o.label === name)!
      const view = { get state() { return state }, dispatch: (spec: TransactionSpec) => (state = state.update(spec).state) }
      ;(option.apply as (...a: unknown[]) => void)(view, option, pos - typed.trim().length, pos)
      return state.doc.toString()
    }
    const between = PLAYER.replace('\n\t\t[Range', '\t\tvoid OnTrig\n\t\t[Range')
    expect(accept(between, 'void OnTrig', 'OnTriggerEnter')).toContain(
      'Mathf.Max(1f, 2f);\n\n\t\tprivate void OnTriggerEnter(Collider other)\n\t\t{\n\t\t\t\n\t\t}\n\n\t\t[Range'
    )
    const underAttribute = PLAYER.replace('[Range(0, 1)] public float volume;', '[ContextMenu("Reset")]\n\t\tOnVal')
    expect(accept(underAttribute, 'OnVal', 'OnValidate')).toContain('[ContextMenu("Reset")]\n\t\tprivate void OnValidate()\n')
    const atEnd = SPINNER.replace('    }\n\n}', '    }\n    Sta\n}')
    expect(accept(atEnd, 'Sta', 'Start', '    ')).toBe(SPINNER.replace('    }\n\n}', '    }\n\n    protected override void Start() {\n        \n    }\n}'))
  })
})
