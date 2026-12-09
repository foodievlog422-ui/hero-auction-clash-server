'use strict';
/**
 * Guest accounts + the economy rules ported from the Roblox DataService:
 *  - UID: "HAC-" + 6 chars from the unambiguous alphabet (same alphabet as
 *    RoomService codes: no O/0/I/1).
 *  - AwardMatchCoins: THE single door for match coins -- rolling 1-hour
 *    window, max 20 coin-earning matches per window (COIN_HOUR_LIMIT).
 *  - RecordMatchResult: wins/losses/streaks bookkeeping (stats only).
 * The account record carries firebaseUid (null for guests) so a Firebase
 * Google account can be LINKED to the same record later without losing
 * progress (Phase 2 sign-in hook -- see scripts/auth_service.gd).
 */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const COIN_HOUR_LIMIT = 20;
const COIN_HOUR_SECONDS = 3600;

function randomUid() {
  let s = '';
  for (let i = 0; i < 6; i++) s += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  return 'HAC-' + s;
}

async function createGuestAccount(store, deviceId) {
  let uid = randomUid();
  // Collision retry (32^6 space; cheap insurance, mirrors RoomService.GenerateCode)
  for (let tries = 0; tries < 20 && (await store.getByUid(uid)); tries++) uid = randomUid();
  const acc = {
    uid,
    deviceId: deviceId || null,
    firebaseUid: null,
    name: 'Player-' + uid.slice(4),
    coins: 0,
    wins: 0,
    losses: 0,
    matchesPlayed: 0,
    coinWindowStart: 0,
    coinMatchCount: 0,
    friends: [], // Phase 3: [uid, ...] one-directional friend list
    createdAt: Math.floor(Date.now() / 1000),
  };
  await store.create(acc);
  return acc;
}

/**
 * Port of DataService.AwardMatchCoins. Returns the coins actually given
 * (0 when the hourly cap is hit -- the match still counts for stats).
 */
function awardMatchCoins(acc, amount) {
  amount = Math.floor(Number(amount) || 0);
  if (amount <= 0) return 0;
  const now = Math.floor(Date.now() / 1000);
  if (!acc.coinWindowStart || (now - acc.coinWindowStart) >= COIN_HOUR_SECONDS) {
    acc.coinWindowStart = now;
    acc.coinMatchCount = 0;
  }
  if (acc.coinMatchCount >= COIN_HOUR_LIMIT) return 0;
  acc.coinMatchCount += 1;
  acc.coins = Math.max(0, acc.coins + amount);
  return amount;
}

/** Port of DataService.RecordMatchResult (stats only, no coins). */
function recordMatchResult(acc, isWinner, countsAsPlayed = true) {
  if (countsAsPlayed) acc.matchesPlayed += 1;
  if (isWinner) acc.wins += 1; else acc.losses += 1;
}

/** Public profile payload sent to clients. */
function publicProfile(acc) {
  return {
    uid: acc.uid, name: acc.name, coins: acc.coins,
    wins: acc.wins, losses: acc.losses, matchesPlayed: acc.matchesPlayed,
    googleLinked: !!acc.firebaseUid,
  };
}

module.exports = { createGuestAccount, awardMatchCoins, recordMatchResult, publicProfile, COIN_HOUR_LIMIT };
