import type { Engine, EventMethod } from '../editor/eventMethods'

/**
 * The methods Voxear calls on scripts, for completion, Alt+Enter and the gutter. Voxear
 * finds none by name: each is a virtual method of the base class (Behaviour,
 * SystemBase, EditorWindow and the drawers in the engine's managed/Voxear.Core), so a
 * script overrides it. Each description reads on from "Called by Voxear".
 */

const protectedEvent = (name: string, description: string, params?: string[], returns?: string): EventMethod => ({
  name,
  params,
  returns,
  description,
  override: 'protected'
})

const publicEvent = (name: string, description: string, params?: string[], returns?: string): EventMethod => ({
  ...protectedEvent(name, description, params, returns),
  override: 'public'
})

const BEHAVIOUR: EventMethod[] = [
  protectedEvent('Awake', 'once, first, after the fields the scene or prefab gives it are set.'),
  protectedEvent('OnEnable', 'after Awake, and again each time the behaviour is enabled.'),
  protectedEvent('Start', 'once, before the first Update, when everything created with it has had Awake and OnEnable.'),
  protectedEvent('OnUiBuilt', 'once its Obj’s UI Panel or Screen UI has built its document, to find the elements and subscribe to their events.', ['UiDocument ui']),
  protectedEvent('FixedUpdate', 'at each fixed step, with physics, before Update.'),
  protectedEvent('Update', 'once a frame.'),
  protectedEvent('PoseUpdate', 'once a frame after animation has posed the bones, to bend bones or place what a character holds.'),
  protectedEvent('LateUpdate', 'once a frame, after every behaviour’s Update.'),
  protectedEvent('OnDisable', 'when the behaviour is disabled, and when it is destroyed, before OnDestroy.'),
  protectedEvent('OnDestroy', 'once, last, at the end of the frame the behaviour is destroyed in.'),
  protectedEvent('OnCollisionEnter', 'when the Obj’s collider first touches another, straight after the physics step.', ['Collision collision']),
  protectedEvent('OnCollisionExit', 'when the Obj’s collider stops touching another.', ['Collision collision']),
  protectedEvent('OnTriggerEnter', 'when a collider enters the Obj’s trigger, or the Obj enters another’s.', ['Collider other']),
  protectedEvent('OnTriggerExit', 'when a collider leaves the Obj’s trigger, or the Obj leaves another’s.', ['Collider other']),
  protectedEvent('OnCollisionEnter2D', 'when the Obj’s Collider2D first touches another.', ['Collision2D collision']),
  protectedEvent('OnCollisionExit2D', 'when the Obj’s Collider2D stops touching another.', ['Collision2D collision']),
  protectedEvent('OnTriggerEnter2D', 'when a Collider2D enters the Obj’s 2D trigger, or the Obj enters another’s.', ['Collider2D other']),
  protectedEvent('OnTriggerExit2D', 'when a Collider2D leaves the Obj’s 2D trigger, or the Obj leaves another’s.', ['Collider2D other']),
  protectedEvent('OnMotionMark', 'when an action of the Obj’s Motion Matcher passes one of its marks.', ['MotionMark mark']),
  protectedEvent('OnGroundUnloading', 'when the ground under the Obj streams out and the Obj goes with it, to write what it must keep into its fields.'),
  protectedEvent('OnGroundLoaded', 'when an Obj kept for later comes back with its ground.'),
  protectedEvent('OnParticleHit', 'when a particle of the Obj’s Particle System strikes something, with Hit Events on.', ['ParticleHit hit']),
  protectedEvent('DrawGizmos', 'each frame in the editor’s Scene views, to draw the behaviour’s gizmos with Draw.', ['Gizmo gizmo'])
]

const WINDOW: EventMethod[] = [
  protectedEvent('Build', 'once, before the first Update, to add its elements to the root.', ['UiElement root']),
  protectedEvent('Update', 'every frame the window shows, to keep what it shows up to date.', ['UiDocument ui']),
  protectedEvent('Closed', 'as the window closes, or as the scripts reload, to let go of what it holds.')
]

const build = protectedEvent('Build', 'once, before the first draw, to add the elements the value is drawn with to the root.', ['UiElement root'])

/** Refresh and Draw of the inspectors, for a target called `target`. */
const inspectorEvents = (target: string): EventMethod[] => [
  protectedEvent('Refresh', 'on the first draw, and whenever the fields are not as the elements last showed them.', [`T ${target}`]),
  protectedEvent('Draw', 'on every draw, after the handlers: the advanced path, to show it and change its fields.', [`T ${target}`, 'UiDocument ui'])
]

export const VOXEAR: Engine = {
  id: 'voxear',
  name: 'Voxear',
  bases: [
    { name: 'Behaviour', events: BEHAVIOUR },
    {
      name: 'SystemBase',
      events: [
        protectedEvent('OnCreate', 'once, before the first Update.'),
        protectedEvent('Update', 'once a frame in the system’s stage, over the entities it queries.'),
        protectedEvent('OnDestroy', 'before the scripts reload.')
      ]
    },
    { name: 'EditorWindow', events: WINDOW },
    { name: 'SideBarItem', extends: 'EditorWindow', events: [] },
    { name: 'Drawer', events: [build] },
    {
      name: 'Drawer',
      typeParameters: ['T'],
      extends: 'Drawer',
      events: [
        protectedEvent('Refresh', 'on the first draw, and whenever the value is not the one the elements last showed.', ['T value']),
        protectedEvent('Draw', 'on every draw, after the handlers: the advanced path, to show the value and give it back changed.', ['T value', 'UiDocument ui'], 'T')
      ]
    },
    { name: 'ValueDrawer', typeParameters: ['T'], extends: 'Drawer<T>', events: [] },
    { name: 'AttributeDrawer', typeParameters: ['TAttribute', 'T'], extends: 'Drawer<T>', events: [] },
    { name: 'AttributeDrawer', typeParameters: ['TAttribute'], extends: 'AttributeDrawer<TAttribute, object?>', events: [] },
    { name: 'BehaviourInspector', typeParameters: ['T'], extends: 'Drawer', events: inspectorEvents('behaviour') },
    { name: 'DefinitionInspector', typeParameters: ['T'], extends: 'Drawer', events: inspectorEvents('definition') },
    {
      name: 'BlockRules',
      events: [
        publicEvent('BreakTime', 'to ask how many seconds the block takes to break.', ['Block block', 'Item? held'], 'float'),
        publicEvent('Drops', 'to change what the block drops this time.', ['Block block', 'Item? held', 'List<ItemStack> drops']),
        publicEvent('OnMined', 'once the block a ray met was broken by Blocks.Mine.', ['in BlockHit hit', 'Item? held']),
        publicEvent('OnPlaced', 'once the block was put against the face a ray met by Blocks.Place.', ['in BlockHit hit', 'Item? item']),
        publicEvent('CanUse', 'to ask whether the block may be used now.', ['BlockUse use'], 'bool'),
        publicEvent('OnUsed', 'once the block was used by Blocks.Use.', ['BlockUse use'])
      ]
    }
  ]
}
