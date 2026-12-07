using System;
using System.Collections.Generic;
using UnityEngine;
using UnityEngine.Events;

namespace Sample
{
    public class Player : MonoBehaviour
    {
        [Serializable]
        public struct Stats
        {
            public int health;
            public int armour;
        }

        [SerializeField] private float speed = 4f;
        public float jumpHeight = 2f;
        [SerializeField] private WeaponStats weapon;
        [SerializeField] private Transform hand;
        public Transform spawnPoint;
        public List<Vector3> waypoints = new();
        public string[] tags;
        public Stats stats;
        public UnityEvent onDeath;
        public UnityEvent onPickUp;

        [field: SerializeField] public int Health { get; private set; } = 100;

        private int score;
        public const int MaxScore = 10;

        public void Die()
        {
            Destroy(gameObject);
        }
    }
}
