using UnityEngine;

namespace Sample
{
    [CreateAssetMenu(menuName = "Sample/Weapon Stats")]
    public class WeaponStats : ScriptableObject
    {
        public float damage = 10f;
        public float range = 50f;
    }
}
