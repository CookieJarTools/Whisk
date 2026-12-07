import type { Engine, EventMethod } from '../editor/eventMethods'

/**
 * The methods Unity calls on scripts by name ("messages"), for completion, Alt+Enter and
 * the gutter. Signatures follow the ones Microsoft's Unity analyzers check. Each
 * description reads on from "Called by Unity". Messages for features Unity has removed
 * (the old networking) are left out.
 */

const SCRIPTABLE_OBJECT: EventMethod[] = [
  { name: 'Awake', description: 'when the object is created or loaded.' },
  { name: 'OnEnable', description: 'when the object is loaded, and after the scripts reload.' },
  { name: 'OnDisable', description: 'when the object is unloaded, and before the scripts reload.' },
  { name: 'OnDestroy', description: 'when the object is destroyed.' },
  { name: 'OnValidate', description: 'in the editor when the object loads or a value changes in the Inspector.' },
  { name: 'Reset', description: 'in the editor when the asset is created or Reset is chosen, to set default values.' }
]

const MONO_BEHAVIOUR: EventMethod[] = [
  { name: 'Awake', description: 'once, when the script instance loads, before any Start.' },
  { name: 'OnEnable', description: 'each time the object becomes enabled and active.' },
  { name: 'Start', description: 'once, before the first Update, if the script is enabled.' },
  { name: 'FixedUpdate', description: 'at each fixed physics step.' },
  { name: 'Update', description: 'once a frame.' },
  { name: 'LateUpdate', description: 'once a frame, after every Update.' },
  { name: 'OnDisable', description: 'when the object becomes disabled or inactive.' },
  { name: 'OnDestroy', description: 'when the object is destroyed.' },
  { name: 'OnValidate', description: 'in the editor when the script loads or a value changes in the Inspector.' },
  { name: 'Reset', description: 'in the editor when the script is added or Reset is chosen, to set default values.' },
  { name: 'OnApplicationFocus', params: ['bool hasFocus'], description: 'when the application gains or loses focus.' },
  { name: 'OnApplicationPause', params: ['bool pauseStatus'], description: 'when the application pauses or resumes.' },
  { name: 'OnApplicationQuit', description: 'on every object before the application quits.' },
  { name: 'OnCollisionEnter', params: ['Collision collision'], description: 'when this collider or rigidbody starts touching another.' },
  { name: 'OnCollisionStay', params: ['Collision collision'], description: 'at each physics step for every collider or rigidbody touching this one.' },
  { name: 'OnCollisionExit', params: ['Collision collision'], description: 'when this collider or rigidbody stops touching another.' },
  { name: 'OnTriggerEnter', params: ['Collider other'], description: 'when another collider enters this trigger.' },
  { name: 'OnTriggerStay', params: ['Collider other'], description: 'at each physics step for every collider inside this trigger.' },
  { name: 'OnTriggerExit', params: ['Collider other'], description: 'when another collider leaves this trigger.' },
  { name: 'OnControllerColliderHit', params: ['ControllerColliderHit hit'], description: 'when the CharacterController hits a collider while it moves.' },
  { name: 'OnJointBreak', params: ['float breakForce'], description: 'when a joint on this object breaks.' },
  { name: 'OnCollisionEnter2D', params: ['Collision2D collision'], description: 'when this 2D collider or rigidbody starts touching another.' },
  { name: 'OnCollisionStay2D', params: ['Collision2D collision'], description: 'at each physics step for every 2D collider touching this one.' },
  { name: 'OnCollisionExit2D', params: ['Collision2D collision'], description: 'when this 2D collider or rigidbody stops touching another.' },
  { name: 'OnTriggerEnter2D', params: ['Collider2D other'], description: 'when another 2D collider enters this trigger.' },
  { name: 'OnTriggerStay2D', params: ['Collider2D other'], description: 'at each physics step for every 2D collider inside this trigger.' },
  { name: 'OnTriggerExit2D', params: ['Collider2D other'], description: 'when another 2D collider leaves this trigger.' },
  { name: 'OnJointBreak2D', params: ['Joint2D brokenJoint'], description: 'when a 2D joint on this object breaks.' },
  { name: 'OnMouseDown', description: 'when a mouse button is pressed over this collider.' },
  { name: 'OnMouseUp', description: 'when the mouse button pressed over this collider is released.' },
  { name: 'OnMouseUpAsButton', description: 'when the mouse button is released over the collider it was pressed on.' },
  { name: 'OnMouseDrag', description: 'every frame while the mouse button pressed over this collider is held.' },
  { name: 'OnMouseEnter', description: 'when the mouse moves over this collider.' },
  { name: 'OnMouseOver', description: 'every frame while the mouse is over this collider.' },
  { name: 'OnMouseExit', description: 'when the mouse moves off this collider.' },
  { name: 'OnBecameVisible', description: 'when the renderer becomes visible to any camera.' },
  { name: 'OnBecameInvisible', description: 'when the renderer is no longer visible to any camera.' },
  { name: 'OnWillRenderObject', description: 'for each camera that will render this object.' },
  { name: 'OnRenderObject', description: 'after a camera renders the scene, to draw geometry of its own.' },
  { name: 'OnPreCull', description: 'before this camera culls the scene, in the built-in render pipeline.' },
  { name: 'OnPreRender', description: 'before this camera renders the scene, in the built-in render pipeline.' },
  { name: 'OnPostRender', description: 'after this camera renders the scene, in the built-in render pipeline.' },
  {
    name: 'OnRenderImage',
    params: ['RenderTexture source', 'RenderTexture destination'],
    description: 'after this camera renders, to change the image, in the built-in render pipeline.'
  },
  { name: 'OnGUI', description: 'to draw and handle immediate-mode GUI, possibly several times a frame.' },
  { name: 'OnDrawGizmos', description: 'in the editor, to draw gizmos that always show.' },
  { name: 'OnDrawGizmosSelected', description: 'in the editor, to draw gizmos while the object is selected.' },
  { name: 'OnAnimatorMove', description: 'after the Animator has evaluated, to apply root motion.' },
  { name: 'OnAnimatorIK', params: ['int layerIndex'], description: 'to set up inverse kinematics, for each Animator layer with IK Pass on.' },
  { name: 'OnAudioFilterRead', params: ['float[] data', 'int channels'], description: 'on the audio thread, to filter the sound passing through.' },
  { name: 'OnParticleCollision', params: ['GameObject other'], description: 'when a particle hits a collider.' },
  { name: 'OnParticleTrigger', description: 'when particles meet the conditions of the Particle System’s Triggers module.' },
  { name: 'OnParticleSystemStopped', description: 'when the Particle System has stopped and all its particles have died.' },
  { name: 'OnParticleUpdateJobScheduled', description: 'when the Particle System’s update job has been scheduled.' },
  { name: 'OnTransformParentChanged', description: 'when the transform’s parent changes.' },
  { name: 'OnBeforeTransformParentChanged', description: 'just before the transform’s parent changes.' },
  { name: 'OnTransformChildrenChanged', description: 'when the transform’s children change.' },
  { name: 'OnRectTransformDimensionsChange', description: 'when the size of the RectTransform changes.' },
  { name: 'OnCanvasGroupChanged', description: 'when a CanvasGroup above this object changes.' }
]

/** UIBehaviour declares the messages it shares with MonoBehaviour as virtual, so UI components override them. */
const UI_OVERRIDES = new Set([
  'Awake', 'OnEnable', 'Start', 'OnDisable', 'OnDestroy', 'OnValidate', 'Reset', 'OnRectTransformDimensionsChange',
  'OnBeforeTransformParentChanged', 'OnTransformParentChanged', 'OnCanvasGroupChanged'
])

const UI_BEHAVIOUR: EventMethod[] = [
  ...MONO_BEHAVIOUR.filter((m) => UI_OVERRIDES.has(m.name)).map((m): EventMethod => ({ ...m, override: 'protected' })),
  { name: 'OnDidApplyAnimationProperties', override: 'protected', description: 'when an animation has changed the component’s properties.' },
  { name: 'OnCanvasHierarchyChanged', override: 'protected', description: 'when the Canvas above this object changes or is enabled.' }
]

const STATE_PARAMS = ['Animator animator', 'AnimatorStateInfo stateInfo', 'int layerIndex']

const ASSET_PATHS = ['string[] importedAssets', 'string[] deletedAssets', 'string[] movedAssets', 'string[] movedFromAssetPaths']

export const UNITY: Engine = {
  id: 'unity',
  name: 'Unity',
  bases: [
    { name: 'MonoBehaviour', events: MONO_BEHAVIOUR },
    { name: 'ScriptableObject', events: SCRIPTABLE_OBJECT },
    {
      name: 'StateMachineBehaviour',
      extends: 'ScriptableObject',
      events: [
        { name: 'OnStateEnter', params: STATE_PARAMS, override: 'public', description: 'when the Animator starts evaluating this state.' },
        { name: 'OnStateUpdate', params: STATE_PARAMS, override: 'public', description: 'each frame the Animator evaluates this state, after the first.' },
        { name: 'OnStateExit', params: STATE_PARAMS, override: 'public', description: 'when the Animator stops evaluating this state.' },
        { name: 'OnStateMove', params: STATE_PARAMS, override: 'public', description: 'after OnAnimatorMove, to handle this state’s root motion.' },
        { name: 'OnStateIK', params: STATE_PARAMS, override: 'public', description: 'after OnAnimatorIK, to set up this state’s inverse kinematics.' },
        {
          name: 'OnStateMachineEnter',
          params: ['Animator animator', 'int stateMachinePathHash'],
          override: 'public',
          description: 'when the Animator enters this state machine through its Entry node.'
        },
        {
          name: 'OnStateMachineExit',
          params: ['Animator animator', 'int stateMachinePathHash'],
          override: 'public',
          description: 'when the Animator leaves this state machine through its Exit node.'
        }
      ]
    },
    {
      name: 'UIBehaviour',
      extends: 'MonoBehaviour',
      events: UI_BEHAVIOUR
    },
    {
      name: 'Editor',
      extends: 'ScriptableObject',
      events: [
        { name: 'OnInspectorGUI', override: 'public', description: 'to draw the Inspector with immediate-mode GUI.' },
        { name: 'CreateInspectorGUI', returns: 'VisualElement', override: 'public', description: 'to build the Inspector with UI Toolkit.' },
        { name: 'OnSceneGUI', description: 'in the Scene view, to draw handles for the inspected object and handle input.' },
        { name: 'HasPreviewGUI', returns: 'bool', override: 'public', description: 'to ask whether the Inspector shows a preview.' },
        { name: 'OnPreviewGUI', params: ['Rect r', 'GUIStyle background'], override: 'public', description: 'to draw the preview in the Inspector.' },
        { name: 'HasFrameBounds', returns: 'bool', description: 'to ask whether OnGetFrameBounds says what to frame when the object is focused.' },
        { name: 'OnGetFrameBounds', returns: 'Bounds', description: 'to get the bounds to frame the inspected object with.' },
        { name: 'ShouldHideOpenButton', returns: 'bool', override: 'protected', description: 'to ask whether the Inspector header hides its Open button.' }
      ]
    },
    {
      name: 'EditorWindow',
      extends: 'ScriptableObject',
      events: [
        { name: 'CreateGUI', description: 'once the window’s root is ready, to build it with UI Toolkit.' },
        { name: 'OnGUI', description: 'to draw the window with immediate-mode GUI.' },
        { name: 'Update', description: 'many times a second while the window is visible.' },
        { name: 'OnInspectorUpdate', description: 'ten times a second, to refresh the window.' },
        { name: 'OnFocus', description: 'when the window gets keyboard focus.' },
        { name: 'OnLostFocus', description: 'when the window loses keyboard focus.' },
        { name: 'OnSelectionChange', description: 'when the selection changes.' },
        { name: 'OnHierarchyChange', description: 'when anything in the Hierarchy changes.' },
        { name: 'OnProjectChange', description: 'when anything in the project’s assets changes.' },
        { name: 'OnBecameVisible', description: 'when the window becomes visible.' },
        { name: 'OnBecameInvisible', description: 'when the window is hidden.' },
        { name: 'OnDestroy', description: 'when the window closes.' }
      ]
    },
    {
      name: 'ScriptableWizard',
      extends: 'EditorWindow',
      events: [
        { name: 'OnWizardCreate', description: 'when the wizard’s Create button is pressed.' },
        { name: 'OnWizardUpdate', description: 'when the wizard opens and whenever a value in it changes.' },
        { name: 'OnWizardOtherButton', description: 'when the wizard’s other button is pressed.' }
      ]
    },
    {
      name: 'AssetPostprocessor',
      events: [
        { name: 'OnPreprocessAsset', description: 'before any asset is imported.' },
        { name: 'OnPreprocessTexture', description: 'before a texture is imported.' },
        { name: 'OnPostprocessTexture', params: ['Texture2D texture'], description: 'after a texture is imported.' },
        { name: 'OnPostprocessSprites', params: ['Texture2D texture', 'Sprite[] sprites'], description: 'after a texture with sprites is imported.' },
        { name: 'OnPostprocessCubemap', params: ['Cubemap texture'], description: 'after a cubemap texture is imported.' },
        { name: 'OnPreprocessModel', description: 'before a model is imported.' },
        { name: 'OnPostprocessModel', params: ['GameObject gameObject'], description: 'after a model is imported.' },
        { name: 'OnPostprocessMeshHierarchy', params: ['GameObject root'], description: 'for each root in a model, before OnPostprocessModel.' },
        { name: 'OnPostprocessMaterial', params: ['Material material'], description: 'after a material of a model is imported.' },
        {
          name: 'OnAssignMaterialModel',
          params: ['Material material', 'Renderer renderer'],
          returns: 'Material',
          description: 'when a model’s material is about to be made, to give one of your own.'
        },
        {
          name: 'OnPostprocessGameObjectWithUserProperties',
          params: ['GameObject gameObject', 'string[] propNames', 'object[] values'],
          description: 'for each object in a model with user properties.'
        },
        { name: 'OnPreprocessAnimation', description: 'before a model’s animation is imported.' },
        { name: 'OnPostprocessAnimation', params: ['GameObject root', 'AnimationClip clip'], description: 'after an animation clip of a model is imported.' },
        { name: 'OnPreprocessAudio', description: 'before an audio clip is imported.' },
        { name: 'OnPostprocessAudio', params: ['AudioClip clip'], description: 'after an audio clip is imported.' },
        { name: 'OnPostprocessPrefab', params: ['GameObject root'], description: 'after a prefab is imported.' },
        { name: 'OnPostprocessAllAssets', params: ASSET_PATHS, isStatic: true, description: 'after any assets are imported, deleted or moved.' },
        {
          name: 'OnPostprocessAssetbundleNameChanged',
          params: ['string assetPath', 'string previousAssetBundleName', 'string newAssetBundleName'],
          description: 'when an asset’s AssetBundle name changes.'
        }
      ]
    }
  ],
  derived: {
    ...derivedFrom('MonoBehaviour', ['NetworkBehaviour']),
    ...derivedFrom('UIBehaviour', [
      'Selectable', 'Button', 'Toggle', 'Slider', 'Scrollbar', 'Dropdown', 'InputField', 'ScrollRect', 'ToggleGroup',
      'Graphic', 'MaskableGraphic', 'Image', 'RawImage', 'Text', 'Mask', 'RectMask2D', 'BaseMeshEffect', 'Shadow', 'Outline',
      'LayoutGroup', 'HorizontalOrVerticalLayoutGroup', 'HorizontalLayoutGroup', 'VerticalLayoutGroup', 'GridLayoutGroup',
      'LayoutElement', 'ContentSizeFitter', 'AspectRatioFitter', 'CanvasScaler', 'BaseRaycaster', 'GraphicRaycaster',
      'PhysicsRaycaster', 'Physics2DRaycaster', 'EventSystem', 'BaseInputModule', 'PointerInputModule', 'StandaloneInputModule',
      'TMP_Text', 'TextMeshProUGUI', 'TMP_InputField', 'TMP_Dropdown'
    ])
  }
}

function derivedFrom(base: string, names: string[]): Record<string, string> {
  return Object.fromEntries(names.map((name) => [name, base]))
}
