import { describe, expect, it } from 'vitest'
import type { AssetUsage, AssetUsagesAnswer, TypeAssetUsages } from '../lib/ipc'
import { baseNames, sameField, scriptTypes } from './csharp'
import { memberAt } from './find'
import { classLabel, countByKind, fieldHint, fieldValues, methodLabel, usageText } from './labels'

const PLAYER = `using System;
using UnityEngine;
using UnityEngine.Events;

namespace Game.Players
{
    [RequireComponent(typeof(Rigidbody))]
    public class Player : MonoBehaviour, IDamageable
    {
        public const int MaxHealth = 100;
        public static Player Instance;
        [SerializeField] private float speed = 4.5f;
        [SerializeField, Range(0, 1)] float armour;
        public int lives = 3, coins;
        public Dictionary<string, List<int>> scores = new();
        public int[] values = { 1, Mathf.Max(2, 3) }, more;
        private int hidden;
        [NonSerialized] public int notSaved;
        public readonly int fixedValue = 2;
        public UnityEvent onDeath = new UnityEvent();
        public Action onDone = () => { Debug.Log("done; really"); };
        public Vector3 offset = new Vector3 { x = 1 };
        [field: SerializeField] public int Level { get; private set; } = 1;
        public int Score { get; set; }
        public string Label => name;
        public event Action Died;
        // public int commented;
        string text = "public int notAField;";
#if UNITY_EDITOR
        [SerializeField] bool gizmos;
#endif

        public void TakeDamage(int amount)
        {
            if (amount > 0) { lives--; }
        }

        void Die() => Destroy(gameObject);

        public T Find<T>() where T : Component => GetComponent<T>();

        private class Nested { public int inner; }
    }

    public class Boss : Player { }

    public struct Stats { public int strength; }

    public enum Kind { A, B }
}
`

const lineOf = (text: string, needle: string) => text.split('\n').findIndex((l) => l.includes(needle)) + 1

describe('scripts', () => {
  const types = scriptTypes(PLAYER, 'unity')
  const player = types.find((t) => t.name === 'Player')!

  it('finds the types a file declares, with their namespaces and bases', () => {
    expect(types.map((t) => [t.fullName, t.kind])).toEqual([
      ['Game.Players.Player', 'class'],
      ['Game.Players.Nested', 'class'],
      ['Game.Players.Boss', 'class'],
      ['Game.Players.Stats', 'struct'],
      ['Game.Players.Kind', 'enum']
    ])
    expect(player.bases).toEqual(['MonoBehaviour', 'IDamageable'])
    expect(player.line).toBe(lineOf(PLAYER, 'public class Player'))
    expect(types.find((t) => t.name === 'Boss')!.bases).toEqual(['Player'])
  })

  it('finds the fields Unity serializes, on the line of each name', () => {
    expect(player.fields.map((f) => f.name)).toEqual(['speed', 'armour', 'lives', 'coins', 'scores', 'values', 'more', 'onDeath', 'onDone', 'offset', 'Level', 'gizmos'])
    expect(player.fields.find((f) => f.name === 'speed')!.line).toBe(lineOf(PLAYER, 'float speed'))
    expect(player.fields.find((f) => f.name === 'coins')!.line).toBe(lineOf(PLAYER, 'lives = 3, coins'))
    expect(player.fields.find((f) => f.name === 'offset')!.line).toBe(lineOf(PLAYER, 'Vector3 offset'))
    expect(player.fields.find((f) => f.name === 'Level')!.key).toBe('<Level>k__BackingField')
    expect(types.find((t) => t.name === 'Stats')!.fields.map((f) => f.name)).toEqual(['strength'])
  })

  it('finds the methods, but not the constructor or nested types', () => {
    expect(player.methods.map((m) => [m.name, m.line])).toEqual([
      ['TakeDamage', lineOf(PLAYER, 'void TakeDamage')],
      ['Die', lineOf(PLAYER, 'void Die')],
      ['Find', lineOf(PLAYER, 'T Find<T>')]
    ])
  })

  it('reads Voxear scripts, which have no backing fields, and file-scoped namespaces', () => {
    const text = [
      'namespace Hello;',
      '',
      'public sealed class Spinner : Behaviour',
      '{',
      '\t[SerializeField] private float degreesPerSecond = 90f;',
      '\t[field: SerializeField] public int Turns { get; set; }',
      '\tpublic Color tint;',
      '}'
    ].join('\n')
    const [spinner] = scriptTypes(text, 'voxear')
    expect(spinner.fullName).toBe('Hello.Spinner')
    expect(spinner.fields.map((f) => [f.name, f.line])).toEqual([
      ['degreesPerSecond', 5],
      ['tint', 7]
    ])
  })

  it('splits base lists', () => {
    expect(baseNames(' Base<Dictionary<int, string>>, Game.IFoo where T : class')).toEqual(['Base', 'IFoo'])
    expect(baseNames(' Behaviour(name)')).toEqual(['Behaviour'])
  })

  it('matches field names as each engine writes them', () => {
    const field = { name: 'degreesPerSecond', key: 'degreesPerSecond', line: 1 }
    expect(sameField('unity', field, 'degreesPerSecond')).toBe(true)
    expect(sameField('unity', field, 'DegreesPerSecond')).toBe(false)
    expect(sameField('voxear', field, 'degrees_per_second')).toBe(true)
    expect(sameField('voxear', field, 'DegreesPerSecond')).toBe(true)
    expect(sameField('voxear', field, 'degrees')).toBe(false)
  })

  it('knows which declaration Find Usages is on', () => {
    expect(memberAt(types, 'speed', lineOf(PLAYER, 'float speed'))?.member).toBe('field')
    expect(memberAt(types, 'speed', lineOf(PLAYER, 'float armour'))).toBeNull()
    expect(memberAt(types, 'Die')?.member).toBe('method')
    expect(memberAt(types, 'Boss')).toMatchObject({ member: 'type', type: { name: 'Boss' } })
  })
})

const usage = (path: string, kind: AssetUsage['kind'], fields: [string, string][] = [], how: AssetUsage['how'] = 'component'): AssetUsage => ({
  path,
  line: 10,
  kind,
  object: 'World/Hero',
  how,
  script: how === 'derived' ? 'Boss' : 'Player',
  fields: fields.map(([name, value], i) => ({ name, value, line: 12 + i })),
  bytes: 1000
})

const answer = (serialization: AssetUsagesAnswer['serialization'] = 'text'): AssetUsagesAnswer => ({ types: [], files: 10, binary: 0, serialization, scanMs: 1 })
const typeWith = (usages: AssetUsage[], script = true): TypeAssetUsages => ({ name: 'Player', script, usages, events: [] })

describe('labels', () => {
  it('counts the files using a type, by kind', () => {
    const usages = [usage('/p/Level.unity', 'scene'), usage('/p/Level.unity', 'scene'), usage('/p/Hero.prefab', 'prefab'), usage('/p/Boss.prefab', 'prefab')]
    expect(countByKind(usages)).toBe('1 scene, 2 prefabs')
    expect(countByKind([usage('/p/Rifle.asset', 'asset')])).toBe('1 asset')
  })

  it('says where a class is used, or that it isn’t', () => {
    expect(classLabel(typeWith([usage('/p/Level.unity', 'scene')]), answer())).toBe('Used in 1 scene')
    expect(classLabel(typeWith([]), answer())).toBe('Not used in any asset')
    // A subclass's use isn't the class's own.
    expect(classLabel(typeWith([usage('/p/Boss.prefab', 'prefab', [], 'derived')]), answer())).toBe('Not used in any asset')
    expect(classLabel(typeWith([], false), answer())).toBeNull()
    expect(classLabel(typeWith([]), answer('binary'))).toBe('Assets are binary')
  })

  it('says which UnityEvents call a method', () => {
    expect(methodLabel([])).toBeNull()
    const event = { method: 'Die', path: '/p/Hero.prefab', line: 40, kind: 'prefab' as const, object: 'Hero', bytes: 1000 }
    expect(methodLabel([event, { ...event, line: 52 }])).toBe('Called in 1 prefab')
  })

  it('gives a field’s value, or how many assets set it', () => {
    const field = { name: 'speed', key: 'speed', line: 8 }
    const hint = (usages: AssetUsage[]) => fieldHint(fieldValues('unity', typeWith(usages), field))
    expect(hint([usage('/p/Hero.prefab', 'prefab', [['speed', '4.5']])])).toBe('4.5 in Hero.prefab')
    expect(hint([usage('/p/Hero.prefab', 'prefab', [['speed', '4.5']]), usage('/p/Level.unity', 'scene', [['speed', '4.5']])])).toBe('4.5 in 2 assets')
    expect(hint([usage('/p/Hero.prefab', 'prefab', [['speed', '4.5']]), usage('/p/Level.unity', 'scene', [['speed', '6']])])).toBe('Set in 2 assets')
    expect(hint([usage('/p/Level.unity', 'scene', [['speed', '4.5']]), usage('/p/Level.unity', 'scene', [['speed', '6']])])).toBe('Set 2 ways in Level.unity')
    expect(hint([usage('/p/Hero.prefab', 'prefab', [['armour', '1']])])).toBeNull()
    expect(hint([usage('/p/Hero.prefab', 'prefab', [['speed', 'x'.repeat(60)]])])).toBe(`${'x'.repeat(39)}… in Hero.prefab`)
  })

  it('takes subclasses’ values too, and says whose they are', () => {
    const boss = usage('/p/Boss.prefab', 'prefab', [['speed', '2']], 'derived')
    expect(fieldHint(fieldValues('unity', typeWith([boss]), { name: 'speed', key: 'speed', line: 8 }))).toBe('2 in Boss.prefab')
    expect(usageText(boss)).toBe('World/Hero (Boss)')
    expect(usageText(usage('/p/Level.unity', 'scene', [], 'instance'))).toBe('World/Hero (prefab instance)')
  })
})
