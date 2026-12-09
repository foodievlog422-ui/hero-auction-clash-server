'use strict';
/**
 * Phase 4 spectate test: a 5th client watches a live duo match
 * read-only (state stream flows, its Bid action changes NOTHING),
 * the 10-spectator cap holds, spectate_stop works, and spectators are
 * detached with spectate_end when the match ends.
 * Spawns the server (HAC_FAST=1, JSON store in a temp file).
 * Exit code 0 = all assertions passed.
 */
const { spawn } = require('child_process');
const http = require('http');
const os = require('os');
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

const PORT = 18093;
const URL = `ws://127.0.0.1:${PORT}`;
const DB = path.join(os.tmpdir(), `hac-spec-db-${process.pid}.json`);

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
  constructor() { this.log = []; this.waiters = []; this.uid = null; this.profile = null; }
  connect(deviceId) {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(URL);
      this.ws.on('open', () => { this.send({ t: 'hello', deviceId }); resolve(); });
      this.ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        this.log.push(msg);
        if (msg.t === 'welcome') { this.uid = msg.profile.uid; this.profile = msg.profile; }
        if (msg.t === 'profile') this.profile = msg.profile;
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
  lastOf(type) {
    for (let i = this.log.length - 1; i >= 0; i--) if (this.log[i].t === type) return this.log[i];
    return null;
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

async function main() {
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

    // ------------------------------------------------------------ start a duo match
    console.log('S1: duo match starts (4 players)');
    const players = [];
    for (let i = 0; i < 4; i++) {
      const c = new Client();
      await c.connect('spec-player-' + i);
      await c.waitFor((m) => m.t === 'welcome', 5000, 'welcome ' + i);
      players.push(c); clients.push(c);
    }
    for (const c of players) c.send({ t: 'queue', mode: 'duo' });
    const start = await players[0].waitFor((m) => m.t === 'match_start', 8000, 'match_start');
    const matchId = start.matchId;
    assert(!!matchId && start.mode === 'duo', 'match started: ' + matchId);
    await players[0].waitFor((m) => m.t === 'auction_state', 8000, 'first auction_state');

    // ------------------------------------------------------------ list + join as spectator
    console.log('S2: matches_list + spectate join');
    const spec = new Client();
    await spec.connect('spec-watcher-1');
    await spec.waitFor((m) => m.t === 'welcome', 5000, 'spec welcome');
    clients.push(spec);
    spec.send({ t: 'matches_list' });
    const list = await spec.waitForNew((m) => m.t === 'matches_list', 5000, 'matches_list');
    const entry = list.matches.find((m) => m.matchId === matchId);
    assert(!!entry && entry.players.length === 4 && entry.phase === 'Auction', 'live match listed with 4 players');
    spec.send({ t: 'spectate', matchId });
    const ss = await spec.waitForNew((m) => m.t === 'spectate_start', 5000, 'spectate_start');
    assert(ss.mode === 'duo' && ss.teams.A.length === 2 && ss.teams.B.length === 2, 'spectate_start carries both teams');
    const st = await spec.waitForNew((m) => m.t === 'auction_state', 5000, 'spectator auction_state');
    assert(typeof st.price === 'number' && st.players.length === 4, 'spectator receives the live auction stream');

    // ------------------------------------------------------------ read-only: action does nothing
    console.log('S3: spectator action is read-only');
    const priceBefore = players[0].lastOf('auction_state').price;
    spec.send({ t: 'action', action: 'Bid1' });
    spec.send({ t: 'action', action: 'BuyNow' });
    await sleep(800);
    const priceAfter = players[0].lastOf('auction_state').price;
    assert(priceAfter === priceBefore, `price unchanged by spectator actions (${priceBefore} -> ${priceAfter})`);
    assert(spec.ws.readyState === 1, 'spectator still connected (2 bad calls < 50 limit)');

    // ------------------------------------------------------------ cap of 10
    console.log('S4: spectator cap = 10 per match');
    const extras = [];
    for (let i = 0; i < 9; i++) {
      const c = new Client();
      await c.connect('spec-extra-' + i);
      await c.waitFor((m) => m.t === 'welcome', 5000, 'extra welcome ' + i);
      c.send({ t: 'spectate', matchId });
      await c.waitForNew((m) => m.t === 'spectate_start', 5000, 'extra spectate_start ' + i);
      extras.push(c); clients.push(c);
    }
    assert(true, 'spectators 2..10 joined');
    const eleventh = new Client();
    await eleventh.connect('spec-extra-11');
    await eleventh.waitFor((m) => m.t === 'welcome', 5000, '11th welcome');
    clients.push(eleventh);
    eleventh.send({ t: 'spectate', matchId });
    const err = await eleventh.waitForNew((m) => m.t === 'error', 5000, '11th rejected');
    assert(/full/.test(err.message || ''), '11th spectator rejected: ' + err.message);

    // ------------------------------------------------------------ spectate_stop
    console.log('S5: spectate_stop detaches cleanly');
    spec.send({ t: 'spectate_stop' });
    await spec.waitForNew((m) => m.t === 'spectate_end', 5000, 'spectate_end');
    assert(true, 'spectate_end received after stop');
    const statesBefore = spec.log.filter((m) => m.t === 'auction_state').length;
    await sleep(600);
    const statesAfter = spec.log.filter((m) => m.t === 'auction_state').length;
    assert(statesAfter === statesBefore, 'no more state stream after stop');

    // ------------------------------------------------------------ match end detaches the rest
    console.log('S6: match end -> remaining spectators get match_end + spectate_end');
    const watcher = extras[0];
    const markEnd = watcher.log.length;
    for (const c of players) c.send({ t: 'leave_match' });
    await watcher.waitForSince(markEnd, (m) => m.t === 'match_end', 30000, 'spectator match_end');
    assert(true, 'spectator saw match_end');
    await watcher.waitForSince(markEnd, (m) => m.t === 'spectate_end', 10000, 'spectator detached');
    assert(true, 'spectator detached at match end');
    await sleep(500);
    const h = await health();
    assert(h.matches === 0, 'health: 0 matches after teardown');
    spec.send({ t: 'matches_list' });
    const list2 = await spec.waitForNew((m) => m.t === 'matches_list', 5000, 'matches_list after end');
    assert(!list2.matches.some((m) => m.matchId === matchId), 'finished match no longer listed');
  } finally {
    for (const c of clients) c.close();
    server.kill();
    try { fs.unlinkSync(DB); } catch (e) {}
  }
  console.log(failures === 0 ? '\nSPECTATE TEST: ALL PASS' : `\nSPECTATE TEST: ${failures} FAILURES`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('SPECTATE TEST ERROR', e); process.exit(1); });
