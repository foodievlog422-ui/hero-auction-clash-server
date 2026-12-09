'use strict';
/**
 * Precision harness for the numbers the other suites do not cover:
 *  U1: hourly coin cap (20 matches/window, window reset) -- unit level
 *      against src/accounts.js (DataService.AwardMatchCoins port).
 *  R1: a full private-room match played by two seeded bots proves, in
 *      one run: room reward factor x0.25 floor (winner 12, loser 3),
 *      the Phase 4 match hooks (RecordPurchase -> fighters-bought stat
 *      + Buy3 quest progress, RecordMatch -> Play1 progress + FirstWin
 *      unlock for the winner), and the FirstWin claim (+50).
 *  R2: spin award on the 8s TIMEOUT path (no spin_done sent).
 * Spawns the server (HAC_FAST=1, seeded JSON store). Exit 0 = all pass.
 */
const { spawn } = require('child_process');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

const PORT = 18097;
const URL = `ws://127.0.0.1:${PORT}`;
const DB = path.join(os.tmpdir(), `hac-room-db-${process.pid}.json`);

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

function seedPlayer(uid, deviceId, name) {
  return {
    uid, deviceId, firebaseUid: null, googleName: null, googleEmail: null, name,
    coins: 0, totalEarned: 0, wins: 0, losses: 0, matchesPlayed: 0,
    coinWindowStart: 0, coinMatchCount: 0, friends: [], lastSpin: 0,
    owned: {}, equipped: null,
    quests: { day: todayKey(), assigned: ['Buy3', 'Play1', 'Super3'], progress: {}, claimed: {} },
    achievements: { unlocked: {}, claimed: {} },
    stats: { currentStreak: 0, bestStreak: 0, totalCharsBought: 0, charBuyCounts: {}, favCharacter: '' },
    createdAt: 1,
  };
}

/** Bot: buys (BuyNow) only its parity lots, max 3 fighters; passes the rest. */
function botPlay(client, parity) {
  let lastLot = -1;
  let buys = 0;
  client.ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }
    if (msg.t !== 'auction_state' || msg.phase !== 'Bidding') return;
    if (msg.lot === lastLot) return;
    lastLot = msg.lot;
    const me = msg.players.find((p) => p.uid === client.uid);
    if (!me) return;
    const mine = (msg.lot % 2 === 1) === (parity === 1);
    if (mine && buys < 3 && me.budget >= msg.price && !me.passed) {
      buys++;
      client.send({ t: 'action', action: 'BuyNow' });
    } else if (!me.passed) {
      client.send({ t: 'action', action: 'Pass' });
    }
  });
}

async function main() {
  // ---------------------------------------------------------- U1: hourly cap unit
  console.log('U1: AwardMatchCoins hourly cap (DataService port)');
  const accounts = require('../src/accounts');
  const acc = accounts.ensureShape({
    uid: 'HAC-UNIT', coins: 0, totalEarned: 0, coinWindowStart: 0, coinMatchCount: 0,
  });
  let given = 0;
  for (let i = 0; i < 20; i++) given += accounts.awardMatchCoins(acc, 50);
  assert(given === 1000 && acc.coins === 1000 && acc.totalEarned === 1000, 'first 20 matches pay out (20 x 50)');
  assert(accounts.awardMatchCoins(acc, 50) === 0 && acc.coins === 1000, '21st match inside the hour pays 0 (cap 20)');
  acc.coinWindowStart = Math.floor(Date.now() / 1000) - 3601;
  assert(accounts.awardMatchCoins(acc, 50) === 50 && acc.coinMatchCount === 1, 'window resets after 3600s');

  // ---------------------------------------------------------- seed + spawn
  fs.writeFileSync(DB, JSON.stringify({
    accounts: [seedPlayer('HAC-ROOM01', 'room-p1', 'RoomOne'), seedPlayer('HAC-ROOM02', 'room-p2', 'RoomTwo')],
    matches: [],
  }));
  const server = spawn('node', [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HAC_FAST: '1', HAC_DB_FILE: DB },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  const clients = [];
  try {
    let up = false;
    for (let i = 0; i < 40 && !up; i++) {
      try { const h = await health(); up = h.ok; } catch (e) { await sleep(250); }
    }
    if (!up) throw new Error('server did not come up');

    console.log('R1: room match -> x0.25 rewards + quest/stat hooks');
    const p1 = new Client(); const p2 = new Client();
    clients.push(p1, p2);
    await p1.connect('room-p1'); await p1.waitFor((m) => m.t === 'welcome', 5000, 'p1 welcome');
    await p2.connect('room-p2'); await p2.waitFor((m) => m.t === 'welcome', 5000, 'p2 welcome');
    p1.send({ t: 'room_create', mode: 'solo' });
    const rs = await p1.waitForNew((m) => m.t === 'room_state' && m.inRoom, 5000, 'room created');
    p2.send({ t: 'room_join', code: rs.code });
    await p2.waitForNew((m) => m.t === 'room_state' && m.inRoom && m.members.length === 2, 5000, 'p2 joined');
    botPlay(p1, 1);
    botPlay(p2, 0);
    p1.send({ t: 'room_start' });
    const end = await p1.waitFor((m) => m.t === 'match_end', 120000, 'room match_end');
    assert(!!end.winnerTeam, 'room match produced a winner (no walkover)');
    const rewards = Object.fromEntries((end.rewards || []).map((r) => [r.uid, r.coins]));
    const winnerClient = end.winnerTeam === 'A' ? p1 : p2;
    const loserClient = end.winnerTeam === 'A' ? p2 : p1;
    assert(rewards[winnerClient.uid] === 12, `room winner reward = floor(50 x 0.25) = 12 (got ${rewards[winnerClient.uid]})`);
    assert(rewards[loserClient.uid] === 3, `room loser reward = floor(15 x 0.25) = 3 (got ${rewards[loserClient.uid]})`);
    await sleep(600); // let the final meta_state pushes land
    for (const [c, label] of [[p1, 'P1'], [p2, 'P2']]) {
      const st = c.meta.stats;
      const q = Object.fromEntries(c.meta.quests.map((x) => [x.id, x.progress]));
      assert(st.matchesPlayed === 1, `${label}: RecordMatchResult ran (matchesPlayed 1)`);
      assert(st.totalCharsBought >= 1, `${label}: RecordPurchase ran (fighters bought ${st.totalCharsBought})`);
      assert(q.Play1 === 1, `${label}: Play1 quest progress = 1`);
      assert(q.Buy3 === Math.min(3, st.totalCharsBought), `${label}: Buy3 progress tracks purchases (${q.Buy3} vs ${st.totalCharsBought})`);
    }
    assert(winnerClient.meta.stats.wins === 1 && loserClient.meta.stats.wins === 0, 'win/loss recorded on the right accounts');
    const fw = winnerClient.meta.achievements.find((a) => a.id === 'FirstWin');
    assert(fw && fw.unlocked === true, 'winner: FirstWin unlocked by RecordMatch hook');
    const markW = winnerClient.log.length;
    winnerClient.send({ t: 'achievement_claim', achievementId: 'FirstWin' });
    const cr = await winnerClient.waitForNew((m) => m.t === 'claim_result' && m.kind === 'achievement', 5000, 'FirstWin claim');
    assert(cr.ok === true, 'winner: FirstWin claim accepted');
    const prof = await winnerClient.waitForSince(markW, (m) => m.t === 'profile', 5000, 'winner profile');
    assert(prof.profile.coins === 62, `winner coins = 12 (room win) + 50 (FirstWin) = 62 (got ${prof.profile.coins})`);

    console.log('R2: spin award via 8s timeout (no spin_done)');
    const s = new Client();
    clients.push(s);
    await s.connect('room-spin-1');
    await s.waitFor((m) => m.t === 'welcome', 5000, 'spin welcome');
    s.send({ t: 'spin' });
    const sr = await s.waitForNew((m) => m.t === 'spin_result', 5000, 'spin_result');
    const aw = await s.waitForNew((m) => m.t === 'spin_awarded', 12000, 'spin_awarded by timeout');
    assert(aw.coins === sr.coins && s.profile.coins === sr.coins, 'timeout award matches the rolled prize exactly once');
  } finally {
    for (const c of clients) c.close();
    server.kill();
    try { fs.unlinkSync(DB); } catch (e) {}
  }
  console.log(failures === 0 ? '\nROOM/REWARD TEST: ALL PASS' : `\nROOM/REWARD TEST: ${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('ROOM/REWARD TEST ERROR', e); process.exit(1); });
