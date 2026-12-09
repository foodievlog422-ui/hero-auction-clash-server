'use strict';
/**
 * Guest accounts + the economy rules ported from the Roblox DataService:
 *  - UID: "HAC-" + 6 chars from the unambiguous alphabet (same alphabet as
 *    RoomService codes: no O/0/I/1).
 *  - AwardMatchCoins: THE single door for match coins -- rolling 1-hour
 *    window, max 20 coin-earning matches per window (COIN_HOUR_LIMIT).
 *  - RecordMatchResult: wins/losses/streaks bookkeeping (stats only),
 *    mirroring DataService.RecordMatchResult incl. CurrentStreak /
 *    BestStreak.
 *  - AddCoins: direct coin credit (spin / quest / achievement rewards in
 *    the Roblox version use DataService.AddCoins, NOT the hourly cap);
 *    every credit also grows TotalEarned (the leaderboard "coins" board
 *    is Top Coins EARNED, exactly like the Roblox LeaderboardService).
 * The account record carries firebaseUid (null for guests) so a Firebase
 * Google account can be LINKED to the same record later without losing
 * progress (Phase 4 device-code linking -- see src/auth.js).
 *
 * Account shape (Phase 4 fields marked *):
 *   { uid, deviceId, firebaseUid|null, googleName*, googleEmail*,
 *     name, coins, totalEarned*, wins, losses, matchesPlayed,
 *     coinWindowStart, coinMatchCount, friends: [uid...],
 *     lastSpin*, owned* {}, equipped* (itemId|null),
 *     quests* {day, assigned[], progress{}, claimed{}},
 *     achievements* {unlocked{}, claimed{}},
 *     stats* {currentStreak, bestStreak, totalCharsBought,
 *             charBuyCounts{}, favCharacter},
 *     recentPlayers** [{uid, name, ts}] most-recent-first, cap 12
 *             (** Team Update: co-players from recent matches, recorded
 *             by Matchmaking at every match start; feeds the social
 *             lobby's Recent Players panel), createdAt }
 */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const COIN_HOUR_LIMIT = 20;
const COIN_HOUR_SECONDS = 3600;

function randomUid() {
  let s = '';
  for (let i = 0; i < 6; i++) s += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  return 'HAC-' + s;
}

/** Fill any missing (Phase 3/4) fields with defaults. Idempotent. */
function ensureShape(acc) {
  if (!acc) return acc;
  if (typeof acc.totalEarned !== 'number') acc.totalEarned = 0;
  if (typeof acc.lastSpin !== 'number') acc.lastSpin = 0;
  if (!acc.owned || typeof acc.owned !== 'object' || Array.isArray(acc.owned)) acc.owned = {};
  if (acc.equipped === undefined) acc.equipped = null;
  if (!acc.quests || typeof acc.quests !== 'object') {
    acc.quests = { day: '', assigned: [], progress: {}, claimed: {} };
  }
  if (!Array.isArray(acc.quests.assigned)) acc.quests.assigned = [];
  if (!acc.quests.progress || typeof acc.quests.progress !== 'object') acc.quests.progress = {};
  if (!acc.quests.claimed || typeof acc.quests.claimed !== 'object') acc.quests.claimed = {};
  if (typeof acc.quests.day !== 'string') acc.quests.day = '';
  if (!acc.achievements || typeof acc.achievements !== 'object') {
    acc.achievements = { unlocked: {}, claimed: {} };
  }
  if (!acc.achievements.unlocked || typeof acc.achievements.unlocked !== 'object') acc.achievements.unlocked = {};
  if (!acc.achievements.claimed || typeof acc.achievements.claimed !== 'object') acc.achievements.claimed = {};
  if (!acc.stats || typeof acc.stats !== 'object') {
    acc.stats = { currentStreak: 0, bestStreak: 0, totalCharsBought: 0, charBuyCounts: {}, favCharacter: '' };
  }
  if (typeof acc.stats.currentStreak !== 'number') acc.stats.currentStreak = 0;
  if (typeof acc.stats.bestStreak !== 'number') acc.stats.bestStreak = 0;
  if (typeof acc.stats.totalCharsBought !== 'number') acc.stats.totalCharsBought = 0;
  if (!acc.stats.charBuyCounts || typeof acc.stats.charBuyCounts !== 'object') acc.stats.charBuyCounts = {};
  if (typeof acc.stats.favCharacter !== 'string') acc.stats.favCharacter = '';
  if (!Array.isArray(acc.friends)) acc.friends = [];
  if (!Array.isArray(acc.recentPlayers)) acc.recentPlayers = [];
  if (acc.googleName === undefined) acc.googleName = null;
  if (acc.googleEmail === undefined) acc.googleEmail = null;
  return acc;
}

async function createGuestAccount(store, deviceId) {
  let uid = randomUid();
  // Collision retry (32^6 space; cheap insurance, mirrors RoomService.GenerateCode)
  for (let tries = 0; tries < 20 && (await store.getByUid(uid)); tries++) uid = randomUid();
  const acc = ensureShape({
    uid,
    deviceId: deviceId || null,
    firebaseUid: null,
    googleName: null,
    googleEmail: null,
    name: 'Player-' + uid.slice(4),
    coins: 0,
    totalEarned: 0,
    wins: 0,
    losses: 0,
    matchesPlayed: 0,
    coinWindowStart: 0,
    coinMatchCount: 0,
    friends: [], // Phase 3: [uid, ...] one-directional friend list
    recentPlayers: [], // Team Update: [{uid, name, ts}] recent co-players
    lastSpin: 0,
    owned: {},
    equipped: null,
    quests: { day: '', assigned: [], progress: {}, claimed: {} },
    achievements: { unlocked: {}, claimed: {} },
    stats: { currentStreak: 0, bestStreak: 0, totalCharsBought: 0, charBuyCounts: {}, favCharacter: '' },
    createdAt: Math.floor(Date.now() / 1000),
  });
  await store.create(acc);
  return acc;
}

/**
 * Direct coin credit -- port of DataService.AddCoins(player, n, earned).
 * Used for spin / quest / achievement rewards. NOT hourly-capped.
 * Returns the amount actually credited.
 */
function addCoins(acc, amount) {
  amount = Math.floor(Number(amount) || 0);
  if (amount <= 0) return 0;
  ensureShape(acc);
  acc.coins = Math.max(0, acc.coins + amount);
  acc.totalEarned += amount;
  return amount;
}

/** Port of DataService.TrySpend: coins kabhi negative nahi. */
function trySpend(acc, amount) {
  amount = Math.floor(Number(amount) || 0);
  if (amount < 0) return false;
  if (acc.coins < amount) return false;
  acc.coins -= amount;
  return true;
}

/**
 * Port of DataService.AwardMatchCoins. Returns the coins actually given
 * (0 when the hourly cap is hit -- the match still counts for stats).
 * Awarded coins also count toward TotalEarned.
 */
function awardMatchCoins(acc, amount) {
  amount = Math.floor(Number(amount) || 0);
  if (amount <= 0) return 0;
  ensureShape(acc);
  const now = Math.floor(Date.now() / 1000);
  if (!acc.coinWindowStart || (now - acc.coinWindowStart) >= COIN_HOUR_SECONDS) {
    acc.coinWindowStart = now;
    acc.coinMatchCount = 0;
  }
  if (acc.coinMatchCount >= COIN_HOUR_LIMIT) return 0;
  acc.coinMatchCount += 1;
  acc.coins = Math.max(0, acc.coins + amount);
  acc.totalEarned += amount;
  return amount;
}

/** Port of DataService.RecordMatchResult (stats only, no coins). */
function recordMatchResult(acc, isWinner, countsAsPlayed = true) {
  ensureShape(acc);
  if (countsAsPlayed) acc.matchesPlayed += 1;
  if (isWinner) {
    acc.wins += 1;
    acc.stats.currentStreak += 1;
    if (acc.stats.currentStreak > acc.stats.bestStreak) {
      acc.stats.bestStreak = acc.stats.currentStreak;
    }
  } else {
    acc.losses += 1;
    acc.stats.currentStreak = 0;
  }
}

/** Public profile payload sent to clients. */
function publicProfile(acc) {
  ensureShape(acc);
  return {
    uid: acc.uid, name: acc.name, coins: acc.coins,
    totalEarned: acc.totalEarned,
    wins: acc.wins, losses: acc.losses, matchesPlayed: acc.matchesPlayed,
    bestStreak: acc.stats.bestStreak, currentStreak: acc.stats.currentStreak,
    totalCharsBought: acc.stats.totalCharsBought, favCharacter: acc.stats.favCharacter,
    equipped: acc.equipped,
    googleLinked: !!acc.firebaseUid,
    googleName: acc.googleName || null,
  };
}

module.exports = {
  createGuestAccount, awardMatchCoins, recordMatchResult, publicProfile,
  addCoins, trySpend, ensureShape, COIN_HOUR_LIMIT,
};
