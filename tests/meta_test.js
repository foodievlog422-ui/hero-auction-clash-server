'use strict';
/**
 * Phase 4 meta-systems test: Daily Spin, Dress Shop, Quests,
 * Achievements, Leaderboard, Impossible Slayer unlock.
 * Spawns the server (HAC_FAST=1, JSON store) with a PRE-SEEDED db file
 * (two accounts with known coins/wins/quests) so every coin assertion
 * is deterministic. Exit code 0 = all assertions passed.
 */
const { spawn } = require('child_process');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

const PORT = 18092;
const URL = `ws://127.0.0.1:${PORT}`;
const DB = path.join(os.tmpdir(), `hac-meta-db-${process.pid}.json`);

let failures = 0;
function assert(cond, label) {
  if (cond) console.log('  ok -', label);
  else { failures++; console.error('  FAIL -', label); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function health() {
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${PORT}/health`, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve(JSON.parse(d)));
    }).on('error', reject);
  });
}

class Client {
  constructor() { this.log = []; this.waiters = []; this.uid = null; this.profile = null; this.meta = null; }
  connect(deviceId) {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(URL);
      this.ws.on('open', () => { this.send({ t: 'hello', deviceId }); resolve(); });
      this.ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        this.log.push(msg);
        if (msg.t === 'welcome') { this.uid = msg.profile.uid; this.profile = msg.profile; }
        if (msg.t === 'profile') this.profile = msg.profile;
        if (msg.t === 'meta_state') this.meta = msg.meta;
        this.waiters = this.waiters.filter((w) => !w(msg));
      });
      this.ws.on('error', reject);
    });
  }
  send(obj) { this.ws.send(JSON.stringify(obj)); }
  waitFor(pred, timeoutMs, label) {
    for (const m of this.log) if (pred(m)) return Promise.resolve(m);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting: ${label}`)), timeoutMs);
      this.waiters.push((m) => {
        if (pred(m)) { clearTimeout(timer); resolve(m); return true; }
        return false;
      });
    });
  }
  waitForNew(pred, timeoutMs, label) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting: ${label}`)), timeoutMs);
      this.waiters.push((m) => {
        if (pred(m)) { clearTimeout(timer); resolve(m); return true; }
        return false;
      });
    });
  }
  /** Like waitFor, but only messages at log index >= marker count. Use
   *  with a marker captured BEFORE the op was sent: follow-up messages
   *  (e.g. profile after shop_result) can arrive in the same burst,
   *  before an awaited waitForNew for the result has resumed. */
  waitForSince(marker, pred, timeoutMs, label) {
    for (let i = marker; i < this.log.length; i++) if (pred(this.log[i])) return Promise.resolve(this.log[i]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting: ${label}`)), timeoutMs);
      this.waiters.push((m) => {
        if (pred(m)) { clearTimeout(timer); resolve(m); return true; }
        return false;
      });
    });
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

function todayKey() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

function seedAccount(over) {
  return Object.assign({
    uid: 'HAC-SEED01', deviceId: 'seed-device-1', firebaseUid: null,
    googleName: null, googleEmail: null, name: 'Seeder',
    coins: 2000, totalEarned: 5000, wins: 12, losses: 3, matchesPlayed: 15,
    coinWindowStart: 0, coinMatchCount: 0, friends: [], lastSpin: 0,
    owned: {}, equipped: null,
    quests: { day: todayKey(), assigned: ['Play1', 'Win1', 'Buy3'], progress: { Play1: 1 }, claimed: {} },
    achievements: { unlocked: { FirstWin: true }, claimed: {} },
    stats: { currentStreak: 2, bestStreak: 6, totalCharsBought: 9, charBuyCounts: { 'Gojo Satoru': 2 }, favCharacter: 'Gojo Satoru' },
    createdAt: 1,
  }, over || {});
}

async function main() {
  // ---------------------------------------------------------- unit: spin weights
  console.log('U: SpinConfig.RollIndex boundaries (Roblox weights)');
  const { rollIndex, SPIN_REWARDS } = require('../src/meta');
  const expectSeg = (roll) => (roll <= 30 ? 1 : roll <= 55 ? 2 : roll <= 75 ? 3 : roll <= 87 ? 4 : roll <= 95 ? 5 : roll <= 99 ? 6 : 7);
  let unitOk = SPIN_REWARDS.reduce((s, r) => s + r.weight, 0) === 100;
  for (let roll = 1; roll <= 100; roll++) if (rollIndex(roll) !== expectSeg(roll)) unitOk = false;
  assert(unitOk, 'weights sum to 100 and every roll 1..100 maps to the Roblox segment');

  // ---------------------------------------------------------- seed + spawn
  const seed1 = seedAccount();
  const seed2 = seedAccount({
    uid: 'HAC-SEED02', deviceId: 'seed-device-2', name: 'CrownHolder',
    coins: 100, totalEarned: 900, wins: 1, losses: 0, matchesPlayed: 1,
    quests: { day: '', assigned: [], progress: {}, claimed: {} },
    achievements: { unlocked: { ImpossibleSlayer: true }, claimed: {} },
    stats: { currentStreak: 1, bestStreak: 1, totalCharsBought: 0, charBuyCounts: {}, favCharacter: '' },
  });
  fs.writeFileSync(DB, JSON.stringify({ accounts: [seed1, seed2], matches: [] }));

  const server = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HAC_FAST: '1', HAC_DB_FILE: DB },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      try { const h = await health(); up = h.ok; if (up) assert(h.version === '0.5' && h.persistence === 'json', 'health: version 0.5, json persistence'); } catch (e) { await sleep(250); }
    }
    if (!up) throw new Error('server did not come up');

    // ---------------------------------------------------------- seeded login + state
    console.log('M1: seeded account welcome + meta_state');
    const s = new Client();
    await s.connect('seed-device-1');
    await s.waitFor((m) => m.t === 'welcome', 5000, 'welcome');
    assert(s.profile.coins === 2000 && s.profile.totalEarned === 5000, 'seeded coins/totalEarned loaded');
    assert(s.profile.bestStreak === 6 && s.profile.totalCharsBought === 9 && s.profile.favCharacter === 'Gojo Satoru', 'profile carries Phase 4 stats');
    const ms = await s.waitFor((m) => m.t === 'meta_state', 5000, 'meta_state');
    assert(ms.meta.shop.items.length === 9, 'shop has all 9 Roblox items');
    const crown = ms.meta.shop.items.find((i) => i.id === 'ImpossibleCrown');
    assert(crown && crown.locked === true && crown.owned === false, 'Impossible Crown locked without the Slayer unlock');
    assert(ms.meta.quests.length === 3 && ms.meta.quests.some((q) => q.id === 'Play1' && q.progress === 1), 'seeded daily quests preserved (UTC day match)');
    assert(ms.meta.spin.canSpin === true, 'spin available (lastSpin = 0)');
    assert(ms.meta.achievements.find((a) => a.id === 'FirstWin').unlocked === true, 'seeded FirstWin unlock visible');

    // ---------------------------------------------------------- leaderboard
    console.log('M2: leaderboard (Top Wins + Top Coins Earned)');
    s.send({ t: 'leaderboard' });
    const lb = await s.waitForNew((m) => m.t === 'leaderboard', 5000, 'leaderboard');
    assert(lb.wins[0].uid === 'HAC-SEED01' && lb.wins[0].score === 12, 'wins board top = Seeder (12)');
    assert(lb.coins[0].uid === 'HAC-SEED01' && lb.coins[0].score === 5000, 'coins board = TotalEarned (5000), not balance');
    assert(lb.wins.length === 2 && lb.coins.length === 2, 'both boards list both accounts');

    // ---------------------------------------------------------- shop
    console.log('M3: dress shop buy/equip (server-validated)');
    const buy = async (id) => { s.send({ t: 'shop_buy', itemId: id }); return s.waitForNew((m) => m.t === 'shop_result' && m.action === 'buy', 5000, 'buy ' + id); };
    const equip = async (id) => { s.send({ t: 'shop_equip', itemId: id }); return s.waitForNew((m) => m.t === 'shop_result' && m.action === 'equip', 5000, 'equip ' + id); };
    // The server sends shop_result BEFORE the refreshed profile; always
    // assert on the profile that follows the op (marker captured before
    // sending, because both messages can land in the same burst).
    const nextProfile = (c) => c.waitForNew((m) => m.t === 'profile', 5000, 'profile refresh');
    const nextProfileSince = (c, mark) => c.waitForSince(mark, (m) => m.t === 'profile', 5000, 'profile refresh');
    let mark = s.log.length;
    let r = await buy('RedCap');
    assert(r.ok === true, 'buy RedCap accepted');
    assert((await nextProfileSince(s, mark)).profile.coins === 1950, 'buy RedCap: -50 coins');
    r = await buy('RedCap');
    assert(r.ok === false, 're-buy of owned item rejected');
    mark = s.log.length;
    r = await equip('RedCap');
    assert(r.ok === true, 'equip RedCap accepted');
    assert((await nextProfileSince(s, mark)).profile.equipped === 'RedCap', 'equip RedCap');
    mark = s.log.length;
    r = await buy('BlueCap');
    assert(r.ok === true, 'buy BlueCap accepted');
    assert((await nextProfileSince(s, mark)).profile.coins === 1870, 'buy BlueCap: -80');
    mark = s.log.length;
    r = await equip('BlueCap');
    assert(r.ok === true, 'equip BlueCap accepted');
    assert((await nextProfileSince(s, mark)).profile.equipped === 'BlueCap', 'equip switches the single slot');
    r = await buy('ImpossibleCrown');
    assert(r.ok === false, 'crown can never be bought');
    r = await equip('ImpossibleCrown');
    assert(r.ok === false, 'crown equip rejected without Slayer unlock');
    // Spend down: 200+300+450+600 = 1550 -> coins 320; RainbowAura (900) must fail.
    for (const id of ['NeonShoes', 'ShadowCape', 'FireCape', 'StarAura']) {
      mark = s.log.length;
      r = await buy(id);
      assert(r.ok === true, 'buy ' + id);
      await nextProfileSince(s, mark);
    }
    assert(s.profile.coins === 320, 'coins after spend-down = 320');
    r = await buy('RainbowAura');
    await sleep(300); // rejected ops send no profile; let any stray settle
    assert(r.ok === false && s.profile.coins === 320, 'insufficient funds rejected, coins never negative/unchanged');
    mark = s.log.length;
    s.send({ t: 'shop_unequip' });
    r = await s.waitForNew((m) => m.t === 'shop_result' && m.action === 'unequip', 5000, 'unequip');
    assert(r.ok === true, 'unequip accepted');
    assert((await nextProfileSince(s, mark)).profile.equipped === null, 'unequip clears the slot');

    // ---------------------------------------------------------- quest + achievement claims
    console.log('M4: quest / achievement claims (claim-once)');
    const claimQ = async (id) => { s.send({ t: 'quest_claim', questId: id }); return s.waitForNew((m) => m.t === 'claim_result' && m.kind === 'quest', 5000, 'claimQ ' + id); };
    const claimA = async (id) => { s.send({ t: 'achievement_claim', achievementId: id }); return s.waitForNew((m) => m.t === 'claim_result' && m.kind === 'achievement', 5000, 'claimA ' + id); };
    mark = s.log.length;
    r = await claimQ('Play1');
    assert(r.ok === true, 'quest claim accepted');
    assert((await nextProfileSince(s, mark)).profile.coins === 350, 'completed quest Play1 claims +30');
    r = await claimQ('Play1');
    await sleep(300);
    assert(r.ok === false && s.profile.coins === 350, 'double quest claim rejected');
    r = await claimQ('Win1');
    assert(r.ok === false, 'incomplete quest claim rejected');
    mark = s.log.length;
    r = await claimA('FirstWin');
    assert(r.ok === true, 'achievement claim accepted');
    assert((await nextProfileSince(s, mark)).profile.coins === 400, 'FirstWin achievement claims +50');
    r = await claimA('FirstWin');
    assert(r.ok === false, 'double achievement claim rejected');
    r = await claimA('Wins50');
    assert(r.ok === false, 'locked achievement claim rejected');
    s.close();

    // ---------------------------------------------------------- crown holder
    console.log('M5: Impossible Crown for the Slayer-unlocked account');
    const c = new Client();
    await c.connect('seed-device-2');
    await c.waitFor((m) => m.t === 'meta_state', 5000, 'crown meta_state');
    const crown2 = c.meta.shop.items.find((i) => i.id === 'ImpossibleCrown');
    assert(crown2.locked === false && crown2.owned === true, 'crown owned+unlocked for Slayer account');
    const markC = c.log.length;
    c.send({ t: 'shop_equip', itemId: 'ImpossibleCrown' });
    r = await c.waitForNew((m) => m.t === 'shop_result' && m.action === 'equip', 5000, 'equip crown');
    assert(r.ok === true, 'crown equip accepted for the unlocked account');
    assert((await c.waitForSince(markC, (m) => m.t === 'profile', 5000, 'crown profile')).profile.equipped === 'ImpossibleCrown', 'crown equips for the unlocked account');
    c.close();

    // ---------------------------------------------------------- spin flow
    console.log('M6: daily spin (server roll, award on spin_done, 24h cooldown persists)');
    const a = new Client();
    await a.connect('spin-device-1');
    await a.waitFor((m) => m.t === 'welcome', 5000, 'spin welcome');
    a.send({ t: 'spin' });
    const sr = await a.waitForNew((m) => m.t === 'spin_result', 5000, 'spin_result');
    assert(sr.segmentIndex >= 1 && sr.segmentIndex <= 7, 'segment index in 1..7');
    assert([10, 25, 50, 75, 100, 200, 500].includes(sr.coins), 'prize is one of the Roblox rewards');
    assert(Math.abs(sr.nextSpinAt - (Math.floor(Date.now() / 1000) + 86400)) <= 5, 'nextSpinAt = now + 86400');
    a.send({ t: 'spin_done' });
    const aw = await a.waitForNew((m) => m.t === 'spin_awarded', 5000, 'spin_awarded');
    assert(aw.coins === sr.coins && a.profile.coins === sr.coins && a.profile.totalEarned === sr.coins, 'award lands exactly once, counts as earned');
    a.send({ t: 'spin' });
    const se = await a.waitForNew((m) => m.t === 'spin_error', 5000, 'spin_error');
    assert(!!se.message && se.nextSpinAt > 0, 'second spin inside 24h rejected with cooldown');
    const uidA = a.uid;
    a.close();
    await sleep(400);
    const a2 = new Client();
    await a2.connect('spin-device-1');
    await a2.waitFor((m) => m.t === 'welcome', 5000, 'reconnect welcome');
    assert(a2.uid === uidA && a2.profile.coins === sr.coins, 'reconnect: same account, spin coins persisted');
    a2.send({ t: 'spin' });
    await a2.waitForNew((m) => m.t === 'spin_error', 5000, 'spin_error after reconnect');
    assert(true, 'cooldown survives reconnect (server-side LastSpin)');
    a2.close();

    // ---------------------------------------------------------- impossible unlock via report
    console.log('M7: impossible_cleared -> Slayer unlock + claim + crown');
    const b = new Client();
    await b.connect('imp-device-1');
    await b.waitFor((m) => m.t === 'welcome', 5000, 'imp welcome');
    const markImp = b.log.length;
    b.send({ t: 'impossible_cleared' });
    const toast = await b.waitForSince(markImp, (m) => m.t === 'toast', 5000, 'slayer toast');
    assert(/Impossible Slayer/.test(toast.text), 'unlock toast received');
    // (The welcome-time meta_state can land after the marker too, so
    // wait for a meta_state that actually SHOWS the unlock.)
    const msB = await b.waitForSince(markImp, (m) => m.t === 'meta_state'
      && m.meta.achievements.find((x) => x.id === 'ImpossibleSlayer').unlocked === true, 5000, 'imp meta_state');
    assert(msB.meta.achievements.find((x) => x.id === 'ImpossibleSlayer').unlocked === true, 'Slayer unlocked in meta_state');
    let markB = b.log.length;
    b.send({ t: 'achievement_claim', achievementId: 'ImpossibleSlayer' });
    r = await b.waitForNew((m) => m.t === 'claim_result' && m.kind === 'achievement', 5000, 'claim slayer');
    assert(r.ok === true, 'Slayer claim accepted');
    assert((await b.waitForSince(markB, (m) => m.t === 'profile', 5000, 'slayer profile')).profile.coins === 1000, 'Slayer achievement claims +1000');
    markB = b.log.length;
    b.send({ t: 'shop_equip', itemId: 'ImpossibleCrown' });
    r = await b.waitForNew((m) => m.t === 'shop_result' && m.action === 'equip', 5000, 'equip crown B');
    assert(r.ok === true, 'crown equip accepted after unlock');
    assert((await b.waitForSince(markB, (m) => m.t === 'profile', 5000, 'crown profile B')).profile.equipped === 'ImpossibleCrown', 'crown equips after unlock');
    b.close();
  } finally {
    server.kill();
    try { fs.unlinkSync(DB); } catch (e) {}
  }
  console.log(failures === 0 ? '\nMETA TEST: ALL PASS' : `\nMETA TEST: ${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('META TEST ERROR', e); process.exit(1); });
