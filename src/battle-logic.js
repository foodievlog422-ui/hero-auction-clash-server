'use strict';
/**
 * BattleLogic -- faithful JS port of the Roblox BattleLogic.lua, via the
 * GDScript port in game/scripts/battle_logic.gd (same numbers, same RNG
 * call order: dodge -> variance -> crit). Pure logic, no I/O.
 * Fighter state shape: { HP, Stamina, Tier, DamageMult }.
 * rng is a function returning a float in 0..1 (default Math.random).
 */
const MOVE_KEYS = ['Basic1', 'Basic2', 'Super'];

function expectedDamage(attacker, moveKey, balance) {
  const base = balance.MoveDamage[moveKey] || 0;
  const mult = balance.TierDamageMult[attacker.Tier] != null ? balance.TierDamageMult[attacker.Tier] : 1.0;
  return base * mult * (attacker.DamageMult != null ? attacker.DamageMult : 1.0);
}

function averageDamage(attacker, moveKey, balance) {
  const dodge = balance.DodgeChance[moveKey] || 0;
  const critFactor = 1.0 + balance.CritChance * (balance.CritMult - 1.0);
  return expectedDamage(attacker, moveKey, balance) * (1.0 - dodge) * critFactor;
}

function legalMoves(state, balance) {
  const out = [];
  for (const key of MOVE_KEYS) {
    if (state.Stamina >= (balance.MoveStaminaCost[key] || 0)) out.push(key);
  }
  return out;
}

/** Default move choice (human-owned fighters). Returns Basic1|Basic2|Super|Rest. */
function chooseMove(attacker, defender, balance, rng) {
  rng = rng || Math.random;
  const stamina = attacker.Stamina;
  const costs = balance.MoveStaminaCost;

  if (stamina >= costs.Super) {
    if (defender.HP <= expectedDamage(attacker, 'Super', balance)) return 'Super';
  }
  if (stamina < costs.Basic1) return 'Rest';
  if (stamina < 12.0 && rng() < 0.5) return 'Rest';

  let options;
  if (stamina >= costs.Super) options = [['Basic1', 20], ['Basic2', 40], ['Super', 40]];
  else if (stamina >= 24.0) options = [['Basic1', 35], ['Basic2', 65]];
  else if (stamina >= costs.Basic2) options = [['Basic1', 65], ['Basic2', 35]];
  else options = [['Basic1', 100]];

  let totalWeight = 0;
  for (const o of options) totalWeight += o[1];
  let roll = rng() * totalWeight;
  for (const o of options) {
    roll -= o[1];
    if (roll <= 0) return o[0];
  }
  return options[options.length - 1][0];
}

/**
 * Resolve one attack. State is NOT mutated -- the caller applies the
 * returned numbers. Returns { Damage, Dodged, Crit, AttackerStaminaCost,
 * DefenderStaminaLoss }.
 */
function resolveAttack(attacker, defender, moveKey, balance, rng) {
  rng = rng || Math.random;
  const cost = balance.MoveStaminaCost[moveKey] || 0;
  const dodgeChance = balance.DodgeChance[moveKey] || 0;

  if (rng() < dodgeChance) {
    return { Damage: 0, Dodged: true, Crit: false, AttackerStaminaCost: cost, DefenderStaminaLoss: 0 };
  }
  const mult = (balance.TierDamageMult[attacker.Tier] != null ? balance.TierDamageMult[attacker.Tier] : 1.0)
    * (attacker.DamageMult != null ? attacker.DamageMult : 1.0);
  const variance = 1.0 + (rng() * 2.0 - 1.0) * balance.DamageVariance;
  let damage = (balance.MoveDamage[moveKey] || 0) * mult * variance;
  const crit = rng() < balance.CritChance;
  if (crit) damage *= balance.CritMult;
  const finalDamage = Math.max(1, Math.floor(damage + 0.5));
  return {
    Damage: finalDamage, Dodged: false, Crit: crit,
    AttackerStaminaCost: cost,
    DefenderStaminaLoss: finalDamage * balance.DefenderStaminaLossFactor,
  };
}

module.exports = { MOVE_KEYS, expectedDamage, averageDamage, legalMoves, chooseMove, resolveAttack };
